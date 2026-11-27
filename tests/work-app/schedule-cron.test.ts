import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cronFromTiming,
  cronMatches,
  describeTiming,
  nextRunAt,
  parseCron,
  timingFromCron,
  type ScheduleTiming,
} from '../../packages/work-app/src/schedule-cron.js';

const base: ScheduleTiming = { frequency: 'daily', hour: 9, minute: 0, weekdays: [1], dayOfMonth: 1, cron: '' };

test('cronFromTiming: 常见频率生成正确的五段表达式', () => {
  assert.equal(cronFromTiming({ ...base, frequency: 'hourly', minute: 15 }), '15 * * * *');
  assert.equal(cronFromTiming({ ...base, frequency: 'daily', hour: 9, minute: 30 }), '30 9 * * *');
  assert.equal(cronFromTiming({ ...base, frequency: 'weekdays', hour: 18, minute: 5 }), '5 18 * * 1-5');
  assert.equal(
    cronFromTiming({ ...base, frequency: 'weekly', weekdays: [3, 1, 3], hour: 8, minute: 0 }),
    '0 8 * * 1,3',
  );
  assert.equal(cronFromTiming({ ...base, frequency: 'monthly', dayOfMonth: 15, hour: 7, minute: 0 }), '0 7 15 * *');
  assert.equal(cronFromTiming({ ...base, frequency: 'custom', cron: '0 9 1 * *' }), '0 9 1 * *');
});

test('cronFromTiming: 每周一天都不选时拒绝，非法自定义表达式也拒绝', () => {
  assert.throws(() => cronFromTiming({ ...base, frequency: 'weekly', weekdays: [] }));
  assert.throws(() => cronFromTiming({ ...base, frequency: 'custom', cron: 'bad' }));
  assert.throws(() => cronFromTiming({ ...base, frequency: 'weekly', weekdays: [9] }));
});

test('cronFromTiming: 时间越界被夹到合法区间，不会产出无法触发的表达式', () => {
  assert.equal(cronFromTiming({ ...base, frequency: 'daily', hour: 99, minute: 99 }), '59 23 * * *');
  assert.equal(cronFromTiming({ ...base, frequency: 'monthly', dayOfMonth: 40 }), '0 9 31 * *');
});

test('timingFromCron: 生成的表达式能还原回同一组频率与时间', () => {
  const cases: ScheduleTiming[] = [
    { ...base, frequency: 'hourly', minute: 15 },
    { ...base, frequency: 'daily', hour: 9, minute: 30 },
    { ...base, frequency: 'weekdays', hour: 18, minute: 5 },
    { ...base, frequency: 'weekly', weekdays: [1, 3], hour: 8, minute: 0 },
    { ...base, frequency: 'monthly', dayOfMonth: 15, hour: 7, minute: 0 },
  ];
  for (const timing of cases) {
    const restored = timingFromCron(cronFromTiming(timing));
    assert.equal(restored.frequency, timing.frequency, `frequency of ${timing.frequency}`);
    assert.equal(restored.hour, timing.hour);
    assert.equal(restored.minute, timing.minute);
    if (timing.frequency === 'weekly')
      assert.deepEqual(
        [...restored.weekdays].sort((a, b) => a - b),
        [1, 3],
      );
    if (timing.frequency === 'monthly') assert.equal(restored.dayOfMonth, 15);
  }
});

test('timingFromCron: 认不出的写法退回 custom，并保留原表达式', () => {
  for (const cron of ['*/5 * * * *', '0 9 1 6 *', 'garbage', '0 9 * * 0,6']) {
    const timing = timingFromCron(cron);
    if (cron === '0 9 * * 0,6') {
      assert.equal(timing.frequency, 'weekly');
      assert.deepEqual(
        [...timing.weekdays].sort((a, b) => a - b),
        [0, 6],
      );
      continue;
    }
    assert.equal(timing.frequency, 'custom', cron);
    assert.equal(timing.cron, cron);
  }
});

test('nextRunAt: 从给定时刻之后找下一次，且不含当前那一分钟', () => {
  const from = new Date(2026, 10, 28, 9, 0, 30);
  const next = nextRunAt('0 9 * * *', from);
  assert.ok(next);
  assert.equal(next.getDate(), 29);
  assert.equal(next.getHours(), 9);
  assert.equal(next.getMinutes(), 0);
  assert.equal(next.getSeconds(), 0);
});

test('nextRunAt: 工作日跳过周末', () => {
  // 2026-11-28 是周六 → 下一次工作日 9:00 应该落在周一 11-30。
  const saturday = new Date(2026, 10, 28, 10, 0, 0);
  const next = nextRunAt('0 9 * * 1-5', saturday);
  assert.ok(next);
  assert.equal(next.getDay(), 1);
  assert.equal(next.getDate(), 30);
});

test('nextRunAt: 同一小时内也能算出下一次（每小时任务不会等一天）', () => {
  const from = new Date(2026, 10, 28, 9, 20, 0);
  const next = nextRunAt('0 * * * *', from);
  assert.ok(next);
  assert.equal(next.getHours(), 10);
  assert.equal(next.getMinutes(), 0);
});

test('nextRunAt: 非法或永不触发的表达式返回 null', () => {
  assert.equal(nextRunAt('nope', new Date()), null);
  assert.equal(nextRunAt('0 9 31 2 *', new Date(2026, 0, 1)), null);
});

test('cronMatches: 命中/不命中，非法表达式返回 false 而不是抛错', () => {
  const at = new Date(2026, 10, 28, 9, 0, 0);
  assert.equal(cronMatches('0 9 * * *', at), true);
  assert.equal(cronMatches('1 9 * * *', at), false);
  assert.equal(cronMatches('broken', at), false);
});

test('parseCron: 逐字段报错，错误信息能指到具体段', () => {
  assert.throws(() => parseCron('0 9 * *'), /5 段/);
  assert.throws(() => parseCron('0 25 * * *'), /hour/);
  assert.throws(() => parseCron('0 9 0 * *'), /dayOfMonth/);
  assert.throws(() => parseCron('0 9 * * 8'), /dayOfWeek/);
  assert.throws(() => parseCron('0 9 * * */0'), /步长/);
});

test('describeTiming: 给出人类可读的时间描述', () => {
  assert.equal(describeTiming({ ...base, frequency: 'hourly', minute: 5 }), '每小时第 5 分');
  assert.equal(describeTiming({ ...base, frequency: 'daily', hour: 9, minute: 0 }), '每天 09:00');
  assert.equal(describeTiming({ ...base, frequency: 'weekdays', hour: 18, minute: 30 }), '工作日 18:30');
  assert.equal(
    describeTiming({ ...base, frequency: 'weekly', weekdays: [1, 3], hour: 8, minute: 5 }),
    '每周一、周三 08:05',
  );
  assert.equal(describeTiming({ ...base, frequency: 'monthly', dayOfMonth: 1, hour: 7, minute: 0 }), '每月 1 日 07:00');
  assert.equal(describeTiming({ ...base, frequency: 'custom', cron: '0 9 * * *' }), '自定义 0 9 * * *');
});
