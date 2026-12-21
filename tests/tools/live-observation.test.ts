import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveElementWait, liveObservation } from '../../src/tools/live-observation.js';
import { waitUntil } from '../../src/runtime/wait-until.js';

test('Live poll frame is one-shot, invocation scoped and expires after 200ms', () => {
  const cache = new Map<string, unknown>();
  const a = liveObservation<number>(cache, () => 1000);
  const b = liveObservation<number>(cache, () => 1000);
  a.remember(42);
  assert.equal(b.take(), undefined);
  assert.equal(a.take(), 42);
  assert.equal(a.take(), undefined);
  a.remember(24, 799);
  assert.equal(a.take(), undefined);
  assert.equal(cache.size, 0);
});

test('Live window events wake element wait, but never substitute for fresh UIA state', async () => {
  let polls = 0,
    closed = 0;
  let notify = () => {};
  const events = liveElementWait((wake) => {
    notify = wake;
    setImmediate(wake);
    return () => {
      closed++;
    };
  });
  const result = await waitUntil({ kind: 'element_present', intervalMs: 1000, target: { ref: 'e1' } }, 3000, {
    sleep: events.sleep,
    elementExists: async () => {
      if (++polls === 2) setImmediate(notify);
      return polls === 3;
    },
    captureFrame: async () => {
      throw new Error('unexpected capture');
    },
  }).finally(events.close);
  assert.equal(result.outcome, 'met');
  assert.equal(result.polls, 3);
  assert.equal(closed, 1);
});

test('Live event sleep supports timer fallback and cancellation with one subscription', async () => {
  let count = 0;
  const events = liveElementWait(() => {
    count++;
    return () => {
      count--;
    };
  });
  await events.sleep(1);
  const ac = new AbortController();
  const sleeping = events.sleep(1000, ac.signal);
  ac.abort();
  await sleeping;
  assert.equal(count, 1);
  events.close();
  assert.equal(count, 0);
});
