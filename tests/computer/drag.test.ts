import test from 'node:test';
import assert from 'node:assert/strict';
import { dragGesture } from '../../src/runtime/drag.js';

test('drag holds before movement and release, reaches exact endpoint', async () => {
  const events: unknown[] = [];
  await dragGesture(
    {
      async moveTo(x, y) {
        events.push(['start', x, y]);
      },
      async mouseDown() {
        events.push('down');
      },
      async dragTo(x, y) {
        events.push(['move', x, y]);
      },
      async mouseUp() {
        events.push('up');
      },
    },
    [0, 0],
    [160, 320],
    undefined,
    async (ms) => {
      events.push(ms);
    },
  );
  assert.deepEqual(events.slice(0, 5), [['start', 0, 0], 40, 'down', 80, ['move', 10, 20]]);
  assert.deepEqual(events.slice(-4), [['move', 160, 320], 16, 80, 'up']);
  assert.equal(events.filter((e) => Array.isArray(e) && e[0] === 'move').length, 16);
});

test('drag cancellation releases button without further movement', async () => {
  const ac = new AbortController();
  const events: string[] = [];
  await assert.rejects(
    dragGesture(
      {
        async moveTo() {},
        async mouseDown() {
          events.push('down');
        },
        async dragTo() {
          events.push('move');
          ac.abort();
        },
        async mouseUp() {
          events.push('up');
        },
      },
      [0, 0],
      [160, 320],
      ac.signal,
      async () => {},
    ),
  );
  assert.deepEqual(events, ['down', 'move', 'up']);
});

test('failed down still attempts cleanup', async () => {
  let released = false;
  await assert.rejects(
    dragGesture(
      {
        async moveTo() {},
        async mouseDown() {
          throw Error('unknown outcome');
        },
        async dragTo() {
          assert.fail();
        },
        async mouseUp() {
          released = true;
        },
      },
      [0, 0],
      [100, 100],
      undefined,
      async () => {},
    ),
  );
  assert.ok(released);
});
