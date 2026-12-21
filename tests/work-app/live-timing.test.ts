import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveTiming, StopPrefix } from '../../packages/work-app/src/voice/live-timing.js';

test('Live timing starts only after accepted instructions and ends on terminal events', () => {
  const metrics: Record<string, number | string>[] = [];
  const timing = new LiveTiming((m) => {
    metrics.push(m);
  });
  timing.observe('tool_started', 10);
  timing.submission(100, 40, 50, 1000);
  timing.observe('tool_started', 2000);
  timing.observe('tool_started', 3000);
  timing.observe('run_completed', 4000);
  timing.observe('tool_started', 5000);
  assert.deepEqual(metrics, [
    { sequence: 1, event: 'submitted', asrMs: 40, judgeMs: 50, submitMs: 900 },
    { sequence: 1, event: 'tool_started', elapsedMs: 1900 },
    { sequence: 1, event: 'run_completed', elapsedMs: 3900, tools: 2 },
  ]);
});

test('Only stable stop prefixes produce one provisional hold, not chatter or corrections', () => {
  const prefix = new StopPrefix();
  for (const text of ['停止', '停止播放的按钮在哪里', '他说停止', '他说停止', '别停', '别停', '别点！']) {
    assert.equal(prefix.observe(text), false);
  }
  assert.equal(prefix.observe('别点'), true);
  assert.equal(prefix.observe('别点'), false);
});
