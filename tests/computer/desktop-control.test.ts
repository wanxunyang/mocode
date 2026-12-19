import test from 'node:test';
import assert from 'node:assert/strict';
import { DesktopControl, currentDesktopControl } from '../../src/runtime/desktop-control.js';

const ok = async () => ({ status: 'success' as const, code: 'OK' as const, output: 'ok', retryable: false });
const unexpected = async (): Promise<never> => {
  throw Error('unexpected input');
};

test('one grant lasts for all actions in one task; next task asks independently', async () => {
  let asks = 0;
  const ask = async () => {
    asks++;
    return 'allow' as const;
  };
  const control = new DesktopControl(ask);
  await control.run(new AbortController().signal, async () => {
    assert.equal(currentDesktopControl(), control);
    await control.perform('inspect', undefined, ok);
    assert.equal(asks, 0);
    await Promise.all(['click_element', 'type'].map((a) => control.perform(a, undefined, ok)));
    for (let i = 0; i < 20; i++) {
      assert.equal((await control.perform('key', undefined, ok)).status, 'success');
    }
    assert.equal(asks, 1);
  });
  assert.equal(currentDesktopControl(), undefined);
  assert.equal((await control.perform('key', undefined, unexpected)).status, 'aborted');
  const next = new DesktopControl(ask);
  await next.run(new AbortController().signal, () => next.perform('type', undefined, ok));
  assert.equal(asks, 2);
});

for (const choice of ['observe', 'end'] as const) {
  test(`desktop ${choice}: one refusal, no repeated prompts`, async () => {
    let asks = 0;
    const control = new DesktopControl(async () => {
      asks++;
      return choice;
    });
    await control.run(new AbortController().signal, async () => {
      for (let i = 0; i < 3; i++)
        assert.equal((await control.perform('type', undefined, unexpected)).status, 'aborted');
      assert.equal(asks, 1);
      assert.equal((await control.perform('inspect', undefined, ok)).status, choice === 'end' ? 'aborted' : 'success');
    });
  });
}

test('manual cancellation aborts in-flight input and denies further input', async () => {
  const turn = new AbortController();
  const control = new DesktopControl(async () => 'allow');
  await control.run(turn.signal, async () => {
    await control.perform('type', undefined, async (signal) => {
      turn.abort();
      assert.ok(signal?.aborted);
      return ok();
    });
    assert.equal((await control.perform('key', undefined, unexpected)).status, 'aborted');
  });
});
