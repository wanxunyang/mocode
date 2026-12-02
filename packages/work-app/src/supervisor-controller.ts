/**
 * work-app 侧的 Super Agent 控制器：一个 App 任务 = 一个 Supervisor 宿主进程。
 *
 * 为什么它和 `LocalAgent` 并列而不是塞进 `LocalAgent`：
 *   `LocalAgent` 的全部逻辑围绕「一个编码会话」——会话 id、回滚、压缩、当前轮次。
 *   Super Agent 的回合只是编排对话，`run_completed` 只代表**这一轮总控说完了**，
 *   Worker 还在跑。把两套语义塞进一个类，`run_completed` 就会把任务标成完成。
 *
 * 与渲染层的关系：所有可渲染的东西都走既有的 `work:agent-event`（正文、工具卡、状态行），
 * 只有编排投影走新通道 `work:supervisor-state`。这样会话区不需要为 Super Agent 写第二套渲染。
 */

import type { RecoveryEnvelope } from './recovery-log.js';
import {
  SupervisorHostClient,
  emptySupervisorState,
  type RunView,
  type SupervisorHostState,
  type SupervisorNoticeEntry,
} from '@mocode/runtime';

/** 「这个任务有一件活要等用户」的状态，主进程据此决定侧栏与系统通知。 */
export type SupervisorTaskStatus = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';

/** 推给渲染层的面板数据：任务级快照 + 活动 + 通知流水。 */
export interface SupervisorPanelState {
  taskId: string;
  ready: boolean;
  hostBootId: string | null;
  projectRoot: string | null;
  /** 当前绑定的 Run 投影；还没派过活时为 null。 */
  view: RunView | null;
  /** 每个任务的最后一条活动行（`tool: read_file` 这类）。 */
  activities: Array<{ key: string; taskId?: string; message: string }>;
  /** 最近的通知流水，新的在后。 */
  notices: SupervisorNoticeEntry[];
  runningTurn: boolean;
  queuedTurns: number;
  error: { message: string; code?: string } | null;
}

export interface SupervisorAgentDeps {
  taskId: string;
  /** 既有 agent 事件通道：正文/工具/状态行都从这里出去，会话区不用另写渲染。 */
  emit: (envelope: RecoveryEnvelope) => void;
  /** 编排投影通道。 */
  pushPanel: (state: SupervisorPanelState) => void;
  /** 子进程环境（与 LocalAgent 同一份：模型配置、浏览器 CDP）。 */
  env: () => NodeJS.ProcessEnv;
  /** 任务记录补丁：状态、绑定的 runId。 */
  patchTask: (patch: { status?: SupervisorTaskStatus; runId?: string }) => void;
  /** 需要用户处理时叫一声（窗口失焦才真的弹通知）。 */
  notifyAttention: (detail: string) => void;
  /** 宿主启动失败。 */
  fail: (message: string) => void;
}

/** 与 `LocalAgent` 共用的最小面：主进程只通过这些成员管理实例。 */
export interface AgentHandle {
  readonly isStopped: boolean;
  readonly isBusy: boolean;
  readonly isRunning: boolean;
  readonly projectId: string | null;
  start(project: { id: string; root: string }): Promise<boolean>;
  send(value: Record<string, unknown>): Promise<boolean>;
  stop(): Promise<void>;
  restart(): void;
  deferRestart(): void;
}

const HOST_STARTUP_TIMEOUT_MS = 30_000;

/**
 * 启动失败的原文 → 用户能照着做的提示。
 *
 * 与 `LocalAgent` 的版本同样的判据（超时 / 提前退出 / 其它），但文案独立：Super Agent
 * 还会在「找不到 supervisor 入口」（旧版 mocode-ai 没有这个 bin）时命中最后一条。
 */
function describeStartFailure(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause);
  if (/did not become ready within/i.test(raw)) {
    return `Super Agent 宿主启动超时（${Math.round(HOST_STARTUP_TIMEOUT_MS / 1000)}s）。请检查 mocode 安装是否完整。`;
  }
  if (/exited before readiness/i.test(raw)) return 'Super Agent 宿主启动后立即退出，请检查 ~/.mocode/config 与模型配置。';
  if (/Cannot locate mocode-supervisor-host/i.test(raw)) {
    return '当前安装的 mocode-ai 没有 Super Agent 宿主入口，请升级 mocode 后重试。';
  }
  return `Super Agent 宿主启动失败：${raw}`;
}

/**
 * 一个任务的 Super Agent 实例。
 *
 * 关键取舍：**不自动跑回合**。宿主的 `onWake` 只会推一条通知（见 supervisor-stdio），
 * 模型回合必须由用户在界面上点一下才跑 —— 否则会在用户没看的时候花 token、甚至自己继续派活。
 */
export class SupervisorAgent implements AgentHandle {
  private readonly client: SupervisorHostClient;
  private state: SupervisorHostState = emptySupervisorState();
  private currentProject: { id: string; root: string } | null = null;
  private starting: Promise<boolean> | null = null;
  private stopped = false;
  /** 本实例绑定的 Run：首次派活由宿主回报，之后每条派活命令都带着它。 */
  private runId: string | null = null;
  private readonly unsubscribe: Array<() => void> = [];

  constructor(private readonly deps: SupervisorAgentDeps) {
    this.client = new SupervisorHostClient({ startupTimeoutMs: HOST_STARTUP_TIMEOUT_MS });
    this.unsubscribe.push(this.client.onEnvelope((envelope) => this.forward(envelope)));
    this.unsubscribe.push(
      this.client.onState((state) => {
        this.state = state;
        this.sync();
      }),
    );
    this.unsubscribe.push(
      this.client.onExit(({ code, expected }) => {
        this.deps.emit({
          type: 'event',
          event: 'host_exit',
          requestId: this.deps.taskId,
          payload: { code, expected, supervisor: true },
        });
        // 宿主断开不等于 Run 失败：账本和 lane 现场都还在盘上，重开时 attach 续。
        this.pushPanel();
        if (!expected) {
          this.deps.patchTask({ status: 'running' });
          this.deps.fail(`Super Agent 宿主退出（code ${code ?? 'null'}）；工作仍在磁盘上，可重新打开继续。`);
        }
      }),
    );
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  /** 有回合在跑或托管着 Run：空闲回收不能动它。 */
  get isBusy(): boolean {
    return this.state.runningTurn !== null || this.state.views !== undefined && this.liveView() !== null;
  }

  get isRunning(): boolean {
    return this.client.isRunning;
  }

  get projectId(): string | null {
    return this.currentProject?.id ?? null;
  }

  /** 当前绑定的 runId（渲染层不需要，主进程在恢复时用它判断能否 attach）。 */
  get boundRunId(): string | null {
    return this.runId;
  }

  async start(project: { id: string; root: string }): Promise<boolean> {
    if (this.stopped) return false;
    this.currentProject = project;
    if (this.starting) return this.starting;
    const starting = (async (): Promise<boolean> => {
      try {
        await this.client.start({ cwd: project.root, env: this.deps.env() });
      } catch (cause) {
        this.deps.fail(describeStartFailure(cause));
        return false;
      }
      if (this.stopped) {
        await this.client.stop().catch(() => undefined);
        return false;
      }
      this.deps.emit({ type: 'event', event: 'runtime_ready', payload: { supervisor: true } });
      this.pushPanel();
      return true;
    })();
    this.starting = starting;
    try {
      return await starting;
    } finally {
      if (this.starting === starting) this.starting = null;
    }
  }

  /**
   * 分发一条 App 指令。会话消息走 `run`，控制面命令各自一条。
   *
   * `user_message` / `drop_next_turn` 这类**没有 send 落点**的指令：App 的 Super Agent
   * 没有 steer（消息一律排到下一轮），所以这里只确认收到，交给渲染层自己维护排队行。
   */
  async send(value: Record<string, unknown>): Promise<boolean> {
    if (this.stopped) return false;
    const id = typeof value.id === 'string' ? value.id : this.deps.taskId;
    const type = typeof value.type === 'string' ? value.type : '';
    if (type === 'user_message' || type === 'drop_next_turn') return true;
    if (type === 'run') {
      const prompt = typeof value.prompt === 'string' ? value.prompt : '';
      if (!prompt.trim()) return false;
      const attachments = Array.isArray(value.attachments)
        ? (value.attachments as Array<{ name: string; dataUrl?: string; text?: string; truncated?: boolean }>)
        : undefined;
      // 首次发送时宿主还没起：这里等它，避免「第一句话被丢掉」。
      if (!this.client.isRunning) {
        const project = this.currentProject;
        if (!project) return false;
        const ok = await this.start(project);
        if (!ok) return false;
      }
      await this.client.sendRun(id, prompt, attachments ? { attachments } : {});
      return true;
    }
    if (type === 'cancel') {
      await this.client.cancelTurn(id);
      return true;
    }
    if (type === 'approval') {
      const approvalId = typeof value.approvalId === 'string' ? value.approvalId : '';
      const action = value.action === 'selected' || value.action === 'submitted' ? value.action : 'cancelled';
      if (!approvalId) return false;
      await this.client.answerApproval(approvalId, action, typeof value.value === 'string' ? value.value : undefined);
      return true;
    }
    if (!this.client.isRunning) {
      const project = this.currentProject;
      if (!project) return false;
      if (!(await this.start(project))) return false;
    }
    const runId = typeof value.runId === 'string' && value.runId ? value.runId : this.runId;
    switch (type) {
      case 'supervisor_attach':
        if (!runId) return false;
        await this.client.attach(runId);
        return true;
      case 'supervisor_snapshot':
        if (!runId) return false;
        await this.client.snapshot(runId);
        return true;
      case 'supervisor_lane_turn': {
        const lane = typeof value.lane === 'string' ? value.lane : '';
        const text = typeof value.text === 'string' ? value.text : '';
        const kind = value.kind === 'ask' ? 'ask' : 'tell';
        if (!runId || !lane || !text.trim()) return false;
        await this.client.laneTurn(runId, lane, kind, text);
        return true;
      }
      case 'supervisor_cancel_run':
        if (!runId) return false;
        await this.client.cancelRun(runId);
        return true;
      case 'supervisor_prepare_integration':
        if (!runId) return false;
        await this.client.prepareIntegration(runId);
        return true;
      case 'supervisor_integrate_apply': {
        const token = typeof value.previewToken === 'string' ? value.previewToken : '';
        if (!runId || !token) return false;
        await this.client.integrateApply(runId, token);
        return true;
      }
      default:
        return false;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.currentProject = null;
    for (const off of this.unsubscribe) off();
    this.unsubscribe.length = 0;
    await this.client.stop().catch(() => undefined);
  }

  /**
   * 模型/配置换代。Super Agent 的宿主在启动时就固化了配置快照，
   * 但**正在跑的编排不能被打断** —— 与单 Agent 同一条纪律：忙时推迟到下一次 run。
   */
  restart(): void {
    if (this.stopped) return;
    void this.client.stop().catch(() => undefined);
  }

  deferRestart(): void {
    // 首版不排队重启：Super Agent 的配置切换本来就少，且重启会切断宿主与在跑 Run 的通道。
    // 保留方法只为满足 AgentHandle，行为是显式空操作而不是悄悄重启。
  }

  /** 当前 Run 的投影（有多个时取最新的那个，与界面显示一致）。 */
  private liveView(): RunView | null {
    const views = Object.values(this.state.views);
    if (views.length === 0) return null;
    return views.sort((a, b) => b.sequence - a.sequence)[0] ?? null;
  }

  private forward(envelope: { type: string; event?: string; requestId?: string; payload?: Record<string, unknown>; error?: string }): void {
    const event = envelope.event ?? '';
    if (envelope.type === 'error') {
      // 控制面失败（INTEGRATION_STALE 之类）既要界面能看到，也要把错误码留给面板判断能否重试。
      this.deps.emit({
        type: 'error',
        requestId: this.deps.taskId,
        error: envelope.error ?? 'Super Agent 操作失败',
      });
      this.pushPanel();
      return;
    }
    if (event === 'run_started') {
      this.deps.patchTask({ status: 'running' });
      this.deps.emit({ ...envelope, requestId: this.deps.taskId });
      return;
    }
    if (event === 'run_completed' || event === 'run_aborted') {
      // 只表示本轮总控说完了。任务状态由投影决定（Worker 可能还在跑）。
      this.deps.emit({ ...envelope, requestId: this.deps.taskId });
      this.sync();
      return;
    }
    if (event === 'orchestration_snapshot' || event === 'supervisor_notice' || event === 'integration_report') {
      this.absorbRunId(envelope.payload);
      this.sync();
      return;
    }
    if (event === 'orchestration_activity') return; // 由 state 回调统一推
    if (event === 'control_result' || event === 'host_exit') return;
    // 正文 / 工具 / 状态行：直接转给会话区。
    this.deps.emit({ ...envelope, requestId: this.deps.taskId });
  }

  /** 派活回执里带 runId：首次绑上，之后每条控制命令都落到这个 Run。 */
  private absorbRunId(payload: Record<string, unknown> | undefined): void {
    const direct = typeof payload?.runId === 'string' ? payload.runId : undefined;
    const dispatch = payload?.dispatch as { runId?: unknown } | undefined;
    const nested = dispatch && typeof dispatch.runId === 'string' ? dispatch.runId : undefined;
    const view = payload?.view as { runId?: unknown } | undefined;
    const fromView = view && typeof view.runId === 'string' ? view.runId : undefined;
    const next = direct ?? nested ?? fromView;
    if (!next || next === this.runId) return;
    this.runId = next;
    this.deps.patchTask({ runId: next });
  }

  /**
   * 投影 → 任务状态 + 面板。
   *
   * 这套映射是「run_completed 不把任务标成完成」的落点：能不能算完成只看 phase。
   */
  private sync(): void {
    const view = this.liveView();
    const phase = view?.phase;
    if (phase === 'attention') {
      const detail = view?.pendingApprovals[0]?.title ?? '';
      this.deps.notifyAttention(detail);
      this.deps.patchTask({ status: 'waiting' });
    } else if (phase === 'ready' || phase === 'previewing') {
      // 待验收 = 需要人拍板：侧栏给琥珀色，而不是打勾。
      this.deps.patchTask({ status: 'waiting' });
    } else if (phase === 'integrated') {
      this.deps.patchTask({ status: 'completed' });
    } else if (phase === 'failed') {
      this.deps.patchTask({ status: 'failed' });
    } else if (phase === 'executing' || phase === 'coordinating' || this.state.runningTurn) {
      this.deps.patchTask({ status: 'running' });
    }
    this.pushPanel();
  }

  private pushPanel(): void {
    const view = this.liveView();
    this.deps.pushPanel({
      taskId: this.deps.taskId,
      ready: this.state.ready,
      hostBootId: this.state.hostBootId,
      projectRoot: this.state.projectRoot,
      view,
      activities: Object.entries(this.state.activities).map(([key, entry]) => ({
        key,
        ...(entry.taskId ? { taskId: entry.taskId } : {}),
        message: entry.message,
      })),
      notices: this.state.notices.slice(-40),
      runningTurn: this.state.runningTurn !== null,
      queuedTurns: this.state.queuedTurns,
      error: this.state.error ? { message: this.state.error.message, ...(this.state.error.code ? { code: this.state.error.code } : {}) } : null,
    });
  }
}