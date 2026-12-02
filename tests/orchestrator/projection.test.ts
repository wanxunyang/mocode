/**
 * RunView 投影测试。
 *
 * 投影是 App 与 TUI 的**唯一**状态来源，所以这里钉住三件事：
 *  ① `phase` 的优先级顺序（有人等回答 > 在跑 > 卡住 > 可验收 > 已合入 > 失败）；
 *  ② 任务排序稳定（不依赖 JSON 键序，否则同一份账本在两处显示不同顺序）；
 *  ③ 失败/等待原因不会被后续进度覆盖后丢失（`waiting` 与 `lastEvent` 分开存）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OrchestrationStore } from '../../src/orchestrator/store.js';
import { projectRun, runPhase, summarizeRunView } from '../../src/orchestrator/projection.js';
import type { OrchestrationDefinition } from '../../src/orchestrator/types.js';
import type { RunViewIntegration } from '@mocode/protocol/supervisor';

function withRoot<T>(fn: (root: string) => T): T {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mocode-projection-'));
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const TWO_TASKS: OrchestrationDefinition = {
  objective: '把设置页拆成两步',
  tasks: [
    { id: 'task-a', title: '拆表单', objective: '拆表单' },
    { id: 'task-b', title: '补测试', objective: '补测试', dependsOn: ['task-a'] },
  ],
};

/** 让 task-a 进入 running，task-b 仍在 pending。 */
function runningStore(root: string): OrchestrationStore {
  const store = OrchestrationStore.create(root, TWO_TASKS);
  store.append({ type: 'task.ready', data: { taskId: 'task-a', reason: 'dependencies_satisfied' } });
  store.append({ type: 'task.dispatching', data: { taskId: 'task-a', attempt: 1, workerId: 'w1' } });
  store.append({ type: 'task.started', data: { taskId: 'task-a', sessionId: 'sess-a' } });
  return store;
}

test('运行中：stage=executing，任务排序把在跑的排在 pending 前', () => {
  withRoot((root) => {
    const view = projectRun(runningStore(root).current);
    assert.equal(view.phase, 'executing');
    assert.deepEqual(
      view.tasks.map((task) => task.id),
      ['task-a', 'task-b'],
    );
    assert.equal(view.counts.active, 1);
    assert.equal(view.counts.pending, 1);
    assert.equal(view.counts.total, 2);
    assert.equal(view.counts.completed, 0);
  });
});

test('审批请求把阶段顶成 attention，并且优先于「有任务在跑」', () => {
  withRoot((root) => {
    const store = runningStore(root);
    store.append({
      type: 'task.approval_requested',
      data: {
        taskId: 'task-a',
        approval: {
          id: 'ap-1',
          taskId: 'task-a',
          kind: 'ask_human',
          title: '要不要保留旧接口',
          detail: '旧接口有三个调用方',
          options: ['保留', '删除'],
          requestedAt: new Date().toISOString(),
        },
      },
    });
    const view = projectRun(store.current);
    assert.equal(view.phase, 'attention');
    assert.equal(view.counts.waiting, 1);
    assert.equal(view.pendingApprovals[0]?.id, 'ap-1');
    assert.deepEqual(view.pendingApprovals[0]?.options, ['保留', '删除']);
  });
});

test('审批回答后 waiting 归零，阶段回到 executing', () => {
  withRoot((root) => {
    const store = runningStore(root);
    const approval = {
      id: 'ap-1',
      taskId: 'task-a',
      kind: 'permission' as const,
      title: '允许写 src/a.ts',
      options: ['允许'],
      requestedAt: new Date().toISOString(),
    };
    store.append({ type: 'task.approval_requested', data: { taskId: 'task-a', approval } });
    store.append({
      type: 'task.approval_resolved',
      data: {
        taskId: 'task-a',
        approvalId: 'ap-1',
        resolution: { action: 'selected', by: 'operator', at: new Date().toISOString() },
      },
    });
    const view = projectRun(store.current);
    assert.equal(view.counts.waiting, 0);
    assert.deepEqual(view.pendingApprovals, []);
    assert.equal(view.phase, 'executing');
  });
});

test('waiting 原因在后续进度消息之后仍然存在（不会被 lastEvent 覆盖掉）', () => {
  withRoot((root) => {
    const store = OrchestrationStore.create(root, TWO_TASKS);
    store.append({ type: 'task.ready', data: { taskId: 'task-a', reason: 'dependencies_satisfied' } });
    store.append({ type: 'task.deferred', data: { taskId: 'task-a', reason: 'lane_busy', blockedBy: 'lane-1' } });
    const deferred = projectRun(store.current).tasks.find((task) => task.id === 'task-a');
    assert.deepEqual(deferred?.waiting, { reason: 'lane_busy', blockedBy: 'lane-1' });
    assert.equal(deferred?.lastEvent, 'deferred (lane_busy) by lane-1');
  });
});

test('派发之后 waiting 被清除（不会留下过期的阻塞原因）', () => {
  withRoot((root) => {
    const store = OrchestrationStore.create(root, TWO_TASKS);
    store.append({ type: 'task.ready', data: { taskId: 'task-a', reason: 'dependencies_satisfied' } });
    store.append({ type: 'task.deferred', data: { taskId: 'task-a', reason: 'scope_overlap', blockedBy: 'task-b' } });
    store.append({ type: 'task.dispatching', data: { taskId: 'task-a', attempt: 1, workerId: 'w1' } });
    const view = projectRun(store.current);
    assert.equal(view.tasks.find((task) => task.id === 'task-a')?.waiting, undefined);
  });
});

test('idle 且收工建议 done → ready；建议 continue/unknown → waiting_user', () => {
  withRoot((root) => {
    const store = runningStore(root);
    store.append({
      type: 'task.completed',
      data: {
        taskId: 'task-a',
        handoff: {
          taskId: 'task-a',
          attempt: 1,
          outcome: 'completed',
          summary: '拆好了',
          changedFiles: ['src/a.ts'],
          validation: [{ command: 'npm test', status: 'passed' }],
          artifacts: [],
          risks: [],
        },
      },
    });
    store.append({ type: 'run.idle', data: { reason: 'queue_drained' } });

    const unknown = projectRun(store.current);
    assert.equal(unknown.status, 'idle');
    assert.equal(unknown.phase, 'waiting_user');

    store.append({
      type: 'run.reviewed',
      data: {
        review: {
          verdict: 'continue',
          rationale: 'task-b 还没开始',
          remaining: ['task-b'],
          createdAt: new Date().toISOString(),
        },
      },
    });
    assert.equal(projectRun(store.current).phase, 'waiting_user');

    const done = OrchestrationStore.create(root, TWO_TASKS);
    done.append({ type: 'task.ready', data: { taskId: 'task-a', reason: 'dependencies_satisfied' } });
    done.append({ type: 'task.dispatching', data: { taskId: 'task-a', attempt: 1, workerId: 'w1' } });
    done.append({ type: 'task.started', data: { taskId: 'task-a', sessionId: 's' } });
    done.append({
      type: 'task.completed',
      data: {
        taskId: 'task-a',
        handoff: {
          taskId: 'task-a',
          attempt: 1,
          outcome: 'completed',
          summary: 'ok',
          changedFiles: [],
          validation: [],
          artifacts: [],
          risks: [],
        },
      },
    });
    done.append({ type: 'run.idle', data: { reason: 'queue_drained' } });
    done.append({
      type: 'run.reviewed',
      data: { review: { verdict: 'done', rationale: '全部完成', remaining: [], createdAt: new Date().toISOString() } },
    });
    assert.equal(projectRun(done.current).phase, 'ready');
  });
});

test('failed / cancelled 压过未合入状态；已合入(applied)压过可验收', () => {
  withRoot((root) => {
    const store = runningStore(root);
    const run = store.current;
    const applied: RunViewIntegration = {
      state: 'applied',
      createdAt: new Date().toISOString(),
      lanes: [{ laneId: 'task-a', status: 'applied', files: ['src/a.ts'] }],
      warnings: [],
      writtenFiles: ['src/a.ts'],
    };
    assert.equal(runPhase(run, 0, applied), 'executing');
    const preview: RunViewIntegration = { ...applied, state: 'preview', writtenFiles: [] };
    assert.equal(runPhase({ ...run, status: 'completed' }, 0, undefined), 'ready');
    assert.equal(runPhase({ ...run, status: 'completed' }, 0, preview), 'previewing');
    assert.equal(runPhase({ ...run, status: 'completed' }, 0, applied), 'integrated');
    assert.equal(runPhase({ ...run, status: 'failed' }, 0, applied), 'failed');
    assert.equal(runPhase({ ...run, status: 'cancelled' }, 0, applied), 'failed');
  });
});

test('controller 归属与交付摘要在投影里透出', () => {
  withRoot((root) => {
    const store = runningStore(root);
    store.append({
      type: 'task.completed',
      data: {
        taskId: 'task-a',
        handoff: {
          taskId: 'task-a',
          attempt: 1,
          outcome: 'completed',
          summary: '拆成两步',
          changedFiles: ['src/a.ts', 'src/b.ts'],
          validation: [{ command: 'npm run typecheck', status: 'passed' }],
          artifacts: [],
          risks: ['旧接口保留了一个 shim'],
        },
      },
    });
    const view = projectRun(store.current, { controller: 'external' });
    assert.equal(view.controller, 'external');
    const task = view.tasks.find((item) => item.id === 'task-a');
    assert.deepEqual(task?.handoff?.changedFiles, ['src/a.ts', 'src/b.ts']);
    assert.deepEqual(task?.handoff?.risks, ['旧接口保留了一个 shim']);
    assert.equal(summarizeRunView(view).completed, 1);
  });
});
