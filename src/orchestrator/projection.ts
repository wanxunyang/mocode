/**
 * 单 Run 的 App 投影：把账本（`OrchestrationRun`）压成一份界面只读数据（`RunView`）。
 *
 * 为什么不在渲染层直接读账本：
 *   - `BoardSnapshot` 是「整机工作区 × 所有 lane」的运维视角，字段为 TUI 截断过，
 *     单个任务的 App 页面需要的交付、审批、合入记录都不在里面；
 *   - 渲染层没有 `fs`，也不能 import 根 `src`，状态必须由 Host 投影好再经协议下发。
 *
 * 这里是**纯函数**：除了 `structuredClone` 之外不做 IO，因此界面状态可以单测。
 * 展示阶段（`phase`）由本文件按固定优先级合成，任何界面都不能自己另算一套。
 */

import type {
  RunView,
  RunViewIntegration,
  RunViewLane,
  RunViewTask,
  SupervisorPhase,
} from '@mocode/protocol/supervisor';
import type { OrchestrationRun } from './types.js';

const TERMINAL_RUNS = new Set(['completed', 'failed', 'cancelled']);

/**
 * 任务展示顺序：需要处理的在前，已完成的沉底。排序放在投影里做，
 * 渲染层（App/TUI）不各自重排——否则同一个 Run 在两处顺序不同。
 */
const TASK_ORDER: Record<string, number> = {
  running: 0,
  dispatching: 0,
  ready: 1,
  pending: 2,
  interrupted: 3,
  failed: 3,
  completed: 4,
  cancelled: 5,
};

function compareTasks(a: RunViewTask, b: RunViewTask): number {
  const rank = (TASK_ORDER[a.status] ?? 3) - (TASK_ORDER[b.status] ?? 3);
  return rank !== 0 ? rank : a.id.localeCompare(b.id);
}

export interface ProjectRunOptions {
  /** 控制器归属；Host 拿到租约时为 owned，账本被别人持有时为 external。 */
  controller?: RunView['controller'];
  /** 最近一次合入记录（来自 `artifacts/integration.jsonl` 或本次预览）。 */
  integration?: RunViewIntegration;
}

function taskView(task: OrchestrationRun['tasks'][string]): RunViewTask {
  const output = task.output;
  return {
    id: task.id,
    lane: task.lane,
    title: task.title,
    status: task.status,
    objective: task.contract.objective,
    dependsOn: [...task.dependsOn],
    ...(task.lastEvent ? { lastEvent: task.lastEvent } : {}),
    ...(task.waiting ? { waiting: { ...task.waiting } } : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(output
      ? {
          handoff: {
            summary: output.summary,
            changedFiles: [...output.changedFiles],
            validation: (output.validation ?? []).map((item) => ({
              command: item.command,
              status: item.status,
              ...(item.detail ? { detail: item.detail } : {}),
            })),
            risks: [...(output.risks ?? [])],
          },
        }
      : {}),
    ...(task.startedAt ? { startedAt: task.startedAt } : {}),
    ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
  };
}

function laneView(lane: OrchestrationRun['lanes'][string]): RunViewLane {
  return {
    id: lane.id,
    mode: lane.mode ?? 'worktree',
    state: lane.closed ? 'closed' : 'open',
    ...(lane.worktreePath ? { executionRoot: lane.worktreePath } : {}),
    ...(lane.sessionId ? { sessionId: lane.sessionId } : {}),
    ...(lane.closed?.reason ? { closedReason: lane.closed.reason } : {}),
    ...(lane.closed?.error ? { error: lane.closed.error } : {}),
    ...(lane.closed?.patchPath ? { patchPath: lane.closed.patchPath } : {}),
  };
}

/**
 * 展示阶段。优先级不是审美选择，而是「用户此刻能不能继续等」：
 * 有人在等回答 > 有任务在跑 > 卡住等人决定 > 可以验收 > 已合入 > 失败。
 */
export function runPhase(
  run: OrchestrationRun,
  pendingApprovals: number,
  integration: RunViewIntegration | undefined,
): SupervisorPhase {
  if (pendingApprovals > 0) return 'attention';
  if (run.status === 'running') return 'executing';
  if (run.status === 'awaiting_user') return 'waiting_user';
  if (run.status === 'failed' || run.status === 'cancelled') return 'failed';
  if (integration?.state === 'applied') return 'integrated';
  if (integration?.state === 'preview') return 'previewing';
  if (run.status === 'idle') {
    // idle 只说明队列跑空：收工建议继续/未知时，人还要做决定，不能显示成可验收。
    return run.lastReview?.verdict === 'done' ? 'ready' : 'waiting_user';
  }
  // completed：所有任务完成且 lane 全关，仍可能尚未合入。
  return 'ready';
}

/** 把一份账本压成 RunView。任务顺序稳定，不依赖 JSON 键序。 */
export function projectRun(run: OrchestrationRun, options: ProjectRunOptions = {}): RunView {
  const tasks = Object.values(run.tasks).map(taskView).sort(compareTasks);
  const lanes = Object.values(run.lanes ?? {}).map(laneView);
  const pendingApprovals = Object.values(run.tasks).flatMap((task) =>
    Object.values(task.approvals ?? {})
      .filter((approval) => !approval.resolved)
      .map((approval) => ({
        id: approval.id,
        taskId: approval.taskId,
        kind: approval.kind,
        title: approval.title,
        ...(approval.detail ? { detail: approval.detail } : {}),
        options: [...approval.options],
        requestedAt: approval.requestedAt,
      })),
  );
  const integration = options.integration ? structuredClone(options.integration) : undefined;
  const phase = runPhase(run, pendingApprovals.length, integration);
  const active = tasks.filter((task) => task.status === 'running' || task.status === 'dispatching').length;
  return {
    runId: run.id,
    workspaceRoot: run.workspaceRoot,
    objective: run.objective,
    status: run.status,
    sequence: run.sequence,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.awaitingReason ? { awaitingReason: run.awaitingReason } : {}),
    phase,
    counts: {
      total: tasks.length,
      completed: tasks.filter((task) => task.status === 'completed').length,
      failed: tasks.filter((task) => task.status === 'failed' || task.status === 'interrupted').length,
      active,
      pending: tasks.filter((task) => task.status === 'pending' || task.status === 'ready').length,
      waiting: pendingApprovals.length,
    },
    tasks,
    lanes,
    pendingApprovals,
    ...(run.lastReview
      ? {
          review: {
            verdict: run.lastReview.verdict,
            rationale: run.lastReview.rationale,
            remaining: [...run.lastReview.remaining],
            createdAt: run.lastReview.createdAt,
            ...(run.lastReview.error ? { error: run.lastReview.error } : {}),
          },
        }
      : {}),
    controller: options.controller ?? 'owned',
    ...(integration ? { integration } : {}),
  };
}

/** 侧栏/桌宠用的轻量摘要：只从 RunView 派生，避免各处各写一套计数。 */
export function summarizeRunView(view: RunView): {
  phase: SupervisorPhase;
  active: number;
  completed: number;
  total: number;
  waiting: number;
} {
  return {
    phase: view.phase,
    active: view.counts.active,
    completed: view.counts.completed,
    total: view.counts.total,
    waiting: view.counts.waiting,
  };
}

/** 终端（status / watch）也用同一套判断：Run 是否还能接活。 */
export function isLiveStatus(status: string): boolean {
  return !TERMINAL_RUNS.has(status);
}
