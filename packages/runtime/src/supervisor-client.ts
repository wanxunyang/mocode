/**
 * Supervisor 宿主的客户端封装：启动、发命令、把事件归并成界面状态。
 *
 * 为什么不直接让 App 自己拼 NDJSON：
 *   1. `SupervisorEnvelope` 的序号去重规则（同一 Host 代次内只认更大的 sequence，
 *      换 Host 代次先收全量快照）必须只有一处实现，否则「重连后卡片重复」会在每个视图里复发；
 *   2. 控制命令与回合命令的 id 语义不同（回合用 taskId、控制用 control-*），
 *      让界面自己拼 id 迟早把控制回执当成回合结束。
 *
 * 本文件在主进程运行（`@mocode/runtime` 只被 main 消费），渲染层通过 IPC 拿 `state`。
 */

import { AgentHostClient, resolveSupervisorHostLaunchSpec, type HostExit, type HostLaunchSpec } from './host-client.js';
import type {
  RunView,
  RunViewIntegration,
  SupervisorCommand,
  SupervisorEnvelope,
  SupervisorRuntimeReadyPayload,
} from '@mocode/protocol/supervisor';

/** 一条主动汇报（App 的 Attention 条与通知流只读这个）。 */
export interface SupervisorNoticeEntry {
  id: number;
  runId?: string;
  level: 'info' | 'attention' | 'done' | 'error';
  text: string;
  channel: 'event' | 'activity';
  createdAt: string;
  /** 唤醒附带的去重键与原因；点「查收」时用它取回原文。 */
  wake?: { key: string; reason: string };
  dispatch?: { runId: string; workspaceRoot: string; taskId?: string; created: boolean };
}

/** 一次活动行（`tool: read_file` 这类高频进度）。只保留每个任务的最新一条。 */
export interface SupervisorActivityEntry {
  runId: string;
  taskId?: string;
  message: string;
  receivedAt: number;
}

export interface SupervisorHostState {
  /** 握手完成后为 true；断线时回到 false，但已收到的 projection 保留。 */
  ready: boolean;
  protocolVersion: number | null;
  /** 本 Host 代次：变化意味着「重连」，此时旧序号全部作废。 */
  hostBootId: string | null;
  projectRoot: string | null;
  /** runId → 投影。终态 Run 也留着：验收视图要能回看已合入的那一单。 */
  views: Record<string, RunView>;
  /** `${runId}:${taskId}` → 最新活动。 */
  activities: Record<string, SupervisorActivityEntry>;
  notices: SupervisorNoticeEntry[];
  /** 最近一次合入报告（预览与真实写盘共用）。 */
  integration: { runId: string; preview?: RunViewIntegration; applied?: boolean } | null;
  /** 最近一次错误；`code` 供界面区分 `INTEGRATION_STALE` 这类可恢复失败。 */
  error: { message: string; code?: string; requestId?: string } | null;
  /** 当前在跑的总控回合（= App taskId）；null 表示空闲。 */
  runningTurn: string | null;
  /** 排队中的消息数（由客户端本地维护，Host 侧不排队）。 */
  queuedTurns: number;
}

export function emptySupervisorState(): SupervisorHostState {
  return {
    ready: false,
    protocolVersion: null,
    hostBootId: null,
    projectRoot: null,
    views: {},
    activities: {},
    notices: [],
    integration: null,
    error: null,
    runningTurn: null,
    queuedTurns: 0,
  };
}

/** 通知最多保留 200 条：这是给人看的流水，不是审计日志。 */
const MAX_NOTICES = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function asView(payload: Record<string, unknown> | undefined): RunView | null {
  const candidate = payload?.view;
  return isRecord(candidate) && typeof candidate.runId === 'string' && Array.isArray(candidate.tasks)
    ? (candidate as unknown as RunView)
    : null;
}

/**
 * 把一条信封归并进状态。**纯函数**：调用方自己保存返回值。
 *
 * 去重规则（与设计文档一致）：
 *   - 同一 `hostBootId` 内，`sequence <= 已有` 的快照直接丢弃；
 *   - `hostBootId` 变化 = 新 Host 代次，旧序号作废（否则重连后第一份快照会被旧序号挡住）。
 * 路由不按「有没有勾子」猜，而是按事件名穷举：未知事件只记 notice，不猜状态。
 */
export function applySupervisorEnvelope(
  state: SupervisorHostState,
  envelope: SupervisorEnvelope,
  noticeSeq: { next: number },
): SupervisorHostState {
  if (envelope.type === 'error') {
    return {
      ...state,
      error: {
        message: envelope.error ?? 'unknown supervisor error',
        ...(envelope.code ? { code: envelope.code } : {}),
        ...(envelope.requestId ? { requestId: envelope.requestId } : {}),
      },
    };
  }
  const event = envelope.event;
  const payload = envelope.payload ?? {};

  if (event === 'runtime_ready') {
    const ready = payload as SupervisorRuntimeReadyPayload;
    const bootId = typeof ready.hostBootId === 'string' ? ready.hostBootId : null;
    const switched = bootId !== null && state.hostBootId !== null && bootId !== state.hostBootId;
    return {
      ...state,
      ready: true,
      protocolVersion: typeof ready.protocolVersion === 'number' ? ready.protocolVersion : null,
      hostBootId: bootId,
      projectRoot: typeof ready.projectRoot === 'string' ? ready.projectRoot : null,
      error: null,
      // 换代次时清掉投影：旧 view 的 sequence 属于另一个进程，留着会被误当作当前状态。
      ...(switched ? { views: {}, activities: {} } : {}),
    };
  }

  if (event === 'orchestration_snapshot') {
    const view = asView(payload);
    if (!view) return state;
    const bootId = typeof payload.hostBootId === 'string' ? payload.hostBootId : state.hostBootId;
    const previous = state.views[view.runId];
    if (previous && bootId === state.hostBootId && view.sequence <= previous.sequence) return state;
    return { ...state, views: { ...state.views, [view.runId]: view } };
  }

  if (event === 'orchestration_activity') {
    const runId = typeof payload.runId === 'string' ? payload.runId : undefined;
    const message = typeof payload.message === 'string' ? payload.message : undefined;
    if (!runId || !message) return state;
    const taskId = typeof payload.taskId === 'string' ? payload.taskId : undefined;
    const key = `${runId}:${taskId ?? '-'}`;
    return {
      ...state,
      activities: {
        ...state.activities,
        [key]: { runId, ...(taskId ? { taskId } : {}), message, receivedAt: Date.now() },
      },
    };
  }

  if (event === 'supervisor_notice') {
    const entry: SupervisorNoticeEntry = {
      id: noticeSeq.next++,
      level:
        payload.level === 'attention'
          ? 'attention'
          : payload.level === 'done'
            ? 'done'
            : payload.level === 'error'
              ? 'error'
              : 'info',
      text: typeof payload.text === 'string' ? payload.text : '',
      channel: payload.channel === 'activity' ? 'activity' : 'event',
      createdAt: typeof payload.createdAt === 'string' ? payload.createdAt : new Date().toISOString(),
      ...(typeof payload.runId === 'string' ? { runId: payload.runId } : {}),
      ...(isRecord(payload.wake) && typeof payload.wake.key === 'string'
        ? { wake: { key: payload.wake.key, reason: String(payload.wake.reason ?? '') } }
        : {}),
      ...(isRecord(payload.dispatch) && typeof payload.dispatch.runId === 'string'
        ? {
            dispatch: {
              runId: payload.dispatch.runId,
              workspaceRoot: String(payload.dispatch.workspaceRoot ?? ''),
              ...(typeof payload.dispatch.taskId === 'string' ? { taskId: payload.dispatch.taskId } : {}),
              created: payload.dispatch.created === true,
            },
          }
        : {}),
    };
    const notices = [...state.notices, entry].slice(-MAX_NOTICES);
    return { ...state, notices };
  }

  if (event === 'integration_report') {
    const runId = typeof payload.runId === 'string' ? payload.runId : undefined;
    if (!runId) return state;
    const preview = isRecord(payload.preview) ? (payload.preview as unknown as RunViewIntegration) : undefined;
    return {
      ...state,
      integration: { runId, ...(preview ? { preview } : {}) },
    };
  }

  if (event === 'run_started') {
    return { ...state, error: null };
  }
  if (event === 'run_completed' || event === 'run_aborted') {
    return { ...state, runningTurn: null };
  }
  if (event === 'host_exit') {
    return { ...state, ready: false };
  }
  // 流式正文/工具事件由调用方直接消费，不进这份状态（否则每来一个 delta 就要整份拷贝）。
  return state;
}

export interface SupervisorHostClientOptions {
  startupTimeoutMs?: number;
  /** 注入启动描述（测试用）。 */
  launchSpec?: HostLaunchSpec;
}

/**
 * 一个 App 任务对应一个 Supervisor 宿主。
 *
 * 生命周期：`start()` → 若干 `sendRun()` → `stop()`。宿主退出不代表 Run 失败：
 * 账本和 lane 现场留在盘上，重开宿主后用 `attach` 续（`run_completed` 只是回合结束）。
 */
export class SupervisorHostClient {
  private readonly client: AgentHostClient<SupervisorCommand>;
  private readonly listeners = new Set<(envelope: SupervisorEnvelope) => void>();
  private readonly exitListeners = new Set<(exit: HostExit) => void>();
  private readonly stateListeners = new Set<(state: SupervisorHostState) => void>();
  private state = emptySupervisorState();
  private noticeSeq = { next: 1 };
  private controlSeq = 0;
  /** 回合 id → 是否已收到终态；用于「排队消息」的本地记账。 */
  private readonly openTurns = new Set<string>();

  constructor(options: SupervisorHostClientOptions = {}) {
    this.client = new AgentHostClient<SupervisorCommand>({ startupTimeoutMs: options.startupTimeoutMs ?? 20_000 });
    this.client.onEvent((envelope) => this.receive(envelope as SupervisorEnvelope));
    this.client.onExit((exit) => {
      this.patch({ ready: false, runningTurn: null, queuedTurns: 0 });
      for (const listener of this.exitListeners) {
        try {
          listener(exit);
        } catch {
          // 观察者不能影响进程生命周期
        }
      }
    });
  }

  get current(): SupervisorHostState {
    return this.state;
  }

  get isRunning(): boolean {
    return this.client.isRunning;
  }

  onState(listener: (state: SupervisorHostState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  onEnvelope(listener: (envelope: SupervisorEnvelope) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onExit(listener: (exit: HostExit) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  /** 启动宿主。cwd = 项目根：Supervisor 的默认工作区也是它。 */
  async start(options: { cwd: string; env?: NodeJS.ProcessEnv }): Promise<void> {
    const spec = resolveSupervisorHostLaunchSpec();
    await this.client.start(spec, { cwd: options.cwd, ...(options.env ? { env: options.env } : {}) });
  }

  /** 发一条回合消息。同一 taskId 的重复发送由调用方去重（本类只维护 runningTurn）。 */
  async sendRun(
    taskId: string,
    prompt: string,
    options: { attachments?: Array<{ name: string; dataUrl?: string; text?: string; truncated?: boolean }> } = {},
  ): Promise<void> {
    const busy = this.state.runningTurn !== null;
    this.openTurns.add(taskId);
    this.patch({
      runningTurn: busy ? this.state.runningTurn : taskId,
      queuedTurns: busy ? this.state.queuedTurns + 1 : this.state.queuedTurns,
      error: null,
    });
    await this.client.send({
      id: taskId,
      type: 'run',
      prompt,
      ...(options.attachments?.length ? { attachments: options.attachments } : {}),
    });
  }

  /** 只结束当前总控回合：已派出的 Worker / Run 不受影响。 */
  async cancelTurn(taskId: string): Promise<void> {
    await this.client.send({ id: taskId, type: 'cancel' });
  }

  async answerApproval(
    approvalId: string,
    action: 'selected' | 'submitted' | 'cancelled',
    value?: string,
  ): Promise<void> {
    await this.client.send({
      id: this.controlId('approval'),
      type: 'approval',
      approvalId,
      action,
      ...(value ? { value } : {}),
    });
  }

  async attach(runId: string): Promise<void> {
    await this.client.send({ id: this.controlId('attach'), type: 'attach', runId });
  }

  async snapshot(runId: string): Promise<void> {
    await this.client.send({ id: this.controlId('snapshot'), type: 'snapshot', runId });
  }

  async laneTurn(runId: string, lane: string, kind: 'ask' | 'tell', text: string): Promise<void> {
    await this.client.send({ id: this.controlId('lane'), type: 'lane_turn', runId, lane, kind, text });
  }

  async cancelRun(runId: string): Promise<void> {
    await this.client.send({ id: this.controlId('cancel-run'), type: 'cancel_run', runId });
  }

  /**
   * 归档并预览。**有副作用**：会关闭可交付 lane（导出 patch、归档会话、可能删现场）。
   * 界面上必须先展示「将关闭哪些 lane」，再调用这里。
   */
  async prepareIntegration(runId: string): Promise<void> {
    await this.client.send({ id: this.controlId('prepare'), type: 'prepare_integration', runId });
  }

  async integrateApply(runId: string, previewToken: string): Promise<void> {
    await this.client.send({
      id: this.controlId('apply'),
      type: 'integrate_apply',
      runId,
      previewToken,
      // 恒为 true：协议要求显式确认，界面点「合入」本身就是确认动作。
      confirm: true,
    });
  }

  stop(): Promise<void> {
    return this.client.stop();
  }

  /** 控制在途命令的 id 前缀：避免控制回执被当成会话回合（两者共用 `requestId`）。 */
  private controlId(kind: string): string {
    this.controlSeq += 1;
    return `control-${kind}-${this.controlSeq}`;
  }

  private receive(envelope: SupervisorEnvelope): void {
    const next = applySupervisorEnvelope(this.state, envelope, this.noticeSeq);
    if (envelope.type === 'event' && (envelope.event === 'run_completed' || envelope.event === 'run_aborted')) {
      if (envelope.requestId) this.openTurns.delete(envelope.requestId);
      next.runningTurn = null;
      next.queuedTurns = Math.max(0, next.queuedTurns - 1);
    }
    this.state = next;
    for (const listener of this.listeners) {
      try {
        listener(envelope);
      } catch {
        // 单个观察者抛错不能阻断其它视图
      }
    }
    for (const listener of this.stateListeners) {
      try {
        listener(this.state);
      } catch {
        // 同上
      }
    }
  }

  private patch(partial: Partial<SupervisorHostState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.stateListeners) {
      try {
        listener(this.state);
      } catch {
        // ignore
      }
    }
  }
}