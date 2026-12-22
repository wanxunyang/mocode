import { app, ipcMain, type BrowserWindow } from 'electron';
import { LocalJev, jevId } from './jev.js';
import { jevDecision, jevInput, type VoiceContext } from './intent.js';

export class VoiceJudge {
  private readonly jev = new LocalJev();

  constructor(_models: string, main: () => BrowserWindow | null | undefined, _mute: () => void) {
    ipcMain.handle('work:judge-status', (event) => {
      if (event.sender !== main()?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false };
      return { ready: this.jev.available(), label: 'Jev 0.8B', selected: jevId, options: [], downloading: false, bytes: 0, percent: 0 };
    });
    // 旧客户端不能再切换为远程预设或下载 Qwen。
    for (const action of ['select', 'download', 'cancel']) {
      ipcMain.handle(`work:judge-${action}`, () => ({ ok: false, message: '仅支持本地微调版 Jev' }));
    }
    app.once('will-quit', () => this.release());
  }

  check() { this.jev.check(); }
  async warmup(signal: AbortSignal, onFailure: () => void) {
    this.jev.onFailure = onFailure;
    await this.jev.classify(jevInput('你好'), signal);
  }
  release() { this.jev.onFailure = undefined; this.jev.release(); }

  async decide(text: string, _running: boolean, _previous: string, _status: string, cancel: AbortSignal, context: VoiceContext) {
    if (context.taskState === 'waiting_approval') return 'IGNORE' as const;
    return jevDecision(await this.jev.classify(jevInput(text, context), cancel));
  }
}
