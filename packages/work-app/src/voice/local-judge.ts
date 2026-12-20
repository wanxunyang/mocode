import { app, net, utilityProcess, type UtilityProcess } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadEmbeddingAssets, fileHasSize } from '../embedding/assets.js';
import { judgeModel } from './judge-model.js';

export class LocalJudge {
  private downloadController?: AbortController;
  private percent = 0;
  private worker?: UtilityProcess;
  private sequence = 0;
  private pending?: (error: Error) => void;
  private get directory() { return path.join(app.getPath('userData'), 'models', judgeModel.id); }

  status() {
    const ready = judgeModel.assets.every(asset => fileHasSize(path.join(this.directory, asset.name), asset.bytes));
    return { ready, downloading: !!this.downloadController, percent: ready ? 100 : this.percent,
      label: judgeModel.name, bytes: judgeModel.assets.reduce((sum, file) => sum + file.bytes, 0) };
  }

  async download(): Promise<void> {
    if (this.downloadController) throw new Error('本地判断模型正在下载');
    const controller = this.downloadController = new AbortController();
    this.percent = 0;
    try {
      await downloadEmbeddingAssets(judgeModel, this.directory, controller.signal,
        (bytes, total) => { this.percent = Math.min(99, Math.floor(bytes * 100 / total)); },
        (url, init) => net.fetch(url, init));
    } finally {
      this.downloadController = undefined;
      this.percent = 0;
    }
  }

  cancel(): void { this.downloadController?.abort(); }

  dispose(): void {
    this.cancel();
    this.release();
  }

  release(): void {
    this.pending?.(new Error('语音判断已取消'));
    this.worker?.kill();
    this.worker = undefined;
  }

  async classify(system: string, user: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (this.pending) throw new Error('上次语音判断尚未完成');
    if (!this.status().ready) throw new Error('请先在语音设置下载本地 Judge 模型');
    if (!this.worker) {
      const child = utilityProcess.fork(fileURLToPath(new URL('./judge-worker.js', import.meta.url)), [this.directory],
        { serviceName: 'MoCode Voice Judge' });
      this.worker = child;
      child.once('exit', () => {
        if (this.worker !== child) return;
        this.worker = undefined;
        this.pending?.(new Error('本地判断进程退出'));
      });
    }
    const worker = this.worker;
    const id = ++this.sequence;
    return new Promise<string>((resolve, reject) => {
      const finish = (error?: Error, digit?: string) => {
        signal.removeEventListener('abort', abort);
        worker.off('message', result);
        this.pending = undefined;
        if (error) reject(error);
        else if (digit && /^[0-9]$/.test(digit)) resolve(digit);
        else reject(new Error('本地判断结果无效'));
      };
      const abort = () => {
        finish(new Error('语音判断已取消'));
        this.worker = undefined;
        worker.kill();
      };
      const result = (message: { id: number; digit?: string; error?: string }) => {
        if (message.id !== id) return;
        finish(message.error ? new Error(message.error) : undefined, message.digit);
        if (message.error) { this.worker = undefined; worker.kill(); }
      };
      this.pending = finish;
      signal.addEventListener('abort', abort, { once: true });
      worker.on('message', result);
      try { worker.postMessage({ id, system, user }); }
      catch { finish(new Error('本地判断请求失败')); }
    });
  }
}
