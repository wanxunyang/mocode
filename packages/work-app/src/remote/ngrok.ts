/**
 * ngrok 远程接入 —— 主进程侧。
 *
 * 目标：手机在任何网络都能连上这台电脑的 MoCode，地址永久固定（ngrok 免费静态
 * dev domain），应用重启自动恢复，全程无需用户手敲命令。
 *
 * 设计要点：
 *  1. **二进制不进安装包**（12MB，多数用户不用远程）。首次启用时下载到
 *     userData/remote/ngrok.exe，.part 原子改名 —— 与 voice/asr.ts 同一套纪律。
 *     下载走 Electron net（自动跟系统代理），本机实测直连 bin.equinox.io 可达。
 *  2. **token/域名存 userData**（remote-config.json），不写 ~/.mocode/config：
 *     后者每个键都会被 core 当环境变量读，密钥不该进 agent 的环境。
 *  3. **进程管理**：spawn ngrok，stdout 按行解析 logfmt；`started tunnel` 即在线。
 *     意外退出按 5s→60s 退避重启；`ERR_NGROK_` 认证类错误不重试（重试也过不了，
 *     只会刷日志），把错误码交给 UI。
 *  4. **免费档拦截页**：浏览器访问 ngrok-free 域名首次会出 interstitial。
 *     APK 的 loadUrl 带 ngrok-skip-browser-warning 头可跳过（见 MainActivity）。
 */
import { app, net } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import path from 'node:path';

export interface RemoteConfig {
  enabled: boolean;
  authtoken: string;
  domain: string;
}

export interface RemoteStatus {
  enabled: boolean;
  configured: boolean;
  /** 二进制已就绪（首次启用会先下载）。 */
  binaryReady: boolean;
  downloading: boolean;
  online: boolean;
  /** https://<domain>，仅 online 时有意义。 */
  url: string | null;
  error: string | null;
  domain: string;
}

const NGROK_ZIP_URL = 'https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-windows-amd64.zip';

function remoteDir(): string { return path.join(app.getPath('userData'), 'remote'); }
function configFile(): string { return path.join(remoteDir(), 'remote-config.json'); }
function binaryPath(): string { return path.join(remoteDir(), 'ngrok.exe'); }

export function loadRemoteConfig(): RemoteConfig {
  try {
    const saved = JSON.parse(readFileSync(configFile(), 'utf8')) as Partial<RemoteConfig>;
    return {
      enabled: saved.enabled === true,
      authtoken: typeof saved.authtoken === 'string' ? saved.authtoken : '',
      domain: typeof saved.domain === 'string' ? saved.domain : '',
    };
  } catch { return { enabled: false, authtoken: '', domain: '' }; }
}

export function saveRemoteConfig(config: RemoteConfig): void {
  mkdirSync(remoteDir(), { recursive: true });
  writeFileSync(configFile(), JSON.stringify(config));
}

/** 域名格式白名单：只接受 ngrok 免费静态域，杜绝把任意 URL 塞进命令行。 */
export function validDomain(domain: string): boolean {
  return /^[a-z0-9][a-z0-9-]{1,60}[a-z0-9]\.ngrok-free\.(app|dev)$/.test(domain);
}

export class NgrokTunnel {
  private child: ChildProcess | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private retryDelay = 5_000;
  private stopped = true;
  private downloading = false;
  /** 进行中的下载：并发 launch（启动自启 + 用户点保存）共享同一个 Promise，不报 already downloading。 */
  private downloadPromise: Promise<void> | null = null;
  private launching = false;
  private online = false;
  private error: string | null = null;
  private port = 0;
  private config: RemoteConfig = { enabled: false, authtoken: '', domain: '' };

  constructor(private readonly onChange: () => void) {}

  status(): RemoteStatus {
    return {
      enabled: this.config.enabled,
      configured: Boolean(this.config.authtoken && this.config.domain),
      binaryReady: existsSync(binaryPath()),
      downloading: this.downloading,
      online: this.online,
      url: this.online && this.config.domain ? `https://${this.config.domain}` : null,
      error: this.error,
      domain: this.config.domain,
    };
  }

  /** 保存配置并按需启停。端口来自已就绪的手机服务（调用方保证先 pair()）。 */
  async apply(config: RemoteConfig, port: number): Promise<RemoteStatus> {
    this.config = config;
    this.port = port;
    this.stopProcess();
    this.error = null;
    if (!config.enabled || !config.authtoken || !config.domain) {
      this.online = false;
      this.onChange();
      return this.status();
    }
    if (!validDomain(config.domain)) {
      this.error = 'invalid_domain';
      this.onChange();
      return this.status();
    }
    this.stopped = false;
    this.retryDelay = 5_000;
    void this.launch();
    return this.status();
  }

  stop(): void {
    this.stopped = true;
    this.stopProcess();
    this.online = false;
    this.onChange();
  }

  private stopProcess(): void {
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    const child = this.child;
    this.child = null;
    this.online = false;
    if (child && child.exitCode === null) {
      try { child.kill(); } catch { /* 已退出 */ }
    }
  }

  private async launch(): Promise<void> {
    // 已有实例在跑/在拉起：不重复 spawn（同一域名两个 ngrok 会互踢）。
    if (this.stopped || this.launching || this.child) return;
    this.launching = true;
    try {
      await this.launchInner();
    } finally {
      this.launching = false;
    }
  }

  private async launchInner(): Promise<void> {
    try {
      if (!existsSync(binaryPath())) await this.ensureDownload();
    } catch (error) {
      if (this.stopped) return;
      this.fail(`download_failed: ${error instanceof Error ? error.message : String(error)}`, true);
      return;
    }
    if (this.stopped || this.child) return;
    // --config 必须指向真实存在的空文件：指向不存在的路径会让 ngrok 直接报
    // "Error reading configuration file" 秒退（实测踩过）。写一个空 YAML 既屏蔽
    // 用户机器上可能残留的默认 ngrok.yml，又能正常启动。
    const emptyConfig = path.join(remoteDir(), 'empty.yml');
    try { writeFileSync(emptyConfig, 'version: "2"\n'); } catch { /* 写不进就不带 --config，退回默认配置 */ }
    const child = spawn(binaryPath(), [
      'http', `--url=${this.config.domain}`, `--authtoken=${this.config.authtoken}`,
      '--log=stdout', '--log-level=info', '--config', emptyConfig,
      String(this.port),
    ], { windowsHide: true });
    this.child = child;
    let buffer = '';
    const consume = (text: string): void => {
      buffer += text;
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        this.handleLine(line);
      }
    };
    child.stdout?.on('data', (chunk: Buffer) => consume(chunk.toString('utf8')));
    // 配置类错误走 stderr（如读不到 config）：不收就会「正在建立隧道…」永远挂着。
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      consume(text);
      if (/^ERROR:/m.test(text) && !this.error) this.fail(text.trim().slice(0, 200), true);
    });
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = null;
      this.online = false;
      // 主动 stop / apply 已把 stopped 置位或换了 child：不再重启。
      if (this.stopped) return;
      // 认证类错误重试也过不了，等用户改配置；其余（断网/边缘抖动）退避重启。
      if (this.error?.startsWith('ERR_NGROK')) { this.onChange(); return; }
      if (!this.error) this.error = `exited(${code ?? '?'})`;
      this.scheduleRetry();
    });
    child.on('error', (error) => {
      if (this.child !== child) return;
      this.child = null;
      this.online = false;
      this.fail(`spawn_failed: ${error.message}`, true);
    });
  }

  private handleLine(line: string): void {
    if (line.includes('msg="started tunnel"')) {
      this.online = true;
      this.error = null;
      this.retryDelay = 5_000;
      this.onChange();
      return;
    }
    const code = /ERR_NGROK_\d+/.exec(line)?.[0];
    if (code) {
      // 认证/域名归属错误：保留错误码不重试，UI 提示检查 token 与域名。
      this.error = code;
      this.onChange();
    }
  }

  private fail(message: string, retry: boolean): void {
    this.error = message;
    this.online = false;
    this.onChange();
    if (retry && !this.stopped) this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.stopped) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.launch();
    }, this.retryDelay);
    this.retryTimer.unref();
    this.retryDelay = Math.min(this.retryDelay * 2, 60_000);
    this.onChange();
  }

  /** 并发安全的下载入口：同一时刻只有一份下载，后到的调用等同一份结果。 */
  private ensureDownload(): Promise<void> {
    if (!this.downloadPromise) {
      this.downloadPromise = this.download().finally(() => { this.downloadPromise = null; });
    }
    return this.downloadPromise;
  }

  /** 下载 zip 并解出 ngrok.exe（zip 内只有这一个文件）。.part 原子改名防半截文件。 */
  private async download(): Promise<void> {
    this.downloading = true;
    this.onChange();
    const zipPart = path.join(remoteDir(), 'ngrok.zip.part');
    const zipFile = path.join(remoteDir(), 'ngrok.zip');
    const exePart = `${binaryPath()}.part`;
    try {
      mkdirSync(remoteDir(), { recursive: true });
      const response = await net.fetch(NGROK_ZIP_URL);
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body as never), createWriteStream(zipPart));
      renameSync(zipPart, zipFile);
      // zip 里就一个 ngrok.exe；用 PowerShell Expand-Archive 解压，避免新增依赖。
      const { execFile } = await import('node:child_process');
      await new Promise<void>((resolve, reject) => {
        execFile('powershell.exe', [
          '-NoProfile', '-Command',
          `Expand-Archive -LiteralPath '${zipFile}' -DestinationPath '${remoteDir()}' -Force`,
        ], { windowsHide: true, timeout: 120_000 }, (error) => (error ? reject(error) : resolve()));
      });
      // Expand-Archive 直接落 ngrok.exe；校验存在即算就绪，清掉 zip。
      if (!existsSync(binaryPath())) {
        if (existsSync(exePart)) renameSync(exePart, binaryPath());
        else throw new Error('ngrok.exe missing after extract');
      }
      rmSync(zipFile, { force: true });
    } finally {
      this.downloading = false;
      rmSync(zipPart, { force: true });
      this.onChange();
    }
  }
}
