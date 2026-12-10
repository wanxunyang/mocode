/**
 * `mocode acp` —— 把 mocode 变成一个 ACP v1 agent，供 Happy / Zed 等客户端接入。
 *
 * 为什么这是「手机远程控制」的最短路径：手机端不必自己写。任何 ACP 客户端
 * （slopus/happy 的 Android/iOS 应用、Zed、各种编辑器）都能通过 `command + args`
 * 拉起一个 agent，再把 session/prompt、权限审批、流式输出全部走协议。
 *
 * stdio 契约与 mocode 其他内部入口一致：
 *   stdout = 协议流（NDJSON JSON-RPC），stderr = 诊断，stdin 关闭 = 收工。
 * 所以这里所有日志都必须走 stderr —— 往 stdout 打一行普通文本就会让客户端解析失败。
 */

import readline from 'node:readline';
import { JsonRpcPeer, RpcError, type RpcPeer } from './jsonrpc.js';
import { AcpAgent } from './agent.js';
import { ACP_METHODS, JSON_RPC_ERRORS } from './protocol.js';

export interface AcpCliOptions {
  cwd?: string;
  /** 仅测试用：注入 stdout / stdin。 */
  stdout?: { write(chunk: string): unknown };
  stdin?: NodeJS.ReadableStream;
  /** 仅测试用：诊断出口。 */
  onDiagnostic?: (message: string) => void;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function requireString(params: Record<string, unknown>, key: string, method: string): string {
  const value = params[key];
  if (typeof value !== 'string' || !value) {
    throw new RpcError({
      code: JSON_RPC_ERRORS.invalidParams,
      message: `${method} requires a non-empty "${key}".`,
    });
  }
  return value;
}

/**
 * 启动 ACP 服务，直到 stdin 关闭。
 *
 * 返回 exit code：0 = 正常收工；1 = 灾难性失败（stdin 无法读取）。
 */
export async function runAcpServer(options: AcpCliOptions = {}): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const stdout = options.stdout ?? process.stdout;
  const diagnostic =
    options.onDiagnostic ??
    ((message: string) => {
      if (!message) return;
      process.stderr.write(message.endsWith('\n') ? message : `${message}\n`);
    });

  const agent = new AcpAgent({ cwd, onDiagnostic: diagnostic });
  // handler 与连接是互相引用的（handler 要能反向调用客户端），用一层 late-bound 引用拆开循环。
  let peerRef: JsonRpcPeer | null = null;
  const peerBridge: RpcPeer = {
    notify: (method, params) => peerRef?.notify(method, params),
    request: (method, params, requestOptions) => {
      if (!peerRef) {
        return Promise.reject(
          new RpcError({ code: JSON_RPC_ERRORS.internal, message: 'ACP connection is not ready.' }),
        );
      }
      return peerRef.request(method, params, requestOptions);
    },
  };
  const peer = new JsonRpcPeer({
    output: stdout,
    onDiagnostic: diagnostic,
    onRequest: (method, rawParams) => handleRequest(agent, method, rawParams),
    onNotification: (method, rawParams) => handleNotification(agent, method, rawParams),
  });
  peerRef = peer;
  agent.attach(peerBridge);

  const stdin = options.stdin ?? process.stdin;
  const input = readline.createInterface({ input: stdin as NodeJS.ReadableStream, crlfDelay: Infinity });
  // 关键：立刻恢复 stdin 流动。ACP 客户端（Happy / Zed）是常驻父进程，
  // 它不会因为我们「暂时没活干」就退出；这里不 unref、也不暂停。
  for await (const line of input) {
    if (!line.trim()) continue;
    peer.feed(`${line}\n`);
  }

  // stdin 关闭 = 客户端断开。给它一次体面的收尾：会话落盘、host 子进程正常退出。
  peer.close(new RpcError({ code: JSON_RPC_ERRORS.internal, message: 'ACP client disconnected.' }));
  await agent.shutdown();
  return 0;
}

function handleNotification(agent: AcpAgent, method: string, rawParams: unknown): void {
  const params = asRecord(rawParams);
  if (method === ACP_METHODS.cancel) {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    if (sessionId) agent.cancel(sessionId);
  }
}

async function handleRequest(agent: AcpAgent, method: string, rawParams: unknown): Promise<unknown> {
  const params = asRecord(rawParams);
  switch (method) {
    case ACP_METHODS.initialize:
      return agent.initialize({
        protocolVersion: typeof params.protocolVersion === 'number' ? params.protocolVersion : 1,
        clientCapabilities: asRecord(params.clientCapabilities) as never,
        clientInfo: (params.clientInfo ?? null) as never,
        _meta: (params._meta ?? null) as never,
      });
    case ACP_METHODS.newSession: {
      const cwd = typeof params.cwd === 'string' ? params.cwd : undefined;
      return agent.newSession({ ...(cwd ? { cwd } : {}), _meta: (params._meta ?? null) as never });
    }
    case ACP_METHODS.loadSession: {
      const sessionId = requireString(params, 'sessionId', method);
      return agent.loadSession({
        sessionId,
        ...(typeof params.cwd === 'string' ? { cwd: params.cwd } : {}),
      });
    }
    case ACP_METHODS.resumeSession: {
      const sessionId = requireString(params, 'sessionId', method);
      return agent.resumeSession({
        sessionId,
        ...(typeof params.cwd === 'string' ? { cwd: params.cwd } : {}),
      });
    }
    case ACP_METHODS.listSessions:
      return agent.listSessions({
        cwd: typeof params.cwd === 'string' ? params.cwd : null,
        cursor: typeof params.cursor === 'string' ? params.cursor : null,
      });
    case ACP_METHODS.closeSession: {
      const sessionId = requireString(params, 'sessionId', method);
      await agent.closeSession(sessionId);
      return {};
    }
    case ACP_METHODS.setMode: {
      const sessionId = requireString(params, 'sessionId', method);
      const modeId = requireString(params, 'modeId', method);
      agent.setMode(sessionId, modeId);
      return {};
    }
    case ACP_METHODS.prompt: {
      const sessionId = requireString(params, 'sessionId', method);
      const prompt = Array.isArray(params.prompt) ? params.prompt : [];
      return agent.prompt(sessionId, { sessionId, prompt: prompt as never });
    }
    case ACP_METHODS.createElicitation:
      // agent 侧不该收到这个（它是 agent → client 的方法），显式拒掉而不是静默吞。
      throw new RpcError({ code: JSON_RPC_ERRORS.methodNotFound, message: `Unsupported method "${method}".` });
    default:
      throw new RpcError({ code: JSON_RPC_ERRORS.methodNotFound, message: `Unsupported method "${method}".` });
  }
}
