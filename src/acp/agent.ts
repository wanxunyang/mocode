/**
 * ACP ⇄ mocode host 的翻译层。
 *
 * 三个「为什么」决定了这里的形状：
 *
 * ① **一个 ACP 会话 = 一个 host 子进程**。host 的当前会话是进程级状态，`run` 的
 *    `sessionId` 只能切到「已存在于磁盘」的会话（不存在会 `could not be restored`）。
 *    手机端一边看 A 会话一边让 B 跑是常态，一个 host 做不到，所以按 ACP 会话懒建 host。
 *
 * ② **prompt 是一轮对话，不是一次工具调用**。ACP 的 `session/prompt` 必须阻塞到本轮
 *    结束才回 `stopReason`；而 host 把一轮拆成 `run_started` / `tool_started` / `text_delta` /
 *    `tool_completed` / `run_completed` 一长串事件。这里把「run 事件流」与
 *    「客户端的一次 prompt 请求」用 runId 对齐，run_finished/aborted/failed 三选一收尾。
 *
 * ③ **审批必须双向**。host 用 `approval_requested` 发问、用 `approval` 命令收答案；
 *    ACP 用反向请求 `session/request_permission` 问客户端。翻译时保持 optionId 与
 *    host 的**标签**一一对应：权限层是把用户回传的字符串跟本地化选项文案比的
 *    （src/permissions/index.ts 的 `result.value === denyOption`），换成 allow/deny
 *    这种语义值会让它永远匹配失败、静默变成「拒绝」。
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { summarizeToolCall } from '../ui/render.js';
import { HostProcess, type HostEvent, type HostProcessOptions } from './host-client.js';
import { RpcError, type RpcPeer } from './jsonrpc.js';
import {
  ACP_AGENT_INFO,
  ACP_PROTOCOL_VERSION,
  JSON_RPC_ERRORS,
  type AcpContentBlock,
  type AcpElicitationPropertySchema,
  type AcpInitializeParams,
  type AcpInitializeResult,
  type AcpListSessionsResult,
  type AcpPromptParams,
  type AcpPromptResult,
  type AcpSessionInfo,
  type AcpSessionModeState,
  type AcpSessionUpdate,
  type AcpStopReason,
  type AcpToolCallContent,
  type AcpToolKind,
} from './protocol.js';

/** 每个工具调用的流式输出只保留尾部这么多字节转发给客户端（长 build 会刷屏）。 */
const TOOL_OUTPUT_TAIL_CHARS = 4_000;

/** 会话 id 前缀：区分「我们造的」与「从磁盘恢复的 mocode 会话 id」。 */
const ACP_SESSION_PREFIX = 'acp-';

type HostMode = 'auto' | 'plan';

interface ActivePrompt {
  runId: string;
  resolve: (result: AcpPromptResult) => void;
  reject: (cause: Error) => void;
}

interface SessionState {
  /** ACP 侧的会话 id；每次 session/new 一个，稳定不变。 */
  acpId: string;
  cwd: string;
  mode: HostMode;
  host: HostBridge | null;
  /** host 在 run_started 里回报的 mocode 会话 id（首次 prompt 之前未知）。 */
  mocodeSessionId?: string;
  /** session/new 时显式指定要恢复的源会话（首个 run 用它续历史）。 */
  pendingSourceSession?: string;
  title?: string;
  activeRunId?: string;
  activePrompt?: ActivePrompt;
  /** toolCallId → 已转发的输出（只留尾部）。 */
  toolOutput: Map<string, string>;
  /** 已发出的 toolCallId 集合：tool_output 可能早于 tool_started 之外的路径。 */
  toolNames: Map<string, string>;
  closed: boolean;
}

/** 桥接层真正用到的 host 能力；测试用假实现满足它即可，不必起子进程。 */
export interface HostBridge {
  send(command: Record<string, unknown>): void;
  close(graceMs?: number): Promise<void>;
}

export interface AcpAgentOptions {
  /** 默认工作目录（`mocode acp` 启动时的 cwd）。 */
  cwd: string;
  /** 诊断输出，默认写 stderr。 */
  onDiagnostic?: (message: string) => void;
  /** 测试注入：替换真实的 host 子进程。 */
  hostFactory?: (options: HostProcessOptions) => HostBridge;
}

export class AcpAgent {
  private readonly sessions = new Map<string, SessionState>();
  private readonly options: AcpAgentOptions;
  private peer: RpcPeer | null = null;
  private clientSupportsNotices = false;
  private clientSupportsElicitation = false;
  private shuttingDown = false;

  constructor(options: AcpAgentOptions) {
    this.options = options;
  }

  /** 连接建立后由 jsonrpc 层注入（反向调用的句柄）。 */
  attach(peer: RpcPeer): void {
    this.peer = peer;
  }

  /* ── 生命周期 ──────────────────────────────────────────────────── */

  initialize(params: AcpInitializeParams): AcpInitializeResult {
    const capabilities = params.clientCapabilities ?? {};
    this.clientSupportsNotices = Boolean(capabilities.session?.notices);
    this.clientSupportsElicitation = Boolean(capabilities.elicitation?.form);
    // 协议版本只做「降级不拒绝」：客户端说 1 我们回 1；它报更高版本时仍回 1，
    // 由它自己决定是否断开（schema 原文：client SHOULD disconnect if unsupported）。
    return {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: {
          // list / resume / close 都是「接上手机就得能干的四件事」里的三件。
          list: {},
          resume: {},
          close: {},
        },
      },
      agentInfo: { ...ACP_AGENT_INFO },
      ...(params.protocolVersion > ACP_PROTOCOL_VERSION
        ? { _meta: { protocolVersionFallback: ACP_PROTOCOL_VERSION } }
        : {}),
    };
  }

  /* ── 会话 ──────────────────────────────────────────────────────── */

  newSession(params: { cwd?: string; _meta?: Record<string, unknown> | null }): {
    sessionId: string;
    modes: AcpSessionModeState;
  } {
    const cwd = this.resolveCwd(params.cwd);
    const acpId = `${ACP_SESSION_PREFIX}${randomUUID()}`;
    const meta = params._meta ?? {};
    const mocode = (meta.mocode ?? {}) as { resume?: unknown };
    const state: SessionState = {
      acpId,
      cwd,
      mode: 'auto',
      host: null,
      // `_meta.mocode.resume` 让客户端「新建一个会话，但接着某条历史线跑」。fork 不在这里做：
      // host 的 fork 是独立命令（sessions action=fork），产出的新 id 要由客户端显式拿来当
      // resume 源，偷偷 fork 会让磁盘上多出一条没人认领的会话。
      ...(typeof mocode.resume === 'string' ? { pendingSourceSession: mocode.resume } : {}),
      toolOutput: new Map(),
      toolNames: new Map(),
      closed: false,
    };
    this.sessions.set(acpId, state);
    return { sessionId: acpId, modes: this.modeState(state) };
  }

  /**
   * 恢复一个**磁盘上已存在**的 mocode 会话。
   *
   * ACP 的 load/resume 给的 sessionId 有两种来源：我们自己造的 `acp-*`（本次进程内新建、
   * 还没跑过），以及 session/list 报出来的 mocode 真 id。前者只需复用状态；
   * 后者要新建状态并把 id 记成「首个 run 用它恢复」。
   */
  loadSession(params: { sessionId: string; cwd?: string }): { modes: AcpSessionModeState } {
    const existing = this.sessions.get(params.sessionId);
    if (existing) {
      if (existing.closed) throw this.notFound(params.sessionId);
      return { modes: this.modeState(existing) };
    }
    const cwd = this.resolveCwd(params.cwd);
    const state: SessionState = {
      acpId: params.sessionId,
      cwd,
      mode: 'auto',
      host: null,
      mocodeSessionId: params.sessionId,
      toolOutput: new Map(),
      toolNames: new Map(),
      closed: false,
    };
    this.sessions.set(params.sessionId, state);
    return { modes: this.modeState(state) };
  }

  resumeSession(params: { sessionId: string; cwd?: string }): { modes: AcpSessionModeState } {
    return this.loadSession(params);
  }

  async closeSession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.closed = true;
    this.sessions.delete(sessionId);
    this.failActivePrompt(state, new RpcError({ code: JSON_RPC_ERRORS.internal, message: 'Session closed.' }));
    await state.host?.close();
  }

  /**
   * 会话列表：**直接读磁盘**，不拉 host。
   *
   * 拉 host 意味着 MCP 初始化 + 记忆 GC（秒级），而列表是手机打开应用的第一屏。
   * 这里只读 `<cwd>/.mocode/sessions/<id>/session.json` 的头部字段，不触发 config 单例
   * （那在没有模型配置时会 process.exit）。
   */
  listSessions(params: { cwd?: string | null; cursor?: string | null }): AcpListSessionsResult {
    const cwd = this.resolveCwd(params.cwd ?? undefined);
    const sessions = readSessionHeaders(cwd).map(
      (header): AcpSessionInfo => ({
        sessionId: header.id,
        cwd,
        ...(header.firstUser ? { title: header.firstUser.slice(0, 120) } : {}),
        ...(header.createdAt ? { updatedAt: header.createdAt } : {}),
      }),
    );
    // 本次进程内新建、还没落盘的会话也报出去：手机刚开一个新会话，列表里就该有它。
    for (const state of this.sessions.values()) {
      if (state.mocodeSessionId || state.closed) continue;
      sessions.unshift({
        sessionId: state.acpId,
        cwd: state.cwd,
        ...(state.title ? { title: state.title } : {}),
        ...(state.activeRunId ? { _meta: { running: true } } : {}),
      } as AcpSessionInfo);
    }
    return { sessions };
  }

  setMode(sessionId: string, modeId: string): void {
    const state = this.requireSession(sessionId);
    const mode = modeId === 'plan' ? 'plan' : 'auto';
    state.mode = mode;
    state.host?.send({ id: randomUUID(), type: 'set_mode', mode });
    this.emitUpdate(state, { sessionUpdate: 'current_mode_update', currentModeId: mode });
  }

  /* ── prompt ────────────────────────────────────────────────────── */

  async prompt(sessionId: string, params: AcpPromptParams): Promise<AcpPromptResult> {
    const state = this.requireSession(sessionId);
    if (this.shuttingDown) {
      throw new RpcError({ code: JSON_RPC_ERRORS.internal, message: 'mocode ACP server is shutting down.' });
    }
    const { prompt, attachments } = translatePrompt(params.prompt);
    if (!prompt && attachments.length === 0) {
      return { stopReason: 'end_turn' };
    }
    // 同步建 host 并同步下发 run：prompt 不能在 await 处让出，
    // 否则调用方拿到的 promise 与「host 已经收到命令」之间插进一个微任务边界，
    // 紧跟着的 cancel/set_mode 就可能先于 run 到达 host（顺序即语义）。
    const host = this.ensureHost(state);
    const runId = randomUUID();

    // 已有轮在跑：按 steer 投递 —— host 会在下一个 step 边界把它并进当前轮，
    // 这条 prompt 立即以 end_turn 收尾（它在 ACP 语义里已被「当前轮」吸收）。
    if (state.activeRunId) {
      host.send({
        id: runId,
        type: 'run',
        prompt,
        ...(attachments.length ? { attachments } : {}),
        delivery: 'steer',
      });
      return { stopReason: 'end_turn' };
    }

    const firstLine = prompt.split('\n')[0]?.slice(0, 120) ?? '';
    if (firstLine && !state.title) {
      state.title = firstLine;
      this.emitUpdate(state, { sessionUpdate: 'session_info_update', title: firstLine });
    }
    if (prompt) {
      this.emitUpdate(state, {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: prompt },
      });
    }

    const done = new Promise<AcpPromptResult>((resolve, reject) => {
      state.activePrompt = { runId, resolve, reject };
    });
    state.activeRunId = runId;
    host.send({
      id: runId,
      type: 'run',
      prompt,
      ...(attachments.length ? { attachments } : {}),
      mode: state.mode,
      ...(state.mocodeSessionId ? { sessionId: state.mocodeSessionId } : {}),
    });
    return done;
  }

  cancel(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state?.host) return;
    state.host.send({ id: randomUUID(), type: 'cancel' });
  }

  /** 进程退出前收尾：所有 host 走正常关闭（落盘会话 + 反思），超时强杀。 */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const states = [...this.sessions.values()];
    this.sessions.clear();
    for (const state of states) {
      state.closed = true;
      this.failActivePrompt(state, new RpcError({ code: JSON_RPC_ERRORS.internal, message: 'ACP server closed.' }));
    }
    await Promise.all(states.map((state) => state.host?.close().catch(() => undefined)));
  }

  /* ── host 事件 → ACP update ────────────────────────────────────── */

  private onHostEvent(state: SessionState, event: HostEvent): void {
    if (state.closed) return;
    const payload = event.payload;
    switch (event.event) {
      case 'runtime_ready':
        return;
      case 'run_started': {
        // host 在这里第一次报出真实的 mocode 会话 id；此后 resume 都按它走。
        if (typeof payload.sessionId === 'string' && payload.sessionId) {
          state.mocodeSessionId = payload.sessionId;
        }
        return;
      }
      case 'text_delta': {
        const text = typeof payload.text === 'string' ? payload.text : '';
        if (text) {
          this.emitUpdate(state, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
          });
        }
        return;
      }
      case 'tool_started': {
        const id = typeof payload.id === 'string' ? payload.id : '';
        const name = typeof payload.name === 'string' ? payload.name : 'tool';
        const args = typeof payload.arguments === 'string' ? payload.arguments : '';
        if (!id) return;
        state.toolNames.set(id, name);
        this.emitUpdate(state, {
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: summarizeToolCall(name, args) || name,
          name,
          kind: toolKind(name),
          status: 'in_progress',
          ...(args ? { rawInput: safeJson(args) } : {}),
          ...(locationsOf(name, args).length ? { locations: locationsOf(name, args) } : {}),
        });
        return;
      }
      case 'tool_output': {
        const id = typeof payload.id === 'string' ? payload.id : '';
        const chunk = typeof payload.chunk === 'string' ? payload.chunk : '';
        if (!id || !chunk) return;
        const next = `${state.toolOutput.get(id) ?? ''}${chunk}`;
        const tail = next.length > TOOL_OUTPUT_TAIL_CHARS ? next.slice(-TOOL_OUTPUT_TAIL_CHARS) : next;
        state.toolOutput.set(id, tail);
        this.emitUpdate(state, {
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          content: [{ type: 'content', content: { type: 'text', text: tail } }],
        });
        return;
      }
      case 'tool_completed': {
        const id = typeof payload.id === 'string' ? payload.id : '';
        if (!id) return;
        const name = typeof payload.name === 'string' ? payload.name : (state.toolNames.get(id) ?? 'tool');
        const output = typeof payload.output === 'string' ? payload.output : '';
        const status = typeof payload.status === 'string' ? payload.status : 'success';
        const failed = status !== 'success' && status !== 'partial';
        const changedFiles = Array.isArray(payload.changedFiles)
          ? payload.changedFiles.filter((file): file is string => typeof file === 'string')
          : [];
        const content: AcpToolCallContent[] = [];
        if (output) content.push({ type: 'content', content: { type: 'text', text: output } });
        for (const file of changedFiles.slice(0, 50)) {
          content.push({ type: 'content', content: { type: 'text', text: file } });
        }
        state.toolOutput.delete(id);
        state.toolNames.delete(id);
        this.emitUpdate(state, {
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          title: name,
          status: failed ? 'failed' : 'completed',
          ...(content.length ? { content } : {}),
          ...(changedFiles.length ? { locations: changedFiles.slice(0, 50).map((file) => ({ path: file })) } : {}),
        });
        return;
      }
      case 'live_usage': {
        const usage = payload.contextUsage;
        if (usage && typeof usage === 'object') {
          const snapshot = usage as { tokens?: unknown; window?: unknown };
          const used = typeof snapshot.tokens === 'number' ? snapshot.tokens : 0;
          const size = typeof snapshot.window === 'number' ? snapshot.window : 0;
          if (size > 0) this.emitUpdate(state, { sessionUpdate: 'usage_update', used, size });
        }
        return;
      }
      case 'model_retry':
        this.notice(state, 'warning', 'Model request failed; retrying', event);
        return;
      case 'image_relief':
        if (payload.phase === 'start') {
          this.notice(state, 'info', 'Compressing images for the request');
        }
        return;
      case 'context_compacting':
        this.notice(state, 'info', 'Compacting context');
        return;
      case 'context_compacting_done':
        if (payload.failed === true) this.notice(state, 'warning', 'Context compaction failed');
        return;
      case 'stalled':
        this.notice(
          state,
          'warning',
          `Stopped after repeated identical ${typeof payload.code === 'string' ? payload.code : 'tool'} failures`,
        );
        return;
      case 'no_reply':
        return;
      case 'run_completed': {
        // host 在 run_started 与 run_completed 都会带 sessionId；两者任一到达就记住，
        // 这样客户端在首轮中途重连也不会丢会话归属。
        if (typeof payload.sessionId === 'string' && payload.sessionId) {
          state.mocodeSessionId = payload.sessionId;
        }
        const stopReason = stopReasonOf(payload.terminationReason);
        this.finishPrompt(state, event.requestId, { stopReason });
        return;
      }
      case 'run_aborted': {
        this.finishPrompt(state, event.requestId, { stopReason: 'cancelled' });
        return;
      }
      case 'run_failed': {
        const message = typeof payload.message === 'string' ? payload.message : 'mocode run failed.';
        this.failPrompt(state, event.requestId, new RpcError({ code: JSON_RPC_ERRORS.internal, message }));
        return;
      }
      case 'run_idle':
        this.finishPrompt(state, event.requestId, { stopReason: 'cancelled' });
        return;
      case 'mode_changed': {
        const mode = payload.mode === 'plan' ? 'plan' : 'auto';
        state.mode = mode;
        this.emitUpdate(state, { sessionUpdate: 'current_mode_update', currentModeId: mode });
        return;
      }
      case 'approval_requested': {
        void this.handleApproval(state, payload, event.requestId);
        return;
      }
      default:
        return;
    }
  }

  /**
   * host 的审批请求 → ACP 的反向请求。
   *
   * `kind: 'permission'` 是工具授权（选项就是权限层的本地化文案，必须原样回传）；
   * `kind: 'ask_human'` 是模型主动提问（模型给的选项 + 允许自由输入），
   * 有 elicitation 能力时走表单，否则退化成 request_permission 的选项列表，
   * 客户端不支持时如实回 cancelled —— 绝不替用户「默认选第一项」。
   */
  private async handleApproval(
    state: SessionState,
    payload: Record<string, unknown>,
    runId: string | undefined,
  ): Promise<void> {
    const peer = this.peer;
    const approvalId = typeof payload.approvalId === 'string' ? payload.approvalId : '';
    if (!peer || !approvalId || !state.host) return;
    const kind = payload.kind === 'ask_human' ? 'ask_human' : 'permission';
    const title = typeof payload.title === 'string' ? payload.title : 'Approve this action?';
    const detail = typeof payload.detail === 'string' ? payload.detail : '';
    const options = Array.isArray(payload.options)
      ? payload.options.filter((option): option is string => typeof option === 'string')
      : [];
    const allowCustom = payload.allowCustom !== false;
    const toolCallId = runId ? `${runId}:approval` : approvalId;

    const answer = (action: 'selected' | 'submitted' | 'cancelled', value?: string): void => {
      state.host?.send({
        id: randomUUID(),
        type: 'approval',
        approvalId,
        action,
        ...(value !== undefined ? { value } : {}),
      });
    };

    try {
      if (kind === 'ask_human' && (!options.length || allowCustom)) {
        if (this.clientSupportsElicitation) {
          const properties: Record<string, AcpElicitationPropertySchema> = {
            answer: {
              type: 'string',
              title,
              ...(options.length ? { enum: options } : {}),
            },
          };
          const result = await peer.request('elicitation/create', {
            message: detail ? `${title}\n\n${detail}` : title,
            mode: 'form',
            requestedSchema: { type: 'object', properties, required: ['answer'] },
            sessionId: state.acpId,
          });
          const content = readElicitationContent(result);
          if (content && typeof content.answer === 'string') {
            const value = content.answer;
            // 命中给定选项 → selected；否则是自由文本 → submitted（两者回给模型的措辞不同）。
            answer(options.includes(value) ? 'selected' : 'submitted', value);
            return;
          }
          const action = readElicitationAction(result);
          answer('cancelled');
          if (action === 'decline') this.notice(state, 'info', 'Question declined');
          return;
        }
        // 没有 elicitation 能力：只能退回选项列表。模型要自由文本时会拿不到，如实取消。
        if (!options.length) {
          answer('cancelled');
          this.notice(state, 'warning', 'Client cannot answer free-text questions', { payload });
          return;
        }
      }

      const permissionOptions = options.map((label, index) => ({
        optionId: `opt-${index}`,
        name: label,
        kind: permissionKindOf(label, index, options.length),
      }));
      if (!permissionOptions.length) {
        answer('cancelled');
        return;
      }
      const raw = await peer.request('session/request_permission', {
        sessionId: state.acpId,
        toolCall: {
          toolCallId,
          title: detail ? `${title}\n\n${detail}` : title,
          kind: 'other',
          status: 'pending',
        },
        options: permissionOptions,
      });
      const outcome = (raw as { outcome?: { outcome?: string; optionId?: string } } | null)?.outcome;
      if (!outcome || outcome.outcome !== 'selected' || typeof outcome.optionId !== 'string') {
        answer('cancelled');
        return;
      }
      const selectedIndex = permissionOptions.findIndex((option) => option.optionId === outcome.optionId);
      const label = selectedIndex >= 0 ? options[selectedIndex] : undefined;
      if (label === undefined) {
        answer('cancelled');
        return;
      }
      answer('selected', label);
    } catch (cause) {
      // 客户端断开 / 超时：按取消回 host，让权限层 fail-closed。
      answer('cancelled');
      this.diagnostic(`approval forward failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  /* ── 内部工具 ──────────────────────────────────────────────────── */

  private ensureHost(state: SessionState): HostBridge {
    if (state.host) return state.host;
    const create = this.options.hostFactory ?? ((hostOptions: HostProcessOptions) => HostProcess.start(hostOptions));
    const host = create({
      cwd: state.cwd,
      onEvent: (event) => this.onHostEvent(state, event),
      onError: (message) => {
        // 无 requestId 的 host 错误（初始化失败等）：让挂在 prompt 上的客户端立刻知道。
        this.failPrompt(state, undefined, new RpcError({ code: JSON_RPC_ERRORS.internal, message }));
      },
      onDiagnostic: (chunk) => this.diagnostic(chunk.replace(/\s+$/, '')),
      onExit: (info) => {
        if (info.expected || state.closed) return;
        this.failActivePrompt(
          state,
          new RpcError({
            code: JSON_RPC_ERRORS.internal,
            message: `mocode agent host exited unexpectedly (code ${info.code ?? 'null'}).`,
          }),
        );
      },
    });
    state.host = host;
    // 分叉/恢复：先把源会话接上，第一次 run 就落在那条线上。
    if (state.pendingSourceSession) {
      const source = state.pendingSourceSession;
      state.pendingSourceSession = undefined;
      state.mocodeSessionId = source;
    }
    return host;
  }

  private finishPrompt(state: SessionState, requestId: string | undefined, result: AcpPromptResult): void {
    const active = state.activePrompt;
    if (!active) return;
    if (requestId && active.runId !== requestId) return;
    state.activePrompt = undefined;
    state.activeRunId = undefined;
    state.toolOutput.clear();
    state.toolNames.clear();
    active.resolve(result);
  }

  private failPrompt(state: SessionState, requestId: string | undefined, cause: Error): void {
    const active = state.activePrompt;
    if (!active) return;
    if (requestId && active.runId !== requestId) return;
    state.activePrompt = undefined;
    state.activeRunId = undefined;
    active.reject(cause);
  }

  private failActivePrompt(state: SessionState, cause: Error): void {
    this.failPrompt(state, undefined, cause);
  }

  private emitUpdate(state: SessionState, update: AcpSessionUpdate): void {
    this.peer?.notify('session/update', { sessionId: state.acpId, update });
  }

  private notice(
    state: SessionState,
    severity: 'info' | 'warning' | 'error',
    title: string,
    context?: { payload: Record<string, unknown> },
  ): void {
    // schema 明确要求：客户端没声明 `session.notices` 时 agent MUST NOT 发 notice。
    if (!this.clientSupportsNotices) return;
    const detail = context && typeof context.payload.message === 'string' ? String(context.payload.message) : undefined;
    this.emitUpdate(state, {
      sessionUpdate: 'notice',
      severity,
      title,
      ...(detail ? { description: detail } : {}),
    });
  }

  private requireSession(sessionId: string): SessionState {
    const state = this.sessions.get(sessionId);
    if (!state || state.closed) throw this.notFound(sessionId);
    return state;
  }

  private notFound(sessionId: string): RpcError {
    return new RpcError({
      code: JSON_RPC_ERRORS.resourceNotFound,
      message: `Unknown session "${sessionId}".`,
    });
  }

  private modeState(state: SessionState): AcpSessionModeState {
    return {
      currentModeId: state.mode,
      availableModes: [
        { id: 'auto', name: 'Auto', description: 'Read, write and run commands.' },
        { id: 'plan', name: 'Plan', description: 'Read-only exploration that produces a plan.' },
      ],
    };
  }

  private resolveCwd(cwd: string | undefined): string {
    const raw = cwd?.trim();
    if (!raw) return path.resolve(this.options.cwd);
    if (!path.isAbsolute(raw)) {
      throw new RpcError({ code: JSON_RPC_ERRORS.invalidParams, message: `cwd must be absolute: ${raw}` });
    }
    return path.resolve(raw);
  }

  private diagnostic(message: string): void {
    if (!message) return;
    this.options.onDiagnostic?.(message);
  }
}

/* ── 纯函数：ACP ↔ host 的值翻译 ───────────────────────────────────── */

/** ACP prompt 的 content block → host 的 prompt 文本 + 附件。 */
export function translatePrompt(blocks: readonly AcpContentBlock[]): {
  prompt: string;
  attachments: Array<{ name: string; dataUrl?: string; text?: string }>;
} {
  const texts: string[] = [];
  const attachments: Array<{ name: string; dataUrl?: string; text?: string }> = [];
  let imageIndex = 0;
  let resourceIndex = 0;
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    switch (block.type) {
      case 'text': {
        const text = typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : '';
        if (text) texts.push(text);
        break;
      }
      case 'image': {
        const data = typeof (block as { data?: unknown }).data === 'string' ? (block as { data: string }).data : '';
        const mimeType =
          typeof (block as { mimeType?: unknown }).mimeType === 'string'
            ? (block as { mimeType: string }).mimeType
            : 'image/png';
        if (!data) break;
        imageIndex += 1;
        attachments.push({
          name: `image-${imageIndex}.${mimeSuffix(mimeType)}`,
          dataUrl: `data:${mimeType};base64,${data}`,
        });
        break;
      }
      case 'resource_link': {
        const name =
          typeof (block as { name?: unknown }).name === 'string' ? (block as { name: string }).name : 'resource';
        const uri = typeof (block as { uri?: unknown }).uri === 'string' ? (block as { uri: string }).uri : '';
        if (uri) texts.push(`[${name}](${uri})`);
        break;
      }
      case 'resource': {
        const resource = (block as { resource?: { text?: unknown; uri?: unknown; mimeType?: unknown } }).resource;
        if (!resource) break;
        if (typeof resource.text === 'string') {
          resourceIndex += 1;
          attachments.push({ name: `resource-${resourceIndex}`, text: resource.text });
        } else if (typeof resource.uri === 'string') {
          texts.push(`[resource](${resource.uri})`);
        }
        break;
      }
      default:
        break;
    }
  }
  return { prompt: texts.join('\n\n').trim(), attachments };
}

function mimeSuffix(mimeType: string): string {
  const sub = mimeType.split('/')[1] ?? 'png';
  return sub === 'jpeg' ? 'jpg' : sub.replace(/[^a-z0-9]/gi, '') || 'png';
}

/** mocode 工具名 → ACP 的 ToolKind（决定客户端用什么图标/折叠方式）。 */
export function toolKind(name: string): AcpToolKind {
  switch (name) {
    case 'read_file':
      return 'read';
    case 'grep':
    case 'session_search':
    case 'memory':
      return 'search';
    case 'glob':
      return 'read';
    case 'write_file':
    case 'edit_file':
      return 'edit';
    case 'run_command':
    case 'dev_server':
    case 'browser':
    case 'computer':
    case 'run_flow':
      return 'execute';
    case 'web_search':
    case 'web_fetch':
      return 'fetch';
    case 'plan_update':
    case 'note_append':
      return 'think';
    case 'sub-agent':
    case 'arena':
      return 'other';
    case 'use_skill':
    case 'run_skill':
    case 'ask_human':
    case 'message_bus':
      return 'other';
    default:
      return 'other';
  }
}

/** 路径类工具的 `locations`（客户端据此把工具调用挂到文件树）。 */
export function locationsOf(name: string, argsRaw: string): Array<{ path: string; line?: number }> {
  const args = safeJsonObject(argsRaw);
  if (!args) return [];
  if (!['read_file', 'write_file', 'edit_file'].includes(name)) return [];
  const file = args.path;
  if (typeof file !== 'string' || !file) return [];
  return [{ path: file }];
}

/** host 的终止原因 → ACP 的 StopReason。 */
export function stopReasonOf(reason: unknown): AcpStopReason {
  switch (reason) {
    case 'max_steps':
      return 'max_turn_requests';
    case 'aborted':
      return 'cancelled';
    case 'stalled':
      return 'refusal';
    case 'no_reply':
    case 'completed':
    default:
      return 'end_turn';
  }
}

/**
 * 选项文案 → PermissionOptionKind。
 *
 * 权限层的选项是本地化字符串，没有语义 id 可依；这里只按「最后一项通常是拒绝」
 * 和文案里的否定词做启发。**它只影响客户端怎么画按钮**（红/绿、是否常驻），
 * 真正回传给 host 的仍然是原始文案，所以判错也不会放行危险操作。
 */
export function permissionKindOf(
  label: string,
  index: number,
  total: number,
): 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' {
  const deny = /deny|reject|no\b|拒绝|不允许|取消/i.test(label);
  const always = /always|forever|permanent|不再询问|始终|永久|总是/i.test(label);
  if (deny) return 'reject_once';
  if (always) return 'allow_always';
  if (index === total - 1) return 'reject_once';
  return 'allow_once';
}

function safeJson(raw: string): unknown {
  return safeJsonObject(raw) ?? raw;
}

function safeJsonObject(raw: string): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readElicitationContent(result: unknown): Record<string, unknown> | null {
  const record = result as { action?: unknown; content?: unknown } | null;
  if (!record || record.action !== 'accept') return null;
  const content = record.content;
  return typeof content === 'object' && content !== null ? (content as Record<string, unknown>) : null;
}

function readElicitationAction(result: unknown): string | undefined {
  const record = result as { action?: unknown } | null;
  return typeof record?.action === 'string' ? record.action : undefined;
}

/* ── 磁盘上的会话头（不触发 config 单例） ─────────────────────────── */

interface SessionHeader {
  id: string;
  createdAt?: string;
  firstUser?: string;
  model?: string;
}

/**
 * 读 `<cwd>/.mocode/sessions` 的会话头。
 *
 * 刻意只用 `node:fs`：`src/session/store.ts` 会拉进 config 单例，而 ACP 服务进程
 * 可能在没有模型配置时也被客户端拉起（列会话不该因此 process.exit）。
 */
export function readSessionHeaders(cwd: string, limit = 50): SessionHeader[] {
  const root = path.join(cwd, '.mocode', 'sessions');
  if (!existsSync(root)) return [];
  let entries: string[];
  try {
    entries = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d{8}-\d{6}(?:-\d{3}-[a-f0-9]{8})?$/.test(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const out: SessionHeader[] = [];
  for (const id of entries.sort().reverse()) {
    if (out.length >= limit) break;
    try {
      const rec = JSON.parse(readFileSync(path.join(root, id, 'session.json'), 'utf8')) as Record<string, unknown>;
      out.push({
        id: typeof rec.id === 'string' ? rec.id : id,
        ...(typeof rec.createdAt === 'string' ? { createdAt: rec.createdAt } : {}),
        ...(typeof rec.firstUser === 'string' && rec.firstUser ? { firstUser: rec.firstUser } : {}),
        ...(typeof rec.model === 'string' ? { model: rec.model } : {}),
      });
    } catch {
      // 损坏/未落盘的会话跳过，不能让一条坏文件毁掉整张列表。
    }
  }
  return out;
}
