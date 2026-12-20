import { Worker } from 'node:worker_threads';
import { voiceModelStatus } from './asr.js';

const JOIN_MS = 800;
const LIMIT_MS = 4000;
const MAX_PENDING = 6;

type Segment = { segmentId: number; startedAt: number; endedAt: number };
type Result = { generation: number; segmentId: number; text: string | null };

/** 每个胶囊窗口独占一条识别队列。只有开麦时才加载本地模型。 */
export class CapsuleSpeech {
  private worker?: Worker;
  private modelDir?: string;
  private remote?: import('./remote.js').RemoteVoice;
  private abort?: AbortController;
  private queue = Promise.resolve();
  private disposed = false;
  private generation = 0;
  private nextId = 1;
  private draining = false;
  private speaking?: number;
  private pending: Segment[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private text = '';
  private lastVoice = 0;
  private deadline = 0;

  constructor(
    private readonly onText: (text: string, generation: number) => void,
    private readonly onState: (caption: string, error: string, mic: boolean) => void,
  ) {}

  open(remote?: import('./remote.js').RemoteVoice): number {
    if (this.disposed) throw new Error('胶囊已关闭');
    if (this.draining) throw new Error('请等待转写完成');
    if (this.modelDir || this.remote) return this.generation;
    if (remote) {
      this.remote = remote;
      this.abort = new AbortController();
    } else {
      const { ready, dir } = voiceModelStatus();
      if (!ready) throw new Error('请先在设置中下载本地语音模型');
      this.modelDir = dir;
    }
    const generation = ++this.generation;
    this.onState('', '', true);
    return generation;
  }

  // 没有输入设备时 getUserMedia 会立即失败，避免在原生模型初始化期间终止线程。
  private startWorker(): Worker {
    const worker = new Worker(new URL('./capsule-worker.js', import.meta.url), { workerData: { modelDir: this.modelDir } });
    this.worker = worker;
    const fail = () => {
      if (this.worker === worker) this.close('本地语音识别不可用，请回主窗口检查模型');
    };
    worker.on('error', fail).on('exit', fail).on('messageerror', fail);
    worker.on('message', (result: Result) => {
      if (worker === this.worker && result.generation === this.generation) this.decoded(result);
    });
    return worker;
  }

  mute(): void { this.close(''); }

  dispose(): void {
    this.disposed = true;
    this.close('');
  }

  private close(error: string): void {
    ++this.generation;
    const worker = this.worker;
    this.worker = undefined;
    this.modelDir = undefined;
    this.abort?.abort();
    this.abort = undefined;
    this.remote = undefined;
    this.queue = Promise.resolve();
    worker?.postMessage({ type: 'close' });
    clearTimeout(this.timer);
    this.speaking = undefined;
    this.pending = [];
    this.draining = false;
    this.nextId = 1;
    this.text = '';
    if (!this.disposed) this.onState('', error, false);
  }

  accept(payload: Record<string, unknown>): boolean {
    const { type, generation, segmentId, samples, sampleRate, startedAt, endedAt } = payload;
    if ((!this.modelDir && !this.remote) || generation !== this.generation || this.draining) return false;
    if (typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt) || startedAt <= 0) return false;
    if (type === 'speech') {
      this.speaking = startedAt;
      this.schedule();
      return true;
    }
    if (type !== 'segment' || typeof segmentId !== 'number' || !Number.isSafeInteger(segmentId) || segmentId < 1) return false;
    if (segmentId < this.nextId) return true; // 已收过的封段不得再次解码
    if (segmentId !== this.nextId || typeof endedAt !== 'number' || !Number.isSafeInteger(endedAt) || endedAt < startedAt ||
        typeof sampleRate !== 'number' || !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000 ||
        !(samples instanceof Float32Array) || !samples.length || samples.length > sampleRate * 20) {
      this.close('语音片段不完整，请重新开麦重说');
      return false;
    }
    ++this.nextId;
    this.speaking = undefined;
    this.pending.push({ segmentId, startedAt, endedAt });
    try {
      const remote = this.remote;
      if (remote && this.abort) {
        const signal = this.abort.signal;
        this.queue = this.queue.then(async () => {
          if (signal.aborted) return;
          const text = await remote(samples, sampleRate, signal);
          if (!signal.aborted) this.decoded({ generation, segmentId, text });
        }).catch(error => {
          if (!signal.aborted) this.close(error instanceof Error ? error.message : '远端转写失败');
        });
      } else {
        (this.worker ?? this.startWorker()).postMessage({ generation, segmentId, samples, sampleRate });
      }
    } catch {
      this.close('语音片段未发送，请重新开麦');
      return false;
    }
    this.draining = this.pending.length >= MAX_PENDING;
    this.progress();
    this.schedule();
    return true;
  }

  private progress(): void {
    const label = this.text ? `待合并 · ${this.text}` : '转写中…';
    this.onState(label, this.draining ? `已暂停收音，剩余 ${this.pending.length} 段` : '', !this.draining);
  }

  private decoded(result: Result): void {
    const segment = this.pending.shift();
    if (!segment || segment.segmentId !== result.segmentId || result.text === null) {
      this.close('转写失败，请重新开麦重说');
      return;
    }
    const text = result.text.trim();
    if (text && !/^[\s\p{P}]+$/u.test(text)) {
      if (this.text && (segment.startedAt > this.lastVoice + JOIN_MS || Date.now() >= this.deadline)) this.flush();
      if (result.generation !== this.generation) return;
      if (!this.text) this.deadline = Date.now() + LIMIT_MS;
      if (/[a-z0-9]$/i.test(this.text) && /^[a-z0-9]/i.test(text)) this.text += ' ';
      this.text += text;
      this.lastVoice = segment.endedAt;
    }
    if (this.draining && !this.pending.length) {
      this.flush();
      if (result.generation === this.generation) this.close('积压转写完成，请手动开麦');
      return;
    }
    if (this.text || this.pending.length) this.progress();
    else this.onState('未识别到文字', '', true);
    this.schedule();
  }

  // 静音从最后有声帧起算，包含封段和识别耗时；续说时最多等到首次文字的 4 秒上限。
  private schedule(): void {
    clearTimeout(this.timer);
    if (!this.text) return;
    const next = this.pending[0]?.startedAt ?? this.speaking;
    const joinUntil = this.lastVoice + JOIN_MS;
    const due = next !== undefined && next <= joinUntil ? this.deadline : Math.min(joinUntil, this.deadline);
    const delay = due - Date.now();
    if (delay <= 0) this.flush();
    else this.timer = setTimeout(() => this.flush(), delay);
  }

  private flush(): void {
    clearTimeout(this.timer);
    const text = this.text;
    this.text = '';
    if (text) this.onText(text, this.generation);
  }
}
