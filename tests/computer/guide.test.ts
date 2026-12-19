import test from 'node:test';
import assert from 'node:assert/strict';
import { computerTool } from '../../src/tools/builtins/computer.js';
import { runFlow } from '../../src/flows/runner.js';
import { computerEpoch, guideMessage, isComputerGuide, setComputerGuide } from '../../src/runtime/input-takeover.js';

test('Guide is opt-in, rejects writes and invalidates pending actions on exit', async () => {
  assert.equal(isComputerGuide(), false);
  const before = computerEpoch();
  setComputerGuide(true);
  try {
    assert.notEqual(computerEpoch(), before);
    for (const action of ['click', 'type', 'set_value', 'click_element', 'focus_window', 'key', 'drag']) {
      const result = await computerTool.execute({ action });
      assert.ok(typeof result !== 'string' && result.status === 'aborted' && result.output === guideMessage);
    }
    // Invalid crop exercises the read route without capturing the real screen.
    const read = await computerTool.execute({ action: 'zoom' });
    assert.ok(typeof read !== 'string' && read.status === 'error' && read.output.endsWith(guideMessage));
  } finally {
    setComputerGuide(false);
  }
  assert.equal(computerEpoch(), before + 2);
});

test('Guide rejects flow before accessing drivers', async () => {
  setComputerGuide(true);
  try {
    const result = await runFlow({} as never, undefined, {} as never);
    assert.equal(result.status, 'rejected');
    assert.equal(result.error, guideMessage);
  } finally {
    setComputerGuide(false);
  }
});
