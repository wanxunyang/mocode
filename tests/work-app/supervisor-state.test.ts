import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applySupervisorPanel,
  approvalPayloadFor,
  dismissSupervisorCard,
  dropSupervisorPanel,
  executionModeOf,
  latestActivity,
  reviveSupervisorCard,
  supervisorDismissed,
  supervisorExpanded,
  supervisorPanel,
  toggleSupervisorExpanded,
  type SupervisorPanelState,
} from '../../packages/work-app/src/renderer/supervisor-state.js';
import type { RunView } from '../../packages/protocol/src/supervisor.js';

function view(overrides: Partial<RunView> = {}): RunView {
  return {
    runId: 'run-1',
    workspaceRoot: '/repo',
    objective: 'Ship it',
    status: 'running',
    sequence: 1,
    createdAt: '',
    updatedAt: '',
    phase: 'executing',
    counts: { total: 1, completed: 0, failed: 0, active: 1, pending: 0, waiting: 0 },
    tasks: [{ id: 'T1', lane: 'lane-a', title: 'One', status: 'running', objective: '', dependsOn: [] }],
    lanes: [],
    pendingApprovals: [],
    controller: 'owned',
    ...overrides,
  };
}

function panel(taskId: string, inner: RunView | null) {
  const state: SupervisorPanelState = {
    taskId,
    ready: true,
    hostBootId: 'boot',
    projectRoot: '/repo',
    view: inner,
    activities: [],
    notices: [],
    runningTurn: false,
    queuedTurns: 0,
    error: null,
  };
  return state;
}

test('同一份快照重复到达不算「值得重画」，内容变了才算', () => {
  assert.equal(applySupervisorPanel(panel('t1', view())), true);
  assert.equal(applySupervisorPanel(panel('t1', view())), false);
  assert.equal(applySupervisorPanel(panel('t1', view({ sequence: 2 }))), true);
});

test('删除任务时面板与展开偏好一起清掉，避免同 id 复用继承旧状态', () => {
  applySupervisorPanel(panel('t2', view()));
  toggleSupervisorExpanded('t2');
  assert.equal(supervisorExpanded('t2'), true);
  dropSupervisorPanel('t2');
  assert.equal(supervisorPanel('t2'), null);
  assert.equal(supervisorExpanded('t2'), false);
});

test('手动收起的卡只在「要人处理 / 可验收 / 失败」时自己回来', () => {
  applySupervisorPanel(panel('t3', view()));
  dismissSupervisorCard('t3');
  assert.equal(supervisorDismissed('t3'), true);
  // 普通推进不该弹回来（那等于关不掉）。
  reviveSupervisorCard('t3', view({ phase: 'executing', sequence: 2 }));
  assert.equal(supervisorDismissed('t3'), true);
  reviveSupervisorCard('t3', view({ phase: 'ready' }));
  assert.equal(supervisorDismissed('t3'), false);
  dropSupervisorPanel('t3');
});

test('投影里的审批转成 showApproval 能吃的载荷：无选项即自由文本', () => {
  const choice = approvalPayloadFor(
    view({
      pendingApprovals: [
        {
          id: 'a1',
          taskId: 'T1',
          kind: 'permission',
          title: 'Run npm install?',
          options: ['Allow', 'Deny'],
          requestedAt: '',
        },
      ],
    }),
  );
  assert.equal(choice?.approvalId, 'a1');
  assert.equal(choice?.type, 'choice');
  assert.deepEqual(choice?.options, ['Allow', 'Deny']);
  const free = approvalPayloadFor(
    view({
      pendingApprovals: [
        {
          id: 'a2',
          taskId: 'T1',
          kind: 'ask_human',
          title: 'Which DB?',
          detail: 'pick one',
          options: [],
          requestedAt: '',
        },
      ],
    }),
  );
  assert.equal(free?.type, 'input');
  assert.equal(free?.ask, true);
  assert.equal(free?.detail, 'pick one');
  assert.equal(approvalPayloadFor(view()), null);
});

test('活动行优先取「正在跑的那个任务」的，其次退回最近一条', () => {
  const busy = panel('t4', view());
  busy.activities = [
    { key: 'k1', taskId: 'T1', message: 'tool: read_file' },
    { key: 'k2', message: 'global note' },
  ];
  assert.equal(latestActivity(busy, busy.view), 'tool: read_file');
  // 没有在跑的任务时退回最近一条活动。
  assert.equal(latestActivity(busy, view({ tasks: [] })), 'global note');
  assert.equal(latestActivity(null, null), '');
  dropSupervisorPanel('t4');
});

test('执行方式只认任务记录上的 supervisor，缺省算单 Agent', () => {
  assert.equal(executionModeOf({ executionMode: 'supervisor' }), 'supervisor');
  assert.equal(executionModeOf({ executionMode: 'single' }), 'single');
  assert.equal(executionModeOf({}), 'single');
  assert.equal(executionModeOf(undefined), 'single');
});
