/**
 * Supervisor（Super Agent）Host 协议的**类型契约**：work-app ⇄ mocode-supervisor-host。
 *
 * 与普通 Host 协议的关系：独立版本、独立命令空间、只做加法。普通 `mocode-agent-host`
 * 不认识这里的命令（fail-closed 拒绝），本协议也不复用单 Agent 的 `run` 语义。
 *
 * 本文件只放**类型与版本号**，不放解析实现：
 *   - 解析留在根包 `src/host/supervisor-protocol.ts`。根包发布到 npm 时本 workspace 包
 *     不在 dependencies 里，根包对本包做值导入会留下裸 import（安装后启动即崩，
 *     与 `HOST_PROTOCOL_VERSION` 同一个坑）。
 *   - 渲染层不能 import 裸包名，所以界面要的 DTO 也定义在这里，由主进程经 IPC 转交。
 */

/**
 * 监督协议版本。只在 `runtime_ready` 中回报，客户端据此提示不匹配。
 *
 * 事实源在本文件；根包 `src/host/supervisor-protocol.ts` 另有一份同值常量（不能值导入），
 * 两处相等由 `tests/host/supervisor-protocol.test.ts` 扫描源码断言。
 */
export const SUPERVISOR_PROTOCOL_VERSION = 1;

/**
 * 界面展示阶段。**不是** `OrchestrationRun.status` 的旁支：它由投影按固定优先级合成，
 * 同一份 RunView 在 TUI 与 App 中都得出同一个值。
 */
export type SupervisorPhase =
  | 'coordinating' // 只有 Supervisor 回合在跑，还没有 Run
  | 'executing' // 至少一个任务在 dispatching/running
  | 'attention' // 有人等着回答（审批 / ask_human）
  | 'waiting_user' // Run 卡在 awaiting_user（预算、重试耗尽、收工建议继续）
  | 'ready' // 工作落定且收工建议 done：可以验收
  | 'previewing' // 已归档并生成 dry-run 计划，等待确认
  | 'integrated' // 真实合入成功
  | 'failed' // Run 失败或被取消
  | 'stopped'; // 没有活着的 Run，也没有在跑的回合

/** 单个任务的展示态。与账本任务状态一一对应，额外带出「为什么等」。 */
export interface RunViewTask {
  id: string;
  lane: string;
  title: string;
  status: string;
  objective: string;
  dependsOn: string[];
  /** 最近一条进度（`tool: read_file` / `deferred (lane_busy)` 这类原文）。 */
  lastEvent?: string;
  /** 控制面追加的确定性阻塞原因；旧账本没有该字段时为空。 */
  waiting?: { reason: string; blockedBy?: string };
  error?: string;
  /** 交付摘要：App 只读展示，不参与调度。 */
  handoff?: {
    summary: string;
    changedFiles: string[];
    validation: Array<{ command: string; status: string; detail?: string }>;
    risks: string[];
  };
  startedAt?: string;
  finishedAt?: string;
}

export interface RunViewLane {
  id: string;
  mode: string;
  state: 'open' | 'closed';
  executionRoot?: string;
  sessionId?: string;
  closedReason?: string;
  error?: string;
  /** git lane 的累计 patch；非 git 档位是同目录下的 lane.diff。 */
  patchPath?: string;
}

export interface RunViewApproval {
  id: string;
  taskId: string;
  kind: 'permission' | 'ask_human';
  title: string;
  detail?: string;
  options: string[];
  requestedAt: string;
}

export interface RunViewReview {
  verdict: 'done' | 'continue' | 'unknown';
  rationale: string;
  remaining: string[];
  createdAt: string;
  error?: string;
}

/** 合入记录：来自 `artifacts/integration.jsonl` 与本次预览，不伪造 Run 的新终态。 */
export interface RunViewIntegration {
  /** `preview` = 只做了 dry-run；`applied` / `partial` / `failed` = 真实写盘结果。 */
  state: 'preview' | 'applied' | 'partial' | 'failed';
  /** 预览凭证；apply 时必须原样带回。 */
  previewToken?: string;
  createdAt: string;
  /** 逐 Lane 的计划与结果，App 必须逐项展示，不能只取顶层成功。 */
  lanes: Array<{
    laneId: string;
    status: string;
    files: string[];
    error?: string;
  }>;
  warnings: string[];
  /** 真实写盘的文件（去重、排序）；preview 阶段为空。 */
  writtenFiles: string[];
}

/** 单 Run 的只读投影。App 的会话卡、总控卡、Inspector 与验收视图都只读这一份。 */
export interface RunView {
  runId: string;
  workspaceRoot: string;
  objective: string;
  /** `OrchestrationRun.status` 原值；展示态见 `phase`。 */
  status: string;
  /** 账本事件序号：客户端用它丢弃旧快照。 */
  sequence: number;
  createdAt: string;
  updatedAt: string;
  awaitingReason?: string;
  phase: SupervisorPhase;
  counts: {
    total: number;
    completed: number;
    failed: number;
    active: number;
    pending: number;
    /** 有未解决审批的任务数。 */
    waiting: number;
  };
  /** 已按「需要处理 → 进行中 → 等待 → 完成」排好序；渲染层不再重排。 */
  tasks: RunViewTask[];
  lanes: RunViewLane[];
  pendingApprovals: RunViewApproval[];
  review?: RunViewReview;
  /** 控制器归属：决定 App 上哪些操作可用。 */
  controller: 'owned' | 'external' | 'disconnected';
  integration?: RunViewIntegration;
}

// ── 命令 ─────────────────────────────────────────────────────────────────────

/** 运行中追加的会话消息一律排到下一轮：Supervisor 回合串行，不冒充即时纠偏。 */
export type SupervisorDelivery = 'next-turn';

export type SupervisorCommand =
  /** 开启或恢复 Supervisor 会话。`id` 使用 App taskId，回执与此轮终态共用。 */
  | {
      id: string;
      type: 'run';
      prompt: string;
      sessionId?: string;
      attachments?: Array<{ name: string; dataUrl?: string; text?: string; truncated?: boolean }>;
      delivery?: SupervisorDelivery;
    }
  /** 只结束当前 Supervisor 模型回合；不回滚已经执行的派活/关闭/取消。 */
  | { id: string; type: 'cancel' }
  /** 直接回答人工介入，不经过模型。 */
  | {
      id: string;
      type: 'approval';
      approvalId: string;
      action: 'selected' | 'submitted' | 'cancelled';
      value?: string;
    }
  /**
   * 恢复控制权并返回最新投影。
   *
   * 语义边界：只拿租约与快照。idle 可以重新驱动；`awaiting_user` 必须等人决定；
   * 崩溃时仍在跑的 task 由调度器记为 interrupted，不由 attach 静默续跑。
   */
  | { id: string; type: 'attach'; runId: string; sessionId?: string }
  | { id: string; type: 'snapshot'; runId: string }
  /** 向已存在的 lane 会话提问（只读）或纠偏（可写）；run 忙时排队。 */
  | {
      id: string;
      type: 'lane_turn';
      runId: string;
      lane: string;
      kind: 'ask' | 'tell';
      text: string;
    }
  /** 请求取消整个 Run；与 `cancel`（只停模型回合）不同。 */
  | { id: string; type: 'cancel_run'; runId: string }
  /**
   * 归档并预览：关闭可交付 lane（导出 patch、归档会话、可能删除现场），再跑 dry-run。
   * 这一步有副作用，不是只读预览；取消合入不会重开 lane。
   */
  | { id: string; type: 'prepare_integration'; runId: string }
  /** 整批合入。必须带回 `previewToken`，写入前重新生成计划比对。 */
  | {
      id: string;
      type: 'integrate_apply';
      runId: string;
      previewToken: string;
      confirm: true;
    };

export type SupervisorCommandType = SupervisorCommand['type'];

export interface SupervisorEnvelope {
  type: 'event' | 'error';
  requestId?: string;
  event?: string;
  payload?: Record<string, unknown>;
  error?: string;
  /** host 侧错误码：`INTEGRATION_STALE` 这类需要界面区别处理的失败必须有码。 */
  code?: string;
}

/** `runtime_ready` 的载荷形状（客户端能力握手用）。 */
export interface SupervisorRuntimeReadyPayload {
  protocolVersion?: number;
  projectRoot?: string;
  pid?: number;
  /** 本 host 代次；客户端用它区分「重连」与「同一进程的新事件」。 */
  hostBootId?: string;
  /** 首版固定 false：App 不为每条 lane 弹独立终端。 */
  watchTerminals?: boolean;
}