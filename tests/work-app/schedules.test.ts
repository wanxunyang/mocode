import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createScheduleStore } from '../../packages/work-app/src/schedules.js';

test('work-app schedule store persists schedules and runs atomically', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-schedule-'));
  try {
    const store = createScheduleStore(root);
    const schedule = store.save({
      name: '检查',
      prompt: '检查代码',
      cron: '0 9 * * *',
      enabled: true,
      projectId: 'p1',
      projectRoot: root,
      notifyEmail: true,
    });
    assert.equal(store.list()[0]?.id, schedule.id);
    store.saveRun({
      id: 'run-1',
      scheduleId: schedule.id,
      taskId: 'task-1',
      status: 'running',
      startedAt: new Date().toISOString(),
    });
    assert.equal(store.runs(schedule.id)[0]?.status, 'running');
    assert.equal(store.updateRun('run-1', { status: 'succeeded', notification: 'sent' })?.notification, 'sent');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('work-app cron matcher handles exact fields and rejects malformed expressions', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-schedule-'));
  try {
    const store = createScheduleStore(root);
    assert.throws(() =>
      store.save({
        name: 'bad',
        prompt: 'x',
        cron: 'not cron',
        enabled: true,
        projectId: 'p',
        projectRoot: root,
        notifyEmail: true,
      }),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('work-app schedule store rejects unbound or empty schedules', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-schedule-'));
  try {
    const store = createScheduleStore(root);
    assert.throws(() =>
      store.save({
        name: '',
        prompt: 'x',
        cron: '* * * * *',
        enabled: true,
        projectId: '',
        projectRoot: root,
        notifyEmail: false,
      }),
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
