import test from 'node:test';
import assert from 'node:assert/strict';
import { buildScheduleResultMail } from '../../src/mail/result-notification.js';
import type { ScheduleRecord } from '../../src/schedule/store.js';

test('buildScheduleResultMail: only result content, never a start notification', () => {
  const schedule: ScheduleRecord = {
    id: 'sch-1',
    name: '每日检查',
    prompt: '检查项目',
    cron: '0 9 * * *',
    enabled: true,
    createdAt: '2026-11-27T00:00:00.000Z',
    projectRoot: 'C:/repo',
    notifyEmail: true,
  };
  const result = buildScheduleResultMail(schedule, {
    jobId: 'job-1',
    status: 'succeeded',
    startedAt: '2026-11-27T09:00:00.000Z',
    finishedAt: '2026-11-27T09:01:00.000Z',
    summary: '<检查完成>',
  });
  assert.match(result.subject, /每日检查/);
  assert.match(result.text, /成功/);
  assert.match(result.text, /检查完成/);
  assert.doesNotMatch(result.text, /开始通知|正在开始/);
  assert.match(result.html, /&lt;检查完成&gt;/);
});

test('buildScheduleResultMail: failure includes error and workspace', () => {
  const schedule: ScheduleRecord = {
    id: 'sch-2',
    name: '失败任务',
    prompt: 'run',
    cron: '* * * * *',
    enabled: true,
    createdAt: '2026-11-27T00:00:00.000Z',
    projectRoot: '/repo',
    notifyEmail: true,
  };
  const result = buildScheduleResultMail(schedule, {
    jobId: 'job-2',
    status: 'failed',
    startedAt: '2026-11-27T09:00:00.000Z',
    finishedAt: '2026-11-27T09:02:00.000Z',
    error: '编译失败',
  });
  assert.match(result.text, /失败/);
  assert.match(result.text, /编译失败/);
  assert.match(result.text, /\/repo/);
});
