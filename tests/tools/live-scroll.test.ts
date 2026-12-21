import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveScroll } from '../../src/tools/live-scroll.js';

function fixture() {
  const target = {
    hwnd: 1,
    pid: 7,
    rect: { x: 0, y: 0, w: 100, h: 80 },
    title: 'Video',
    processName: 'Demo',
    foreground: true,
    minimized: false,
    cloaked: false,
    toolWindow: false,
  };
  const state = { target, cursor: { x: 20, y: 20 }, calls: 0, allowed: true };
  const controller = new AbortController();
  const input = {
    async cursorPosition() {
      return state.cursor;
    },
    async moveTo() {},
    async scroll() {
      state.calls++;
    },
  };
  const run = () =>
    liveScroll(
      input,
      target,
      async () => [state.target],
      () => state.allowed,
      20,
      20,
      'down',
      3,
      1,
      controller.signal,
    );
  return { state, input, run, controller };
}

test('Live scrolling: dispatch directly in order with one final summary', async () => {
  const { state, run } = fixture();
  assert.match(await run(), /Sent 3 down/);
  assert.equal(state.calls, 3);
});

for (const reason of ['focus', 'cursor', 'abort', 'epoch']) {
  test(`Live scrolling: stop remaining actions on ${reason}`, async () => {
    const { state, input, controller, run } = fixture();
    input.scroll = async () => {
      state.calls++;
      if (reason === 'focus') state.target = { ...state.target, hwnd: 2 };
      if (reason === 'cursor') state.cursor.x++;
      if (reason === 'abort') controller.abort();
      if (reason === 'epoch') state.allowed = false;
    };
    await assert.rejects(run(), /Interrupted after 1\/3/);
    assert.equal(state.calls, 1);
  });
}
