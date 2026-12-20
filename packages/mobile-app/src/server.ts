/**
 * MoCode 手机网页端的内嵌服务：局域网 HTTP + WebSocket，由桌面主进程宿主。
 *
 * 设计边界：
 * - 不依赖 Electron。宿主通过 MobileBridgeHost 注入数据与动作，全部复用桌面
 *   现有的任务/会话通道 —— 手机与桌面天然双向同步，不存在第二套执行面。
 * - 配对：二维码 = http://<局域网IP>:<port>/#token。token 持久化在 userData，
 *   可撤销（撤销即换 token，旧设备全部失效）。
 * - 事件：宿主把 pushRenderer 的 'work:agent-event' / 'work:state' 原样广播给
 *   所有已配对 WS 客户端；手机发送的 run/cancel/approval 走宿主同一个处理函数。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import dgram from 'node:dgram';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { WebSocketServer, type WebSocket } from 'ws';

const require = createRequire(import.meta.url);
const QRCode = require('qrcode') as {
  toString(text: string, options: { type: 'svg'; errorCorrectionLevel: 'M'; margin: number; width: number }): Promise<string>;
};

export interface MobileTaskSummary {
  id: string; projectId: string; title: string; status: string;
  createdAt: string; updatedAt: string; sessionId?: string;
  executionMode?: string; plan?: { title: string; done: number; total: number; allDone: boolean };
}

function listFrame(data: Partial<MobileBootstrap>) {
  return {
    device: data.device, workspaces: data.workspaces,
    projects: data.projects?.map(({ id, name }) => ({ id, name })),
    tasks: data.tasks?.map(({ id, projectId, title, status, updatedAt, plan }) => ({
      id, projectId, title, status, updatedAt, plan: plan && { done: plan.done, total: plan.total },
    })),
  };
}

export interface MobileBootstrap {
  device: string;
  projects: { id: string; name: string; root: string }[];
  workspaces: { id: string; name: string; root: string }[];
  tasks: MobileTaskSummary[];
  selectedTaskId: string | null;
}

/** 宿主（桌面主进程）注入的数据与动作。全部是现有函数的薄包装。 */
export interface MobileBridgeHost {
  bootstrap(): MobileBootstrap;
  /** 打开任务：任务记录 + 会话历史 + 恢复快照（currentTaskWorkspace）。 */
  openTask(taskId: string, page?: 'latest' | 'older', before?: number): Promise<Record<string, unknown> | null>;
  /** 某空间的历史会话元数据（listProjectSessions）。 */
  sessions(projectId: string): unknown[];
  createTask(title: string, projectId?: string): { task: MobileTaskSummary };
  adopt(payload: { projectId?: string; sessionId?: string; title?: string }): Promise<Record<string, unknown>>;
  /** 与桌面 work:agent-send 完全同一个处理函数。 */
  send(value: Record<string, unknown>): void;
  /** 语音：模型就绪状态 + 本地识别（复用桌面 voice/asr，手机只录音不装模型）。 */
  voiceStatus?(): { ready: boolean };
  transcribe?(samples: Float32Array, sampleRate: number): Promise<{ ok: boolean; text?: string; message?: string }>;
}

export interface MobileServerOptions {
  userDataDir: string;
  /** 静态手机页面目录（packages/mobile-app/web）。 */
  webRoot: string;
  host: MobileBridgeHost;
  port?: number;
}

export interface MobilePairInfo {
  url: string;
  qrSvg: string;
  port: number;
  addresses: string[];
}

interface PairFile { token: string; port?: number }

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

/**
 * 默认出口网卡的 IPv4：向公网地址发一个 UDP「连接」（不真正发包），
 * 内核按路由表选源地址 —— 这就是手机可达的那块网卡。
 * 多网卡机器（Wi-Fi + VPN/虚拟网卡）上，按网段猜会把二维码指到手机连不上的虚拟网卡。
 */
function defaultRouteAddress(): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const done = (value: string | null): void => {
      try { socket.close(); } catch { /* 已关闭 */ }
      resolve(value);
    };
    socket.once('error', () => done(null));
    try {
      socket.connect(53, '8.8.8.8', () => {
        try {
          const address = socket.address().address;
          done(address && address !== '0.0.0.0' && !address.startsWith('127.') ? address : null);
        } catch { done(null); }
      });
    } catch { done(null); }
    // 无网络时 connect 可能既不回调也不报错：500ms 兜底走启发式。
    setTimeout(() => done(null), 500).unref();
  });
}

/** 局域网 IPv4 候选，默认出口网卡排第一（二维码主地址），其余按物理网段优先。 */
export async function lanAddresses(): Promise<string[]> {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      if (item.address.startsWith('169.254.')) continue;
      out.push(item.address);
    }
  }
  const primary = await defaultRouteAddress();
  const score = (a: string): number =>
    a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 2 : 3;
  out.sort((a, b) => score(a) - score(b));
  if (primary && out.includes(primary)) {
    return [primary, ...out.filter((a) => a !== primary)];
  }
  return out;
}

function tokenEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export class MobileServer {
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private clients = new Set<WebSocket>();
  private token = '';
  private port = 0;
  private savedPort = 0;
  private readonly pairFile: string;

  constructor(private readonly options: MobileServerOptions) {
    this.pairFile = path.join(options.userDataDir, 'mobile-pair.json');
  }

  /** 启动服务并返回配对信息（幂等：已在跑则直接回当前二维码）。 */
  async pair(preferredAddress?: string): Promise<MobilePairInfo> {
    this.loadOrCreateToken();
    if (!this.server) await this.listen();
    const addresses = await lanAddresses();
    // 多网卡机器允许用户显式选一块网卡重生成二维码（默认路由选错时的兜底）。
    const primary = preferredAddress && addresses.includes(preferredAddress)
      ? preferredAddress
      : addresses[0] ?? '127.0.0.1';
    const ordered = [primary, ...addresses.filter((a) => a !== primary)];
    const url = `http://${primary}:${this.port}/#t=${this.token}`;
    const qrSvg = await QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 2, width: 320 });
    return { url, qrSvg, port: this.port, addresses: ordered };
  }

  /**
   * 任意公网入口（ngrok 隧道等）的配对信息：token 与局域网配对同一个 ——
   * 同一台电脑只有一套配对身份，内外网只是入口不同。base 形如 https://xxx.ngrok-free.dev。
   */
  async pairUrlFor(base: string): Promise<MobilePairInfo> {
    this.loadOrCreateToken();
    if (!this.server) await this.listen();
    const url = `${base.replace(/\/+$/, '')}/#t=${this.token}`;
    const qrSvg = await QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 2, width: 320 });
    return { url, qrSvg, port: this.port, addresses: [] };
  }

  status(): { running: boolean; port?: number; clients?: number } {
    if (!this.server) return { running: false };
    return { running: true, port: this.port, clients: this.clients.size };
  }

  /** 撤销全部已配对设备：换 token 并踢掉现有连接。 */
  async revoke(): Promise<MobilePairInfo> {
    this.token = randomBytes(24).toString('base64url');
    this.persist();
    for (const client of this.clients) client.close(4001, 'revoked');
    this.clients.clear();
    return this.pair();
  }

  /** 宿主事件广播：channel 为 'agent-event' | 'state'。 */
  broadcast(channel: string, payload: unknown): void {
    if (!this.clients.size) return;
    const frame = JSON.stringify({ t: channel, d: channel === 'state' ? listFrame(payload as MobileBootstrap) : payload });
    for (const client of this.clients) {
      if (client.readyState === client.OPEN) client.send(frame);
    }
  }

  stop(): void {
    for (const client of this.clients) client.close(1001, 'shutdown');
    this.clients.clear();
    this.wss?.close();
    this.wss = null;
    this.server?.close();
    this.server = null;
  }

  private loadOrCreateToken(): void {
    if (this.token) return;
    try {
      const saved = JSON.parse(readFileSync(this.pairFile, 'utf8')) as PairFile;
      if (typeof saved.token === 'string' && saved.token.length >= 16) {
        this.token = saved.token;
        // 复用上次端口：手机存下的地址在桌面重启后仍然有效（配对一次，永久重连）。
        if (typeof saved.port === 'number' && saved.port > 0 && saved.port < 65536) this.savedPort = saved.port;
        return;
      }
    } catch { /* 首次运行 */ }
    this.token = randomBytes(24).toString('base64url');
    this.persist();
  }

  private persist(): void {
    mkdirSync(path.dirname(this.pairFile), { recursive: true });
    writeFileSync(this.pairFile, JSON.stringify({ token: this.token, port: this.port || undefined } satisfies PairFile));
  }

  private listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => { void this.handleHttp(req, res); });
      const wss = new WebSocketServer({ noServer: true });
      server.on('upgrade', (req, socket, head) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname !== '/ws' || !this.authorized(url.searchParams.get('token'))) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (client) => {
          this.clients.add(client);
          client.on('close', () => this.clients.delete(client));
          client.on('message', (raw) => this.handleClientMessage(client, String(raw)));
          client.send(JSON.stringify({ t: 'hello', d: listFrame(this.options.host.bootstrap()) }));
        });
      });
      // 优先复用上次端口（手机地址不失效）；被占用时回退系统分配，不能让服务起不来。
      const startPort = this.options.port ?? (this.savedPort || 0);
      let fellBack = false;
      server.on('error', (error: NodeJS.ErrnoException) => {
        if (!fellBack && startPort !== 0 && error.code === 'EADDRINUSE') {
          fellBack = true;
          server.listen(0, '0.0.0.0');
          return;
        }
        reject(error);
      });
      server.once('listening', () => {
        const address = server.address();
        this.port = typeof address === 'object' && address ? address.port : 0;
        this.server = server;
        this.wss = wss;
        this.persist();
        resolve();
      });
      server.listen(startPort, '0.0.0.0');
    });
  }

  private authorized(token: string | null): boolean {
    return typeof token === 'string' && this.token !== '' && tokenEquals(token, this.token);
  }

  private handleClientMessage(client: WebSocket, raw: string): void {
    let message: { t?: string; d?: Record<string, unknown> };
    try { message = JSON.parse(raw); } catch { return; }
    try {
      if (message.t === 'send' && message.d) {
        this.options.host.send(message.d);
        return;
      }
      if (message.t === 'refresh') {
        client.send(JSON.stringify({ t: 'state', d: listFrame(this.options.host.bootstrap()) }));
      }
    } catch (error) {
      client.send(JSON.stringify({ t: 'error', d: { message: error instanceof Error ? error.message : String(error) } }));
    }
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // 静态页面本身不鉴权（内容无敏感数据）；所有 API 都要 token。
    if (!url.pathname.startsWith('/api/')) {
      this.serveStatic(url.pathname, res);
      return;
    }
    if (!this.authorized(url.searchParams.get('token'))) {
      this.json(res, 401, { ok: false, message: 'unauthorized' });
      return;
    }
    try {
      await this.handleApi(req, url, res);
    } catch (error) {
      this.json(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) });
    }
  }

  private async handleApi(req: IncomingMessage, url: URL, res: ServerResponse): Promise<void> {
    const host = this.options.host;
    if (req.method === 'GET' && url.pathname === '/api/bootstrap') {
      this.json(res, 200, { ok: true, ...host.bootstrap() });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/task') {
      const taskId = url.searchParams.get('id') ?? '';
      const page = url.searchParams.get('page');
      const before = Number(url.searchParams.get('before'));
      const opened = await host.openTask(taskId, page === 'latest' || page === 'older' ? page : undefined,
        Number.isSafeInteger(before) ? before : 0);
      if (!opened) { this.json(res, 404, { ok: false, message: 'task not found' }); return; }
      this.json(res, 200, { ok: true, ...opened });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/sessions') {
      this.json(res, 200, { ok: true, sessions: host.sessions(url.searchParams.get('projectId') ?? '') });
      return;
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      if (url.pathname === '/api/task') {
        const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : '新会话';
        const projectId = typeof body.projectId === 'string' ? body.projectId : undefined;
        this.json(res, 200, { ok: true, ...host.createTask(title, projectId) });
        return;
      }
      if (url.pathname === '/api/adopt') {
        this.json(res, 200, await host.adopt({
          projectId: typeof body.projectId === 'string' ? body.projectId : undefined,
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
          title: typeof body.title === 'string' ? body.title : undefined,
        }));
        return;
      }
      if (url.pathname === '/api/send') {
        host.send(body);
        this.json(res, 200, { ok: true });
        return;
      }
      if (url.pathname === '/api/transcribe') {
        if (!host.transcribe) { this.json(res, 200, { ok: false, message: '语音识别不可用' }); return; }
        // APK 原生层给的是 16kHz 单声道 int16 PCM（base64）；转成 Float32 交给桌面 ASR。
        const pcm = typeof body.pcm === 'string' ? Buffer.from(body.pcm, 'base64') : null;
        if (!pcm || pcm.length < 3200) { this.json(res, 200, { ok: false, message: '没有听到声音，再试一次' }); return; }
        const count = Math.floor(pcm.length / 2);
        const samples = new Float32Array(count);
        for (let i = 0; i < count; i += 1) samples[i] = pcm.readInt16LE(i * 2) / 32768;
        const sampleRate = Number(body.sampleRate) || 16000;
        this.json(res, 200, await host.transcribe(samples, sampleRate));
        return;
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/voice-status') {
      this.json(res, 200, { ok: true, ready: host.voiceStatus?.().ready === true });
      return;
    }
    this.json(res, 404, { ok: false, message: 'not found' });
  }

  private serveStatic(pathname: string, res: ServerResponse): void {
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = path.resolve(this.options.webRoot, relative);
    // 防目录穿越：解析后必须仍在 webRoot 内。
    if (!file.startsWith(path.resolve(this.options.webRoot) + path.sep) && file !== path.resolve(this.options.webRoot, 'index.html')) {
      this.json(res, 403, { ok: false, message: 'forbidden' });
      return;
    }
    if (!existsSync(file)) {
      // SPA 兜底：未知路径回 index.html。
      const index = path.join(this.options.webRoot, 'index.html');
      if (existsSync(index)) {
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(readFileSync(index));
        return;
      }
      this.json(res, 404, { ok: false, message: 'not found' });
      return;
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(readFileSync(file));
  }

  private json(res: ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(payload));
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // 手机附件走 dataUrl：8 个 4MB 图片 base64 后约 44MB，上限必须盖住它；再大拒绝。
    if (size > 64 * 1024 * 1024) throw new Error('body too large');
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
}

/** 测试与宿主清理用：删除配对文件（撤销并忘记端口）。 */
export function removePairFile(userDataDir: string): void {
  rmSync(path.join(userDataDir, 'mobile-pair.json'), { force: true });
}