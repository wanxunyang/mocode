import test from 'node:test';
import assert from 'node:assert/strict';
import {
  primaryAction,
  supervisorBoardHtml,
  supervisorCardHtml,
  type SupervisorViewLabels,
} from '../../packages/work-app/src/renderer/supervisor-view.js';
import type { RunView, RunViewTask } from '../../packages/protocol/src/supervisor.js';

const labels: SupervisorViewLabels = {
  phase: {
    coordinating: 'Reading the goal',
    executing: 'Tasks are moving',
    attention: 'One thing needs your call',
    waiting_user: 'Paused, waiting on you',
    ready: 'Results are in',
    previewing: 'Archived, confirm to merge',
    integrated: 'Merged into the workspace',
    failed: 'This round did not finish',
    stopped: 'Stopped',
  },
  counts: '{active} running · {waiting} waiting · {total} total',
  waitingOn: 'waiting on {title}',
  idleLine: 'Dispatched, not started yet',
  attention: 'One thing needs your call',
  turnRunning: 'The coordinator is re-splitting the goal',
  actionAnswer: 'Answer',
  actionReview: 'View results',
  actionPreview: 'Review and preview merge',
  actionApply: 'Confirm merge',
  actionDetail: 'Collaboration',
  actionRetry: 'See what failed',
  actionAsk: 'Ask for status',
  actionTell: 'Correct course',
  pendingMerge: '{n} result(s) to merge',
  merged: 'Merged {n} file(s)',
  conflict: 'Conflicts — nothing was merged',
  expand: 'Show all tasks',
  collapse: 'Hide task list',
  dismiss: 'Hide the card',
  empty: 'Nothing dispatched yet',
  activity: 'Collaboration',
};

function task(overrides: Partial<RunViewTask> = {}): RunViewTask {
  return {
    id: 'T1',
    lane: 'lane-a',
    title: 'Rewrite the parser',
    status: 'running',
    objective: 'Make the parser handle nested blocks',
    dependsOn: [],
    ...overrides,
  };
}

function view(overrides: Partial<RunView> = {}): RunView {
  return {
    runId: 'run-1',
    workspaceRoot: '/repo',
    objective: 'Ship the parser',
    status: 'running',
    sequence: 7,
    createdAt: '2026-12-02T00:00:00.000Z',
    updatedAt: '2026-12-02T00:01:00.000Z',
    phase: 'executing',
    counts: { total: 1, completed: 0, failed: 0, active: 1, pending: 0, waiting: 0 },
    tasks: [task()],
    lanes: [{ id: 'lane-a', mode: 'worktree', state: 'open' }],
    pendingApprovals: [],
    controller: 'owned',
    ...overrides,
  };
}

function card(model: { view: RunView; turnRunning?: boolean; expanded?: boolean; maxRows?: number }): string {
  return supervisorCardHtml({
    view: model.view,
    labels,
    turnRunning: model.turnRunning ?? false,
    expanded: model.expanded ?? false,
    dismissed: false,
    ...(model.maxRows === undefined ? {} : { maxRows: model.maxRows }),
  });
}

test('主动作优先级：先解阻塞，再收工，最后浏览', () => {
  const approval = {
    id: 'a1',
    taskId: 'T1',
    kind: 'permission' as const,
    title: 'Run npm install?',
    options: ['Allow'],
    requestedAt: '',
  };
  assert.equal(primaryAction(view({ pendingApprovals: [approval] }), labels).kind, 'answer');
  assert.equal(primaryAction(view({ phase: 'failed' }), labels).kind, 'retry');
  assert.equal(primaryAction(view({ phase: 'integrated' }), labels).kind, 'review');
  assert.equal(primaryAction(view({ phase: 'previewing' }), labels).kind, 'apply');
  assert.equal(primaryAction(view({ phase: 'ready' }), labels).kind, 'preview');
  assert.equal(primaryAction(view(), labels).kind, 'review');
});

test('头部一行写清相位与计数，主动作带任务归属', () => {
  const approval = {
    id: 'a1',
    taskId: 'T1',
    kind: 'ask_human' as const,
    title: 'Which DB?',
    options: [],
    requestedAt: '',
  };
  const html = card({ view: view({ phase: 'attention', pendingApprovals: [approval] }) });
  assert.match(html, /data-phase="attention"/);
  assert.match(html, /data-tone="waiting"/);
  assert.match(html, /class="sv-phase">One thing needs your call</);
  assert.match(html, /class="sv-counts">1 running · 0 waiting · 1 total</);
  assert.match(html, /data-sv-action="answer" data-task="T1"/);
  assert.match(html, /class="sv-now" title="Which DB\? · Rewrite the parser"/);
});

test('只有真在跑的相位才呼吸：等待态卡片本身不挂 running 色调', () => {
  assert.match(card({ view: view() }), /class="sv-card" data-phase="executing" data-tone="running"/);
  assert.match(
    card({ view: view({ phase: 'coordinating', counts: { ...view().counts, active: 0 } }) }),
    /class="sv-card" data-phase="coordinating" data-tone="thinking"/,
  );
  assert.match(
    card({ view: view({ phase: 'waiting_user' }) }),
    /class="sv-card" data-phase="waiting_user" data-tone="waiting"/,
  );
});

test('总控回合在跑且没有任务在动时，副行写「正在重新拆分目标」', () => {
  const html = card({
    view: view({ phase: 'coordinating', counts: { ...view().counts, active: 0 } }),
    turnRunning: true,
  });
  assert.match(html, /class="sv-phase">The coordinator is re-splitting the goal</);
});

test('任务行：依赖画一串接力轨道，待处理不画实心点，交付完成的带勾', () => {
  const tasks = [
    task({
      id: 'T1',
      title: 'First',
      status: 'completed',
      handoff: { summary: 'done', changedFiles: [], validation: [], risks: [] },
    }),
    task({ id: 'T2', title: 'Second', status: 'queued', dependsOn: ['T1'] }),
  ];
  const html = card({
    view: view({ tasks, counts: { ...view().counts, total: 2, completed: 1, active: 0, pending: 1 } }),
    maxRows: 3,
  });
  assert.equal((html.match(/sv-rail is-chained/g) ?? []).length, 1);
  assert.match(html, /data-task="T1" data-lane="lane-a"><span class="sv-rail"><\/span><span class="sv-dot"><\/span>/);
  assert.match(html, /data-tone="pending"/);
  assert.match(html, /class="sv-handoff"/);
});

test('收起的卡片最多露 maxRows 条，其余进详情入口', () => {
  const tasks = ['a', 'b', 'c', 'd'].map((id) => task({ id, title: id }));
  const html = card({ view: view({ tasks }), maxRows: 3 });
  assert.equal((html.match(/class="sv-task"/g) ?? []).length, 3);
  assert.match(html, /Collaboration · 1</);
});

test('合入条逐 lane 展示，冲突排在最前且整批算失败', () => {
  const html = card({
    view: view({
      phase: 'previewing',
      integration: {
        state: 'partial',
        createdAt: '',
        lanes: [
          { laneId: 'lane-b', status: 'conflict', files: [], error: 'patch does not apply' },
          { laneId: 'lane-a', status: 'applied', files: ['a.ts'] },
        ],
        warnings: [],
        writtenFiles: ['a.ts'],
      },
    }),
  });
  assert.match(html, /data-tone="failed"/);
  assert.match(html, /class="sv-lane is-bad" title="patch does not apply">lane-b</);
  assert.match(html, /class="sv-lane" title="lane-a">lane-a</);
});

test('还没合入但已有成果时，底部写「n 项成果待合入」', () => {
  const html = card({ view: view({ phase: 'ready', tasks: [task({ status: 'completed' })] }) });
  assert.match(html, /data-tone="ready">1 result\(s\) to merge</);
});

test('协作视图按「等待 / 进行中 / 未开始 / 已完成」分组，并渲染选中任务详情', () => {
  const tasks = [
    task({ id: 'T1', title: 'Waiting one', waiting: { reason: 'budget' } }),
    task({ id: 'T2', title: 'Running one' }),
    task({ id: 'T3', title: 'Queued one', status: 'queued' }),
    task({ id: 'T4', title: 'Done one', status: 'completed' }),
  ];
  const html = supervisorBoardHtml(view({ tasks }), labels, 'T4');
  assert.equal((html.match(/class="sv-board-group"/g) ?? []).length, 4);
  assert.match(html, /data-group="waiting"/);
  assert.match(html, /data-task="T4" class="sv-board-task[^"]*is-selected|is-selected[^>]*data-task="T4"/);
  assert.match(html, /class="sv-detail"/);
  assert.match(html, /data-sv-lane="ask" data-task="T4"/);
});

test('没有投影时协作视图给一句可执行的空态，而不是空白面板', () => {
  assert.match(supervisorBoardHtml(null, labels, null), /class="inspector-empty">Nothing dispatched yet</);
});
