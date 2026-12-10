/**
 * NDJSON JSON-RPC 2.0 传输层（ACP 的 wire 格式）。
 *
 * 三条设计约束，都是被 mocode 现有代码逼出来的：
 *
 * ① **stdout 只有一个写者**。ACB 客户端（Happy / 编辑器）把我们的 stdout 当成协议流；
 *    host 子进程里 `layout.contentWrite` 那套「非 TTY 直写 stdout」的兜底一旦漏过来，
 *    整条流就废了（`JSON.parse` 失败 → 客户端当 diagnostic 丢掉 → 用户什么都看不到）。
 *    所以这里的 write 是**同步串行**的：一条消息一次 write，绝不拼接、绝不交错。
 *
 * ② **双向请求**。ACP 不只客户端发请求：`session/request_permission`、
 *    `elicitation/create` 是 agent 反向调用客户端。两边的 id 空间是独立的，
 *    但 id 类型相同，所以入站响应必须按「我方发出且未结算的 id」认领，
 *    否则一个客户端请求的响应会被误当成我方请求的响应。
 *
 * ③ **失败要能落到调用方**。传输层不抛错到事件循环：解析失败的行走 `onError`，
 *    请求 handler 抛错回 JSON-RPC error 响应，客户端断开时所有未结算请求被 reject
 *    —— 让上层的 prompt 能立刻收尾，而不是挂在一个永远不 resolve 的 Promise 上。
 */

import type {
  JsonRpcErrorObject,
  JsonRpcId,
  JsonRpcNotificationMessage,
  JsonRpcRequestMessage,
  JsonRpcResponseMessage,
} from './protocol.js';
import { JSON_RPC_ERRORS } from './protocol.js';

/** handler 收到的上下文：可以用它反向调用客户端。 */
export interface RpcPeer {
  /** 发一个通知（不等待响应）。 */
  notify(method: string, params?: unknown): void;
  /** 发一个请求并等待客户端响应；客户端断开或超时会 reject。 */
  request(method: string, params?: unknown, options?: { timeoutMs?: number }): Promise<unknown>;
}

export interface RpcErrorInfo {
  code: number;
  message: string;
  data?: unknown;
}

export class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(info: RpcErrorInfo) {
    super(info.message);
    this.name = 'RpcError';
    this.code = info.code;
    this.data = info.data;
  }
}

export interface JsonRpcPeerOptions {
  /** 协议流写入端（通常是 process.stdout）。 */
  output: { write(chunk: string): unknown };
  /** 单条消息上限；超长行直接拒掉，不 buffer 到 OOM。 */
  maxMessageBytes?: number;
  /** 请求 handler：返回结果或用 RpcError 拒绝。 */
  onRequest?: (method: string, params: unknown, peer: RpcPeer) => Promise<unknown> | unknown;
  /** 通知 handler：不返回值、不报错（错误只记录）。 */
  onNotification?: (method: string, params: unknown, peer: RpcPeer) => Promise<void> | void;
  /** 传输层诊断（解析失败等）。默认静默，宿主可接 stderr。 */
  onDiagnostic?: (message: string) => void;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (cause: Error) => void;
  timer?: NodeJS.Timeout;
}

const DEFAULT_MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
/** 反向调用客户端的默认超时：客户端崩了不能让 agent 永久挂起。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * 一条 ACP 连接。
 *
 * 用法：`feed()` 逐块喂入 stdout 字节，`close()` 终止所有未结算请求。
 * 刻意不做成 EventEmitter：只有两种入站消息（请求/通知）要分派，
 * 回调比事件名更容易让调用方看清「谁在什么时候被叫」。
 */
export class JsonRpcPeer {
  private readonly output: JsonRpcPeerOptions['output'];
  private readonly options: JsonRpcPeerOptions;
  private readonly pending = new Map<string, PendingRequest>();
  private nextId = 1;
  private buffer = '';
  private closed = false;
  private closedReason: Error | null = null;

  constructor(options: JsonRpcPeerOptions) {
    this.options = options;
    this.output = options.output;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** 当前是否有我方发出的、尚未结算的请求（诊断/测试用）。 */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** 反向调用客户端（权限、提问、fs/terminal 等）。 */
  request(method: string, params?: unknown, options: { timeoutMs?: number } = {}): Promise<unknown> {
    return this.sendRequest(method, params, options);
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.writeMessage({ jsonrpc: '2.0', method, params });
  }

  /** 喂入原始字节；行按 `\n` 切，CRLF 兼容。 */
  feed(chunk: string | Buffer): void {
    if (this.closed) return;
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const maxBytes = this.options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    if (this.buffer.length > maxBytes && !this.buffer.includes('\n')) {
      this.diagnostic(`Dropped an oversized ACP message (> ${maxBytes} bytes without a newline).`);
      this.buffer = '';
      return;
    }
    let index = this.buffer.indexOf('\n');
    while (index !== -1) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim()) this.handleLine(line);
      index = this.buffer.indexOf('\n');
    }
  }

  /**
   * 关掉这条连接：所有未结算的反向请求以 `cause` 失败，后续入站消息被丢弃。
   * 幂等——ACP 客户端断开、host 退出、进程退出信号都往这里走。
   */
  close(cause?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closedReason = cause ?? new RpcError({ code: JSON_RPC_ERRORS.internal, message: 'ACP connection closed.' });
    for (const [, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(this.closedReason);
    }
    this.pending.clear();
  }

  private sendRequest(method: string, params: unknown, options: { timeoutMs?: number }): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        this.closedReason ?? new RpcError({ code: JSON_RPC_ERRORS.internal, message: 'ACP connection closed.' }),
      );
    }
    const id = this.nextId++;
    const key = String(id);
    const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    return new Promise<unknown>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (!this.pending.delete(key)) return;
              reject(
                new RpcError({
                  code: JSON_RPC_ERRORS.internal,
                  message: `ACP client did not answer "${method}" within ${timeoutMs}ms.`,
                }),
              );
            }, timeoutMs)
          : undefined;
      timer?.unref?.();
      this.pending.set(key, { resolve, reject, timer });
      this.writeMessage({ jsonrpc: '2.0', id, method, params });
    });
  }

  private writeMessage(message: unknown): void {
    try {
      // 一条消息一次 write：NDJSON 的正确性依赖「不拼接」，也让测试注入的假 stdout 好断言。
      this.output.write(`${JSON.stringify(message)}\n`);
    } catch (cause) {
      this.diagnostic(`Failed to write ACP message: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.diagnostic('Ignored an ACP message that is not valid JSON.');
      return;
    }
    if (!isRecord(parsed)) {
      this.diagnostic('Ignored a non-object ACP message.');
      return;
    }
    if (typeof parsed.method === 'string') {
      if (parsed.id !== undefined && parsed.id !== null) {
        void this.handleInboundRequest(parsed as unknown as JsonRpcRequestMessage);
      } else {
        void this.handleInboundNotification(parsed as unknown as JsonRpcNotificationMessage);
      }
      return;
    }
    if (parsed.id !== undefined) {
      this.handleInboundResponse(parsed as unknown as JsonRpcResponseMessage);
      return;
    }
    this.diagnostic('Ignored an ACP message that is neither a request, a notification nor a response.');
  }

  private async handleInboundRequest(message: JsonRpcRequestMessage): Promise<void> {
    const handler = this.options.onRequest;
    if (!handler) {
      this.writeError(message.id, {
        code: JSON_RPC_ERRORS.methodNotFound,
        message: `Unsupported ACP method "${message.method}".`,
      });
      return;
    }
    try {
      const result = await handler(message.method, message.params, this.peer());
      // handler 返回 undefined 时按「空结果」回，ACP 里 session/close 这类就是空对象。
      this.writeMessage({ jsonrpc: '2.0', id: message.id, result: result ?? {} });
    } catch (cause) {
      const error =
        cause instanceof RpcError
          ? { code: cause.code, message: cause.message, ...(cause.data !== undefined ? { data: cause.data } : {}) }
          : {
              code: JSON_RPC_ERRORS.internal,
              message: cause instanceof Error ? cause.message : String(cause),
            };
      this.writeError(message.id, error);
    }
  }

  private async handleInboundNotification(message: JsonRpcNotificationMessage): Promise<void> {
    const handler = this.options.onNotification;
    if (!handler) return;
    try {
      await handler(message.method, message.params, this.peer());
    } catch (cause) {
      // 通知没有响应通道，只能落诊断。
      this.diagnostic(
        `ACP notification "${message.method}" failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  private handleInboundResponse(message: JsonRpcResponseMessage): void {
    const key = String(message.id);
    const pending = this.pending.get(key);
    // 不认识的响应不报错：可能是超时/取消后才到的迟到响应，属于正常竞态。
    if (!pending) return;
    this.pending.delete(key);
    if (pending.timer) clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(
        new RpcError({
          code: message.error.code,
          message: message.error.message,
          ...(message.error.data !== undefined ? { data: message.error.data } : {}),
        }),
      );
      return;
    }
    pending.resolve(message.result);
  }

  private writeError(id: JsonRpcId, error: JsonRpcErrorObject): void {
    this.writeMessage({ jsonrpc: '2.0', id, error });
  }

  private peer(): RpcPeer {
    return {
      notify: (method, params) => this.notify(method, params),
      request: (method, params, options) => this.request(method, params, options),
    };
  }

  private diagnostic(message: string): void {
    this.options.onDiagnostic?.(message);
  }
}

/** 把 ACP 客户端发来的 id 归一成字符串 key（数字 1 与 "1" 不能撞车）。 */
export function rpcIdKey(id: JsonRpcId): string {
  return typeof id === 'number' ? `n:${id}` : `s:${id}`;
}
