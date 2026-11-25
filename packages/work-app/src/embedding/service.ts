import { readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { utilityProcess, type UtilityProcess } from 'electron';
import type { OwnerGraphSearchDocument, OwnerGraphSearchHit } from '@mocode/protocol/host';
import { downloadEmbeddingAssets, EMBEDDING_INDEX_FILE, fileHasSize, writeEmbeddingJson, type EmbeddingFetch } from './assets.js';
import {
  DEFAULT_EMBEDDING_MODEL, EMBEDDING_MODELS, type EmbeddingAction, type EmbeddingModel, type EmbeddingOperation,
  type EmbeddingSettingsResult, type EmbeddingSettingsStatus,
} from './models.js';
import { fuseEmbeddingRanks } from './ranking.js';
import type { EmbeddingWorkerReply, EmbeddingWorkerRequest } from './worker.js';

class SearchWorker {
  private readonly worker: UtilityProcess;
  private readonly exited: Promise<void>;
  private readonly pending = new Map<number, {
    resolve: (hits: OwnerGraphSearchHit[]) => void;
    reject: (error: Error) => void;
  }>();
  private sequence = 0;
  private stopped = false;
  private hasExited = false;

  constructor(model: EmbeddingModel, directory: string) {
    // Windows 会复用进程内已加载的同名 DLL，语音和文本检索使用不同版本的 onnxruntime。
    this.worker = utilityProcess.fork(fileURLToPath(new URL('./worker.js', import.meta.url)), [model.id, directory],
      { serviceName: 'MoCode Graph Embeddings', stdio: ['ignore', 'ignore', 'inherit'] });
    this.worker.on('message', (reply: EmbeddingWorkerReply) => {
      const pending = this.pending.get(reply.id);
      this.pending.delete(reply.id);
      if (!pending) return;
      if ('error' in reply) pending.reject(new Error(reply.error));
      else pending.resolve(reply.hits);
    });
    this.exited = new Promise((resolve) => this.worker.once('exit', (code) => {
      this.hasExited = true;
      this.fail(new Error(`embedding process exited (${code})`));
      resolve();
    }));
  }

  private fail(error: Error): void {
    this.stopped = true;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  request(documents: OwnerGraphSearchDocument[], query?: string): Promise<OwnerGraphSearchHit[]> {
    if (this.stopped) return Promise.reject(new Error('embedding worker unavailable'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.worker.postMessage({ id, documents, query } satisfies EmbeddingWorkerRequest); }
      catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async close(): Promise<void> {
    this.fail(new Error('embedding worker stopped'));
    if (!this.hasExited && !this.worker.kill()) this.worker.once('spawn', () => this.worker.kill());
    await this.exited;
  }
}

export class GraphEmbeddingService {
  private activeId: string | null;
  private worker: SearchWorker | null = null;
  private candidate: SearchWorker | null = null;
  private operation: EmbeddingOperation | null = null;
  private download: AbortController | null = null;
  private searchPending = false;
  private closed = false;

  constructor(private readonly directory: string, private readonly options: {
    documents: () => Promise<OwnerGraphSearchDocument[]>;
    progress: (progress: EmbeddingOperation | null) => void;
    fetchFile: EmbeddingFetch;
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
    const candidate = new SearchWorker(model, this.modelDirectory(model));
    this.candidate = candidate;
    try {
      await candidate.request(await this.options.documents());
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
        for (const file of [...model.assets.map((asset) => asset.name), EMBEDDING_INDEX_FILE]) {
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

  async search(lexical: OwnerGraphSearchHit[], query: string, documents: OwnerGraphSearchDocument[])
    : Promise<{ results: OwnerGraphSearchHit[]; searchMode: 'keyword' | 'hybrid' }> {
    const fallback = { results: lexical, searchMode: 'keyword' } as const;
    const model = this.active;
    if (!model || !documents.length || this.searchPending || this.closed) return fallback;
    const worker = this.worker ??= new SearchWorker(model, this.modelDirectory(model));
    this.searchPending = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const pending = worker.request(documents, query).catch(async () => {
      if (this.worker === worker) {
        this.worker = null;
        await worker.close().catch(() => {});
      }
      return [];
    }).finally(() => { this.searchPending = false; });
    try {
      const semantic = await Promise.race([pending, new Promise<OwnerGraphSearchHit[]>((resolve) => {
        timeout = setTimeout(() => resolve([]), 3500);
      })]);
      if (this.worker !== worker || !semantic.length) return fallback;
      return { results: fuseEmbeddingRanks(lexical, semantic), searchMode: 'hybrid' };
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
