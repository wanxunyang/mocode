/**
 * ACP 桥接层的「下游」：一个 mocode Agent Host 子进程。
 *
 * 为什么是子进程而不是进程内调用：`src/host/stdio.ts` 是模块级单例状态（当前 session、
 * 当前 run、审批表），并且它自己读 stdin、写 stdout 当协议通道。ACP 服务进程的 stdin/stdout
 * 已经被 JSON-RPC 占用，两者只能分进程。
 *
 * 为什么按 **cwd 每会话一个 host**：host 的当前会话是进程级状态，切换会话等于把
 * 内存里的 history 换掉；手机上「一边看 A 会话一边让 B 跑」是常态，一个 host 做不到。
 * 代价是每个会话一次完整 host 初始化（MCP / 记忆 GC），所以按需懒建、close 时杀掉。
 *
 * 复用 `buildEntryArgs`：它与 `mocode run --bg` 同一条自举路径，dev（tsx 跑 src）与
 * 生产（node 跑 dist）自动适配 —— 不要在这里手写 tsx loader 或 bin 路径。
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { buildEntryArgs } from '../jobs/launch.js';

/** host 事件信封（与 src/host/protocol.ts 的 HostEnvelope 同构，这里只读不写）。 */
export interface HostEvent {
  event: string;
  payload: Record<string, unknown>;
  requestId?: string;
}

export interface HostProcessOptions {
  /** host 的沙箱根与会话目录基准。 */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  onEvent: (event: HostEvent) => void;
  /** host 侧业务错误（`type: 'error'` 信封）。 */
  onError?: (message: string, requestId?: string) => void;
  /** host 的 stderr 诊断。 */
  onDiagnostic?: (chunk: string) => void;
  /** host 进程退出（正常关闭时 expected=true）。 */
  onExit?: (info: { code: number | null; expected: boolean }) => void;
  /** 测试注入：替换真实 spawn。 */
  spawnImpl?: typeof spawn;
}

interface PendingCommand {
  resolve: (event: HostEvent) => void;
  reject: (cause: Error) => void;
  timer: NodeJS.Timeout;
}

/** 一次性命令（sessions / usage / settings…）的默认等待上限。 */
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;

export class HostProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly options: HostProcessOptions;
  private readonly pending = new Map<string, PendingCommand>();
  private buffer = '';
  private closed = false;
  private expectedStop = false;

  private constructor(child: ChildProcessWithoutNullStreams, options: HostProcessOptions) {
    this.child = child;
    this.options = options;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.feed(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => this.options.onDiagnostic?.(chunk));
    child.once('error', (cause) => {
      this.failAll(new Error(`mocode agent host failed: ${cause.message}`));
      this.options.onExit?.({ code: null, expected: this.expectedStop });
    });
    child.once('exit', (code) => {
      this.closed = true;
      this.failAll(new Error(`mocode agent host exited (code ${code ?? 'null'}).`));
      this.options.onExit?.({ code, expected: this.expectedStop });
    });
    // stdin 写入失败（host 已死）不能让进程抛未捕获错误。
    child.stdin.on('error', () => undefined);
  }

  static start(options: HostProcessOptions): HostProcess {
    const spawnImpl = options.spawnImpl ?? spawn;
    // `acp-host` 是 mocode 的内部入口（src/index.ts）：它不解析 argv、不读环境校验，
    // 直接 await import('./host/stdio.js')。不复用 bin/mocode-agent-host.js 是因为那个
    // 文件只 import '../dist/...'，开发态（tsx 跑 src）下 dist 可能不存在。
    //
    // 刻意不传 `env`：不传时 spawn 原样继承父进程环境，而显式合并 process.env
    // 既触犯「环境变量只在 src/config/** 读」的护栏，也没有任何调用方需要额外变量。
    const child = spawnImpl(process.execPath, buildEntryArgs(['acp-host']), {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    return new HostProcess(child, options);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** 发一条命令；不做请求关联，响应由 onEvent 统一收。 */
  send(command: Record<string, unknown>): void {
    if (this.closed) return;
    try {
      this.child.stdin.write(`${JSON.stringify(command)}\n`);
    } catch {
      // EPIPE：host 已退出，onExit 会把错误交给调用方。
    }
  }

  /**
   * 发一条**一次性**命令并等它带同一 requestId 的回执事件。
   *
   * 只适用于 host 里「一条命令一个事件」的形状（sessions_report / usage_report /
   * settings_state / mode_changed …）。`run` 是多事件长流，必须走 onEvent。
   */
  request(command: Record<string, unknown>, options: { timeoutMs?: number } = {}): Promise<HostEvent> {
    const id = typeof command.id === 'string' ? command.id : randomUUID();
    const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    return new Promise<HostEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`mocode agent host did not answer "${String(command.type)}" within ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.send({ ...command, id });
    });
  }

  /** 关闭 host：先关 stdin（host 会走自己的收尾：落盘会话、反思、关 MCP），超时后强杀。 */
  async close(graceMs = 3_000): Promise<void> {
    if (this.closed) return;
    this.expectedStop = true;
    try {
      this.child.stdin.end();
    } catch {
      // 已关闭。
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          this.child.kill();
        } catch {
          // 已退出。
        }
        resolve();
      }, graceMs);
      timer.unref?.();
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private feed(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index !== -1) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim()) this.handleLine(line);
      index = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // host 的 stdout 只该有 NDJSON；解析不了说明有东西污染了协议流，如实报出去。
      this.options.onDiagnostic?.(`[acp] ignored a non-JSON line from the host: ${line.slice(0, 200)}\n`);
      return;
    }
    if (typeof parsed !== 'object' || parsed === null) return;
    const envelope = parsed as {
      type?: unknown;
      requestId?: unknown;
      event?: unknown;
      payload?: unknown;
      error?: unknown;
    };
    const requestId = typeof envelope.requestId === 'string' ? envelope.requestId : undefined;
    if (envelope.type === 'error') {
      const message = typeof envelope.error === 'string' ? envelope.error : 'mocode agent host error.';
      const pending = requestId ? this.pending.get(requestId) : undefined;
      if (pending && requestId) {
        this.pending.delete(requestId);
        clearTimeout(pending.timer);
        pending.reject(new Error(message));
      } else {
        this.options.onError?.(message, requestId);
      }
      return;
    }
    if (envelope.type !== 'event' || typeof envelope.event !== 'string') return;
    const event: HostEvent = {
      event: envelope.event,
      payload:
        typeof envelope.payload === 'object' && envelope.payload !== null
          ? (envelope.payload as Record<string, unknown>)
          : {},
      ...(requestId ? { requestId } : {}),
    };
    if (requestId) {
      const pending = this.pending.get(requestId);
      if (pending) {
        this.pending.delete(requestId);
        clearTimeout(pending.timer);
        pending.resolve(event);
      }
    }
    this.options.onEvent(event);
  }

  private failAll(cause: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(cause);
    }
    this.pending.clear();
  }
}
