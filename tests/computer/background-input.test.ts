import test from 'node:test';
import assert from 'node:assert/strict';
import { computerTool } from '../../src/tools/builtins/computer.js';
import { createComputerRunnerDeps } from '../../src/tools/builtins/run-flow.js';
import { DEFERRED_TOOL_METADATA } from '../../src/config/profiles.js';

import { isComputerGuide, setComputerGuide } from '../../src/runtime/input-takeover.js';

test('desktop exposes foreground input by default and preserves visual routing', () => {
  assert.match(computerTool.description, /mouse, keyboard and UIA/);
  assert.equal(computerTool.risk, 'dangerous');
  assert.match(DEFERRED_TOOL_METADATA.computer.summary, /UIA inspect.*window screenshot.*canvas/);
});

test('Guide still blocks direct and replay input including UIA patterns', async () => {
  const previous = isComputerGuide();
  setComputerGuide(true);
  try {
    const deps = createComputerRunnerDeps();
    for (const args of [
      { action: 'click_element', ref: 'e999', via: 'pattern' },
      { action: 'set_value', ref: 'e999', via: 'pattern', text: 'test' },
      { action: 'focus_window', window: 'w999' },
      { action: 'set_value', ref: 'e999', text: 'test', via: 'keys' },
      { action: 'click_element', ref: 'e999', via: 'mouse' },
    ]) {
      const outcome = await computerTool.execute(args);
      assert.ok(typeof outcome !== 'string' && outcome.status === 'aborted');
      assert.equal((await deps.execute(args)).status, 'aborted');
    }
  } finally {
    setComputerGuide(previous);
  }
});
