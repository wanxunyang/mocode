import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setSandboxRoot } from '../../src/sandbox/root.js';
import { createSchedule, getSchedule, listSchedules } from '../../src/schedule/store.js';
import { createScheduleRunId, listScheduleRuns, saveScheduleRun } from '../../src/schedule/runs.js';

test('schedule and run stores persist work-app metadata and terminal history', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mocode-schedule-'));
  const previous = setSandboxRoot(root);
  try {
    const schedule = createSchedule({
      name: '检查',
      prompt: '检查',
      cron: '* * * * *',
      projectId: 'p1',
      projectRoot: root,
      notifyEmail: true,
    });
    assert.equal(getSchedule(schedule.id)?.projectRoot, root);
    assert.equal(listSchedules()[0]?.notifyEmail, true);
    saveScheduleRun({
      id: createScheduleRunId(),
      scheduleId: schedule.id,
      jobId: 'job',
      status: 'succeeded',
      startedAt: new Date().toISOString(),
      notification: 'sent',
    });
    assert.equal(listScheduleRuns(schedule.id).length, 1);
  } finally {
    setSandboxRoot(previous);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
