/**
 * Super Agent 的**纯字符串渲染**：固定总控卡 + 协作列表 + 验收条。
 *
 * 为什么单独成模块（与 plan-panel.ts 同一理由）：这里是「用户一眼看到什么」的全部决策，
 * 埋在 renderer.ts 里就只能靠肉眼验收。抽出来后可以在 node 里用真实 RunView 断言结构，
 * 也能用浏览器加载真实 CSS 截图核对（tests/work-app/supervisor-view.test.ts）。
 *
 * 三条产品约束（用户定的：好用第一、创意第二）：
 *   1. 头部永远回答「现在在干什么」，不是堆统计数字。数字只在副行出现，且只写确定值 ——
 *      没有依据的百分比与 ETA 一律不显示；
 *   2. 右侧只给**当前最该点的那一个**动作（去回答 / 验收 / 重试 / 详情）。其余进 Inspector，
 *      卡片上不放并列四五个按钮；
 *   3. 动效只挂在真实状态上：running 低频呼吸、依赖完成的接力段变实，`pending` 与
 *      `awaiting_user` 不装成「正在工作」。
 */
import { icon } from './icons.js';
import type { RunView, RunViewTask, SupervisorPhase } from '@mocode/protocol/supervisor';

export interface SupervisorViewLabels {
  phase: Record<SupervisorPhase, string>;
  /** 「2 进行中 · 1 等待 · 共 3 项」 */
  counts: string;
  /** 「等 {title}」 */
  waitingOn: string;
  /** 任务还没有任何活动行时的占位。 */
  idleLine: string;
  /** 「{n} 项待你处理」 */
  attention: string;
  /** 「{n} 项任务在跑，总控正在思考」 */
  turnRunning: string;
  /** 首屏动作按钮 */
  actionAnswer: string;
  actionReview: string;
  actionPreview: string;
  actionApply: string;
  actionDetail: string;
  actionRetry: string;
  /** 任务级操作：只读追问 / 可写纠偏 */
  actionAsk: string;
  actionTell: string;
  /** 「{n} 项待合入」 */
  pendingMerge: string;
  /** 「已合入 {n} 个文件」 */
  merged: string;
  /** 合入冲突时的一行 */
  conflict: string;
  expand: string;
  collapse: string;
  dismiss: string;
  /** 空投影（还没派活）。 */
  empty: string;
  /** 每项任务的「最近动态」缺省前缀。 */
  activity: string;
}

const MAX_TITLE = 40;
const MAX_LINE = 64;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[char]!);
}

function clip(value: string, max: number): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** 卡片头部的动作：一个按钮 + 一个「详情」入口。 */
export interface SupervisorAction {
  kind: 'answer' | 'review' | 'preview' | 'apply' | 'retry';
  label: string;
  /** 该动作点下去要落到的任务（审批/详情用；卡片级动作为空）。 */
  taskId?: string;
}

/**
 * 从投影推导「现在最该做的那一件事」。
 *
 * 顺序即优先级：先解阻塞（审批 → 失败），再看能不能收工（ready → 验收），
 * 最后才是浏览。`waiting_user` 不给一键动作 —— 那是预算/重试耗尽，需要人看原因再决定，
 * 给个「继续」按钮等于替人拍板（与 attach 的语义边界一致）。
 */
export function primaryAction(view: RunView, labels: SupervisorViewLabels): SupervisorAction {
  const approval = view.pendingApprovals[0];
  if (approval) return { kind: 'answer', label: labels.actionAnswer, taskId: approval.taskId };
  if (view.phase === 'failed') return { kind: 'retry', label: labels.actionRetry };
  if (view.phase === 'integrated') return { kind: 'review', label: labels.actionReview };
  if (view.phase === 'previewing') return { kind: 'apply', label: labels.actionApply };
  if (view.phase === 'ready') return { kind: 'preview', label: labels.actionPreview };
  return { kind: 'review', label: labels.actionReview };
}

/** 任务行左侧的状态点：running / waiting / done / failed / pending。 */
function taskTone(task: RunViewTask): 'running' | 'waiting' | 'done' | 'failed' | 'pending' {
  if (task.waiting || task.status === 'awaiting_user') return 'waiting';
  if (task.status === 'running' || task.status === 'dispatching') return 'running';
  if (task.status === 'completed') return 'done';
  if (task.status === 'failed' || task.status === 'interrupted') return 'failed';
  return 'pending';
}

/** 任务行的一句话：有阻塞原因就说原因，否则说最近动态。 */
function taskLine(task: RunViewTask, labels: SupervisorViewLabels): string {
  if (task.waiting) {
    const blocked = task.waiting.blockedBy ? ` · ${task.waiting.blockedBy}` : '';
    return clip(`${labels.waitingOn.replace('{title}', task.waiting.reason ?? '')}${blocked}`, MAX_LINE);
  }
  if (task.error) return clip(task.error, MAX_LINE);
  if (task.lastEvent) return clip(task.lastEvent, MAX_LINE);
  return labels.idleLine;
}

/**
 * 状态行上方的任务清单。`maxRows` 由调用方给：卡片只露最该看的几条，其余进 Inspector。
 *
 * 依赖用一条**虚线轨道段**表达（最后一条不画）：这是「接力」的全部视觉成本 ——
 * 不画 DAG、不做箭头动画，用户看到的是「这一项在等上一项」。
 */
function taskRows(view: RunView, labels: SupervisorViewLabels, maxRows: number): string {
  const rows = view.tasks.slice(0, maxRows);
  return rows
    .map((task, index) => {
      const tone = taskTone(task);
      const dependsOn = task.dependsOn.length > 0 && index > 0;
      const handoff = task.handoff ? `<span class="sv-handoff">${icon('check')}</span>` : '';
      const title = escapeHtml(clip(task.title, MAX_TITLE));
      return (
        `<li class="sv-task" data-tone="${tone}" data-task="${escapeHtml(task.id)}" data-lane="${escapeHtml(task.lane)}">` +
        `<span class="sv-rail${dependsOn ? ' is-chained' : ''}"></span>` +
        `<span class="sv-dot"></span>` +
        `<span class="sv-task-body">` +
        `<span class="sv-task-title" title="${escapeHtml(task.objective || task.title)}">${title}${handoff}</span>` +
        `<span class="sv-task-line">${escapeHtml(taskLine(task, labels))}</span>` +
        `</span>` +
        `<button class="sv-task-open" type="button" data-task-open="${escapeHtml(task.id)}" title="${escapeHtml(labels.actionDetail)}" aria-label="${escapeHtml(labels.actionDetail)}">${icon('chevron-right')}</button>` +
        `</li>`
      );
    })
    .join('');
}

export interface SupervisorCardModel {
  view: RunView;
  labels: SupervisorViewLabels;
  /** 总控回合是否在跑：决定头部副行写「正在思考」还是任务动态。 */
  turnRunning: boolean;
  expanded: boolean;
  dismissed: boolean;
  /** 卡片最多露几条任务。 */
  maxRows?: number;
}

/**
 * 固定总控卡。`hidden` 由调用方控制（dismissed / 不在看这个任务）。
 *
 * 头部结构：状态点 → 一句话现状 → 计数 → 主动作 → 展开 → 关闭。
 * 计数放在 `sv-now` 之后而不是之前：用户的视线第一格是「在干什么」。
 */
export function supervisorCardHtml(model: SupervisorCardModel): string {
  const { view, labels } = model;
  const maxRows = model.maxRows ?? 3;
  const phase = view.phase;
  const tone = phase === 'failed' ? 'failed'
    : phase === 'attention' || phase === 'waiting_user' ? 'waiting'
    : phase === 'ready' || phase === 'previewing' ? 'ready'
    : phase === 'integrated' ? 'done'
    : phase === 'coordinating' ? 'thinking'
    : 'running';
  const counts = labels.counts
    .replace('{active}', String(view.counts.active))
    .replace('{waiting}', String(view.counts.waiting))
    .replace('{total}', String(view.counts.total))
    .replace('{done}', String(view.counts.completed));
  const headLine = model.turnRunning && view.counts.active === 0 ? labels.turnRunning : labels.phase[phase];
  const approval = view.pendingApprovals[0];
  const now = approval
    ? `${approval.title}${approval.taskId ? ` · ${view.tasks.find((task) => task.id === approval.taskId)?.title ?? ''}` : ''}`
    : view.tasks.find((task) => taskTone(task) === 'running')?.lastEvent ?? '';
  const action = primaryAction(view, labels);
  const hiddenRows = Math.max(0, view.tasks.length - maxRows);
  const hint = hiddenRows > 0
    ? `<button class="sv-more" type="button" data-sv-action="detail">${escapeHtml(labels.actionDetail)} · ${hiddenRows}</button>`
    : `<button class="sv-more" type="button" data-sv-action="detail">${escapeHtml(labels.actionDetail)}</button>`;
  const footer = integrationFooter(view, labels);
  return `<div class="sv-card" data-phase="${phase}" data-tone="${tone}">
  <div class="sv-head">
    <span class="sv-phase-dot" aria-hidden="true"></span>
    <span class="sv-phase">${escapeHtml(headLine)}</span>
    <span class="sv-counts">${escapeHtml(counts)}</span>
    <span class="sv-now" title="${escapeHtml(now)}">${escapeHtml(clip(now, MAX_LINE))}</span>
    <button class="sv-primary" type="button" data-sv-action="${action.kind}"${action.taskId ? ` data-task="${escapeHtml(action.taskId)}"` : ''}>${escapeHtml(action.label)}${action.kind === 'answer' ? icon('chevron-right') : ''}</button>
    ${hint}
    <button class="sv-toggle" type="button" data-sv-action="toggle" title="${escapeHtml(model.expanded ? labels.collapse : labels.expand)}" aria-expanded="${model.expanded}">${icon('chevron-down')}</button>
    <button class="sv-dismiss" type="button" data-sv-action="dismiss" title="${escapeHtml(labels.dismiss)}" aria-label="${escapeHtml(labels.dismiss)}">${icon('close')}</button>
  </div>
  <ul class="sv-tasks${model.expanded || view.tasks.length <= maxRows ? '' : ' hidden'}">${taskRows(view, labels, model.expanded ? view.tasks.length : maxRows)}</ul>
  ${footer}
</div>`;
}

/**
 * 底部一行：只在「有东西可合入 / 已合入 / 有冲突」时出现。
 *
 * 逐 lane 展示是硬要求：`integrateRun` 顶层成功不代表每个 lane 都成功（见设计文档第 7 章），
 * 所以这里把 lane 名与状态并排列出，冲突的排在最前。
 */
function integrationFooter(view: RunView, labels: SupervisorViewLabels): string {
  const integration = view.integration;
  if (!integration) {
    const waiting = view.tasks.filter((task) => task.status === 'completed' && task.lane).length;
    if (view.phase !== 'ready' || waiting === 0) return '';
    return `<div class="sv-foot" data-tone="ready">${escapeHtml(labels.pendingMerge.replace('{n}', String(waiting)))}</div>`;
  }
  if (integration.state === 'preview') {
    return `<div class="sv-foot" data-tone="ready">${escapeHtml(labels.pendingMerge.replace('{n}', String(integration.writtenFiles.length || integration.lanes.length)))}</div>`;
  }
  const lanes = integration.lanes
    .map((lane) => {
      const bad = lane.status !== 'applied' && lane.status !== 'ready';
      return `<span class="sv-lane${bad ? ' is-bad' : ''}" title="${escapeHtml(lane.error ?? lane.laneId)}">${escapeHtml(lane.laneId)}</span>`;
    })
    .join('');
  if (integration.state === 'applied') {
    return `<div class="sv-foot" data-tone="done">${escapeHtml(labels.merged.replace('{n}', String(integration.writtenFiles.length)))}<span class="sv-lanes">${lanes}</span></div>`;
  }
  const bad = integration.lanes.filter((lane) => lane.status !== 'applied' && lane.status !== 'ready');
  return `<div class="sv-foot" data-tone="failed">${escapeHtml(labels.conflict)}<span class="sv-lanes">${lanes}</span>${
    bad.length ? `<span class="sv-foot-note">${escapeHtml(bad.map((lane) => lane.error ?? lane.laneId).join(' · ').slice(0, 160))}</span>` : ''
  }</div>`;
}

/**
 * Inspector 的「协作」视图：完整任务列表 + 选中任务详情。
 *
 * 详情只回答五件事（设计文档 §3）：目标、在哪个 Lane、正在做什么、为什么在等、交付了什么。
 * 操作只给当前状态真正支持的按钮 —— 不给「暂停」「改依赖」这类执行层没有的入口。
 */
export function supervisorBoardHtml(
  view: RunView | null,
  labels: SupervisorViewLabels,
  selectedTaskId: string | null,
): string {
  if (!view) return `<p class="inspector-empty">${escapeHtml(labels.empty)}</p>`;
  const groups: Array<{ key: 'waiting' | 'running' | 'pending' | 'done'; title: string; tasks: RunViewTask[] }> = [
    { key: 'waiting', title: labels.phase.attention, tasks: view.tasks.filter((task) => taskTone(task) === 'waiting') },
    { key: 'running', title: labels.phase.executing, tasks: view.tasks.filter((task) => taskTone(task) === 'running') },
    { key: 'pending', title: labels.phase.coordinating, tasks: view.tasks.filter((task) => taskTone(task) === 'pending') },
    { key: 'done', title: labels.phase.integrated, tasks: view.tasks.filter((task) => taskTone(task) === 'done' || taskTone(task) === 'failed') },
  ];
  const sections = groups
    .filter((group) => group.tasks.length > 0)
    .map((group) => {
      const rows = group.tasks
        .map((task) => {
          const tone = taskTone(task);
          const active = task.id === selectedTaskId ? ' is-selected' : '';
          return `<li class="sv-board-task${active}" data-tone="${tone}" data-task="${escapeHtml(task.id)}">
            <span class="sv-dot"></span>
            <span class="sv-task-body"><span class="sv-task-title">${escapeHtml(clip(task.title, MAX_TITLE))}</span>
            <span class="sv-task-line">${escapeHtml(taskLine(task, labels))}</span></span>
          </li>`;
        })
        .join('');
      return `<section class="sv-board-group" data-group="${group.key}"><h4>${escapeHtml(group.title)} <b>${group.tasks.length}</b></h4><ul>${rows}</ul></section>`;
    })
    .join('');
  const detail = selectedTaskId ? taskDetailHtml(view, labels, selectedTaskId) : '';
  return `<div class="sv-board">${sections || `<p class="inspector-empty">${escapeHtml(labels.empty)}</p>`}</div>${detail}`;
}

/** 单个任务的详情卡（Inspector 内，跟在列表后面）。 */
function taskDetailHtml(view: RunView, labels: SupervisorViewLabels, taskId: string): string {
  const task = view.tasks.find((item) => item.id === taskId);
  if (!task) return '';
  const tone = taskTone(task);
  const handoff = task.handoff;
  const files = handoff?.changedFiles ?? [];
  const checks = handoff?.validation ?? [];
  const risks = handoff?.risks ?? [];
  return `<section class="sv-detail" data-tone="${tone}">
  <header><span class="sv-dot"></span><b>${escapeHtml(clip(task.title, 60))}</b><span class="sv-detail-lane">${escapeHtml(task.lane)}</span></header>
  <p class="sv-detail-objective">${escapeHtml(clip(task.objective, 240))}</p>
  ${task.waiting ? `<p class="sv-detail-wait">${escapeHtml(labels.waitingOn.replace('{title}', task.waiting.reason ?? ''))}</p>` : ''}
  ${task.error ? `<p class="sv-detail-error">${escapeHtml(clip(task.error, 240))}</p>` : ''}
  ${handoff ? `<p class="sv-detail-summary">${escapeHtml(clip(handoff.summary, 300))}</p>` : ''}
  ${files.length ? `<div class="sv-detail-files">${files.slice(0, 12).map((file) => `<button class="sv-file" type="button" data-sv-file="${escapeHtml(file)}">${escapeHtml(file)}</button>`).join('')}</div>` : ''}
  ${checks.length ? `<ul class="sv-detail-checks">${checks.map((check) => `<li data-status="${escapeHtml(check.status)}"><span>${escapeHtml(check.command)}</span><b>${escapeHtml(check.status)}</b></li>`).join('')}</ul>` : ''}
  ${risks.length ? `<ul class="sv-detail-risks">${risks.map((risk) => `<li>${escapeHtml(clip(risk, 200))}</li>`).join('')}</ul>` : ''}
  <footer>
    <button class="sv-secondary" type="button" data-sv-lane="ask" data-task="${escapeHtml(task.id)}">${escapeHtml(labels.actionAsk)}</button>
    <button class="sv-secondary" type="button" data-sv-lane="tell" data-task="${escapeHtml(task.id)}">${escapeHtml(labels.actionTell)}</button>
  </footer>
</section>`;
}