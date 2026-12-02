/**
 * 渲染层的 Super Agent 状态：每个任务一份宿主投影 + 卡片展开/收起的本地偏好。
 *
 * 为什么状态不塞进 `TaskStream`：`TaskStream` 是按「一轮 run」建模的（items / running /
 * pendingApproval），而这里描述的是「一整个 Run 的编排现状」，生命周期比一轮长得多 ——
 * 总控这一轮结束、Worker 还在跑时它必须一动不动地留在屏幕上。
 *
 * 本模块**不碰 DOM**：只做投影归并与展示态归约，便于在 node 里断言
 * （tests/work-app/supervisor-state.test.ts）。
 */
import type { RunView, SupervisorPhase } from '@mocode/protocol/supervisor';

/** 与主进程 `SupervisorPanelState` 同形（IPC 只传 JSON）。 */
export interface SupervisorPanelState {
  taskId: string;
  ready: boolean;
  hostBootId: string | null;
  projectRoot: string | null;
  view: RunView | null;
  activities: Array<{ key: string; taskId?: string; message: string }>;
  notices: Array<{
    id: number;
    runId?: string;
    level: 'info' | 'attention' | 'done' | 'error';
    text: string;
    channel: 'event' | 'activity';
    createdAt: string;
    wake?: { key: string; reason: string };
  }>;
  runningTurn: boolean;
  queuedTurns: number;
  error: { message: string; code?: string } | null;
}

/** 渲染层额外持有的展示偏好（不进主进程，切任务/重开应用都无所谓）。 */
interface ViewPrefs {
  expanded: boolean;
  dismissed: boolean;
}

const panels = new Map<string, SupervisorPanelState>();
const prefs = new Map<string, ViewPrefs>();

/** 执行方式。`single` 缺省：老任务记录里没有这个字段。 */
export type ExecutionMode = 'single' | 'supervisor';

/**
 * 吸收入一份面板快照。
 *
 * 返回 true 表示「值得重画」。判定刻意宽松 —— 编排事件本来就低频（60ms 节流后的快照），
 * 少一次重画比漏一次更新安全；真正的去重交给 JSON 比对。
 */
export function applySupervisorPanel(next: SupervisorPanelState): boolean {
  const previous = panels.get(next.taskId);
  panels.set(next.taskId, next);
  if (!previous) return true;
  return JSON.stringify(previous) !== JSON.stringify(next);
}

export function supervisorPanel(taskId: string | undefined): SupervisorPanelState | null {
  return taskId ? panels.get(taskId) ?? null : null;
}

export function dropSupervisorPanel(taskId: string): void {
  panels.delete(taskId);
  prefs.delete(taskId);
}

function prefsFor(taskId: string): ViewPrefs {
  const existing = prefs.get(taskId);
  if (existing) return existing;
  const created: ViewPrefs = { expanded: false, dismissed: false };
  prefs.set(taskId, created);
  return created;
}

export function supervisorExpanded(taskId: string): boolean {
  return prefsFor(taskId).expanded;
}

export function supervisorDismissed(taskId: string): boolean {
  return prefsFor(taskId).dismissed;
}

export function toggleSupervisorExpanded(taskId: string): void {
  const current = prefsFor(taskId);
  current.expanded = !current.expanded;
}

export function dismissSupervisorCard(taskId: string): void {
  prefsFor(taskId).dismissed = true;
}

/**
 * 有「值得重新摆出来」的新生事件时把卡片叫回来。
 *
 * 用户手动收起的卡片不该被每次活动刷新重新弹出来（那等于关不掉），
 * 但「出现审批 / 变成可验收 / 失败」是必须打断的三种情况。
 */
export function reviveSupervisorCard(taskId: string, view: RunView | null): void {
  if (!view) return;
  const prefs = prefsFor(taskId);
  if (!prefs.dismissed) return;
  const urgent =
    view.phase === 'attention' ||
    view.phase === 'ready' ||
    view.phase === 'previewing' ||
    view.phase === 'failed';
  if (urgent) prefs.dismissed = false;
}

/** 这个任务是不是 Super Agent —— 任务记录上的 `executionMode` 是唯一事实源。 */
export function executionModeOf(task: { executionMode?: string } | undefined): ExecutionMode {
  return task?.executionMode === 'supervisor' ? 'supervisor' : 'single';
}

/** 卡片副行用的一行活动文案：优先取当前活跃任务的活动，其次是最近一条。 */
export function latestActivity(panel: SupervisorPanelState | null, view: RunView | null): string {
  if (!panel) return '';
  if (view) {
    const activeIds = new Set(view.tasks.filter((task) => task.status === 'running' || task.status === 'dispatching').map((task) => task.id));
    for (const entry of panel.activities) {
      if (entry.taskId && activeIds.has(entry.taskId)) return entry.message;
    }
  }
  return panel.activities[panel.activities.length - 1]?.message ?? '';
}

/**
 * 投影 → 审批卡载荷。字段刻意与宿主 `approval_requested` 同形，
 * 这样 `showApproval` 不用为两种来源写两套渲染（RunView 是唯一新增的来源）。
 */
export function approvalPayloadFor(view: RunView | null): Record<string, unknown> | null {
  const approval = view?.pendingApprovals[0];
  if (!approval) return null;
  return {
    approvalId: approval.id,
    title: approval.title,
    detail: approval.detail ?? '',
    options: approval.options,
    // 没有选项 = 自由文本（ask_human 的常见形态）；有选项时也允许「其他…」。
    type: approval.options.length ? 'choice' : 'input',
    allowCustom: true,
    ...(approval.kind === 'ask_human' ? { ask: true } : {}),
  };
}

/** 面板头部那句「现在在干什么」的 phase 文案键。 */
export function phaseKey(phase: SupervisorPhase): string {
  return `supervisor.phase.${phase}`;
}