import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { utilityProcess, type UtilityProcess } from 'electron';
import type { MemorySemanticDocument } from '@mocode/protocol/host';
import { downloadEmbeddingAssets, EMBEDDING_INDEX_FILE, MEMORY_EMBEDDING_INDEX_FILE, fileHasSize, writeEmbeddingJson, type EmbeddingFetch } from './assets.js';
import {
  DEFAULT_EMBEDDING_MODEL, EMBEDDING_MODELS, type EmbeddingAction, type EmbeddingModel, type EmbeddingOperation,
  type EmbeddingSettingsResult, type EmbeddingSettingsStatus,
} from './models.js';
import type { EmbeddingWorkerReply, EmbeddingWorkerRequest } from './worker.js';

/**
 * 首次激活（还要先校验 118MB 模型的 sha256）允许的等待上限。
 *
 * 正常路径实测约 1–3s：hash 校验 + onnxruntime 加载 98MB 权重。给 60s 是为了容纳
 * 杀软首次扫描 DLL、机械盘冷读这些慢场景 —— 但必须有上限，见 request() 的注释。
 */
const ACTIVATE_TIMEOUT_MS = 60_000;

class SearchWorker {
  private readonly worker: UtilityProcess;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<number, {
    resolve: (hits: string[]) => void;
    reject: (error: Error) => void;
  }>();
  private sequence = 0;
  private stopped = false;
  private hasExited = false;
  private closing = false;

  constructor(
    model: EmbeddingModel, directory: string,
    /** 非正常退出上报。主进程侧接到就写 crash.log —— 否则打包版用户只能描述「应用自己关了」。 */
    private readonly report?: (detail: string) => void,
  ) {
    // Windows 会复用进程内已加载的同名 DLL，语音和文本检索使用不同版本的 onnxruntime。
    //
    // stderr 用 'pipe' 而不是 'inherit'：GUI 启动（开始菜单/桌面快捷方式）的应用没有控制台，
    // 继承来的句柄可能无效，子进程往它写日志时行为不可控；而且继承等于把唯一能解释原生层
    // 失败的那段输出直接丢到看不见的地方。接成管道既能留痕，也不依赖父进程有没有控制台。
    this.worker = utilityProcess.fork(fileURLToPath(new URL('./worker.js', import.meta.url)), [model.id, directory],
      { serviceName: 'MoCode Memory Embeddings', stdio: ['ignore', 'pipe', 'pipe'] });
    const capture = (chunk: Buffer): void => {
      const text = chunk.toString('utf8').trim();
      if (text) this.report?.(`stderr: ${text.slice(0, 500)}`);
    };
    this.worker.stderr?.on('data', capture);
    this.worker.on('message', (reply: EmbeddingWorkerReply) => {
      const pending = this.pending.get(reply.id);
      this.pending.delete(reply.id);
      if (!pending) return;
      if ('error' in reply) pending.reject(new Error(reply.error));
      else pending.resolve(reply.hits);
    });
    this.exited = new Promise((resolve) => this.worker.once('exit', (code) => {
      this.hasExited = true;
      // 主动 close() 也会走到这里，只有被动退出才值得留痕。
      if (code !== 0 && !this.closing) this.report?.(`worker exit ${code}`);
      this.fail(new Error(`embedding process exited (${code})`));
      resolve();
    }));
  }

  private fail(error: Error): void {
    this.stopped = true;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  /**
   * 发一次请求并等回复。**超时不是可选项**。
   *
   * worker 首次加载模型要 JSON.parse 25MB tokenizer.json 再 create 98MB onnx。杀软扫描、
   * 内存紧张或原生初始化挂起时这一步可能永不返回；没有超时的话 activate() 会永远挂在
   * 「正在索引」，operation 一直不清空 → 设置页所有按钮永久禁用（busy），之后每次 action
   * 都直接返回 busy，用户只能重启应用才能再点一次。
   */
  request(documents: MemorySemanticDocument[], query?: string, timeoutMs = 30_000): Promise<string[]> {
    if (this.stopped) return Promise.reject(new Error('embedding worker unavailable'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // 卡住的 worker 不能复用：它可能永远不回复，后续请求会全排在同一队列后面。
        this.fail(new Error('embedding worker timed out'));
        if (!this.hasExited) this.worker.kill();
        reject(new Error('embedding worker timed out'));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (hits) => { clearTimeout(timer); resolve(hits); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      try { this.worker.postMessage({ id, documents, query } satisfies EmbeddingWorkerRequest); }
      catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    this.fail(new Error('embedding worker stopped'));
    if (!this.hasExited && !this.worker.kill()) this.worker.once('spawn', () => this.worker.kill());
    await this.exited;
  }
}

export class MemoryEmbeddingService {
  private activeId: string | null;
  private worker: SearchWorker | null = null;
  private candidate: SearchWorker | null = null;
  private operation: EmbeddingOperation | null = null;
  private download: AbortController | null = null;
  private pendingQueries = 0;
  private closed = false;

  constructor(private readonly directory: string, private readonly options: {
    progress: (progress: EmbeddingOperation | null) => void;
    fetchFile: EmbeddingFetch;
    /** 子进程非正常退出上报（主进程转发到 crash.log）。 */
    report?: (detail: string) => void;
  }) {
    try {
      const state = JSON.parse(readFileSync(this.statePath, 'utf8')) as { activeModel?: string };
      this.activeId = EMBEDDING_MODELS.find((model) => model.id === state?.activeModel)?.id ?? null;
    } catch {
      this.activeId = null;
    }
  }

  private get statePath(): string { return path.join(this.directory, 'state.json'); }

  private modelDirectory(model: EmbeddingModel): string { return path.join(this.directory, model.id, model.revision); }

  private ready(model: EmbeddingModel): boolean {
    return model.assets.every((asset) => fileHasSize(path.join(this.modelDirectory(model), asset.name), asset.bytes));
  }

  private get active(): EmbeddingModel | undefined {
    const model = EMBEDDING_MODELS.find((item) => item.id === this.activeId);
    return model && this.ready(model) ? model : undefined;
  }

  get enabled(): boolean { return !!this.active; }

  status(): EmbeddingSettingsStatus {
    return {
      activeModel: this.active?.id ?? null, defaultModel: DEFAULT_EMBEDDING_MODEL, operation: this.operation,
      models: EMBEDDING_MODELS.map((model) => ({
        id: model.id, name: model.name, bytes: model.assets.reduce((sum, asset) => sum + asset.bytes, 0), ready: this.ready(model),
      })),
    };
  }

  private progress(value: EmbeddingOperation | null): void {
    this.operation = value;
    this.options.progress(value);
  }

  private async saveActive(mode: string | null): Promise<void> {
    await writeEmbeddingJson(this.statePath, { activeModel: mode });
    this.activeId = mode;
  }

  private async stopActive(): Promise<void> {
    await this.saveActive(null);
    const old = this.worker;
    this.worker = null;
    await old?.close();
  }

  private async downloadAssets(model: EmbeddingModel): Promise<void> {
    this.progress({ modelId: model.id, phase: 'download', percent: 0 });
    const controller = new AbortController();
    this.download = controller;
    try {
      await downloadEmbeddingAssets(model, this.modelDirectory(model), controller.signal, (received, total) => {
        const percent = Math.floor(100 * received / total);
        if (percent !== this.operation?.percent) this.progress({ modelId: model.id, phase: 'download', percent });
      }, this.options.fetchFile);
    } finally {
      this.download = null;
    }
  }

  private async activate(model: EmbeddingModel): Promise<void> {
    this.progress({ modelId: model.id, phase: 'index', percent: 0 });
    const candidate = new SearchWorker(model, this.modelDirectory(model), this.options.report);
    this.candidate = candidate;
    try {
      await candidate.request([], undefined, ACTIVATE_TIMEOUT_MS);
      if (this.closed) throw new Error('embedding service closed');
      await this.saveActive(model.id);
      const old = this.worker;
      this.worker = candidate;
      this.candidate = null;
      await old?.close().catch(() => {});
    } finally {
      if (this.candidate === candidate) {
        this.candidate = null;
        await candidate.close();
      }
    }
  }

  async action(action: EmbeddingAction, modelId?: string): Promise<EmbeddingSettingsResult> {
    const done = (ok: boolean, message?: string, cancelled?: boolean): EmbeddingSettingsResult =>
      ({ ok, status: this.status(), message, cancelled });
    if (action === 'cancel') {
      this.download?.abort(new Error('cancelled'));
      return done(true);
    }
    if (this.closed || this.operation) return done(false, 'busy');
    if (action === 'disable' && this.activeId === null) return done(true);
    const model = EMBEDDING_MODELS.find((item) => item.id === (modelId ?? (action === 'disable' ? this.activeId : DEFAULT_EMBEDDING_MODEL)));
    if (!model) return done(false, 'unknown-model');
    this.progress({ modelId: model.id, phase: action === 'download' ? 'download' : 'index', percent: 0 });
    let failure: unknown;
    try {
      if (action === 'disable') await this.stopActive();
      if (action === 'remove') {
        if (this.activeId === model.id) await this.stopActive();
        for (const file of [...model.assets.map((asset) => asset.name), EMBEDDING_INDEX_FILE, MEMORY_EMBEDDING_INDEX_FILE]) {
          await rm(path.join(this.modelDirectory(model), file), { force: true });
        }
      }
      if (action === 'download' || action === 'enable') {
        await this.downloadAssets(model);
        if (action === 'enable') await this.activate(model);
      }
    } catch (error) {
      failure = error;
    } finally {
      this.progress(null);
    }
    if (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      return done(false, message === 'cancelled' ? undefined : message, message === 'cancelled');
    }
    return done(true);
  }

  async searchMemory(query: string, documents: MemorySemanticDocument[], budgetMs: number): Promise<string[]> {
    const model = this.active;
    if (!model || !documents.length || this.pendingQueries >= 2 || this.closed) return [];
    const worker = this.worker ??= new SearchWorker(model, this.modelDirectory(model), this.options.report);
    this.pendingQueries++;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const pending = worker.request(documents, query).catch(async () => {
      if (this.worker === worker) {
        this.worker = null;
        await worker.close().catch(() => {});
      }
      return [];
    }).finally(() => { this.pendingQueries--; });
    try {
      const semantic = await Promise.race([pending, new Promise<string[]>((resolve) => {
        timeout = setTimeout(() => resolve([]), budgetMs);
      })]);
      return this.worker === worker ? semantic : [];
    } finally {
      clearTimeout(timeout);
    }
  }

  close(): void {
    this.closed = true;
    this.download?.abort(new Error('cancelled'));
    void this.worker?.close().catch(() => {});
    void this.candidate?.close().catch(() => {});
  }
}
