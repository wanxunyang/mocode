import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RECENT_TASKS_INLINE,
  RECENT_TASKS_TOTAL,
  splitRecentTasks,
} from '../../packages/work-app/src/renderer/recent-tasks.js';

/**
 * 侧栏「任务」分组的唯一规则源。这些用例钉的是三件事：
 *   1. 排序键是用户最后发消息的时间（updatedAt），跨空间一起排，不看运行状态；
 *   2. 最多列 10 条，前 5 条内联、后 5 条进「更多」；
 *   3. 时间非法 / 相同时有确定顺序，侧栏不会抖动。
 */

const at = (index: number): string => new Date(Date.UTC(2026, 10, 1, 0, 0, index)).toISOString();

test('splitRecentTasks：内联 5 条 + 更多 5 条，合计最多 10 条', () => {
  const tasks = Array.from({ length: 23 }, (_, index) => ({ id: `t${index}`, updatedAt: at(index) }));
  const split = splitRecentTasks(tasks);
  assert.equal(RECENT_TASKS_INLINE, 5);
  assert.equal(RECENT_TASKS_TOTAL, 10);
  assert.equal(split.total, 10);
  assert.equal(split.inline.length, 5);
  assert.equal(split.overflow.length, 5);
  // 最近的在最前（at(i) 随 index 递增）。
  assert.deepEqual(
    split.inline.map((task) => task.id),
    ['t22', 't21', 't20', 't19', 't18'],
  );
  assert.deepEqual(
    split.overflow.map((task) => task.id),
    ['t17', 't16', 't15', 't14', 't13'],
  );
});

test('splitRecentTasks：任务不足 5 条时没有 overflow，total 等于实际条数', () => {
  const split = splitRecentTasks([
    { id: 'a', updatedAt: at(1) },
    { id: 'b', updatedAt: at(2) },
  ]);
  assert.equal(split.total, 2);
  assert.deepEqual(
    split.inline.map((task) => task.id),
    ['b', 'a'],
  );
  assert.deepEqual(split.overflow, []);
});

test('splitRecentTasks：6-10 条时只折叠多出来的部分', () => {
  const tasks = Array.from({ length: 7 }, (_, index) => ({ id: `t${index}`, updatedAt: at(index) }));
  const split = splitRecentTasks(tasks);
  assert.equal(split.total, 7);
  assert.equal(split.inline.length, 5);
  assert.deepEqual(
    split.overflow.map((task) => task.id),
    ['t1', 't0'],
  );
});

test('splitRecentTasks：不看运行状态，只按用户最后发言时间', () => {
  // 一个「正在跑」但更新时间很旧的任务不该被置顶：位置要稳定可预测。
  const split = splitRecentTasks([
    { id: 'running-old', updatedAt: at(0) },
    { id: 'idle-new', updatedAt: at(9) },
  ]);
  assert.deepEqual(
    split.inline.map((task) => task.id),
    ['idle-new', 'running-old'],
  );
});

test('splitRecentTasks：跨空间不区分归属，只按时间', () => {
  const split = splitRecentTasks([
    { id: 'in-space-a', updatedAt: at(5) },
    { id: 'no-space', updatedAt: at(8) },
    { id: 'in-space-b', updatedAt: at(2) },
  ]);
  assert.deepEqual(
    split.inline.map((task) => task.id),
    ['no-space', 'in-space-a', 'in-space-b'],
  );
});

test('splitRecentTasks：时间非法排最后，同一时刻按 id 保证稳定', () => {
  const same = at(3);
  const split = splitRecentTasks([
    { id: 'broken', updatedAt: 'not-a-date' },
    { id: 'b', updatedAt: same },
    { id: 'a', updatedAt: same },
    { id: 'empty', updatedAt: '' },
  ]);
  assert.deepEqual(
    split.inline.map((task) => task.id),
    ['a', 'b', 'broken', 'empty'],
  );
});

test('splitRecentTasks：不修改传入数组', () => {
  const tasks = [
    { id: 'a', updatedAt: at(1) },
    { id: 'b', updatedAt: at(2) },
  ];
  splitRecentTasks(tasks);
  assert.deepEqual(
    tasks.map((task) => task.id),
    ['a', 'b'],
  );
});
