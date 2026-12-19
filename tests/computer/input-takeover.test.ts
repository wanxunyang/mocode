import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFlow } from '../../src/flows/runner.js';
import { FLOW_VERSION } from '../../src/flows/flow.js';
import { isComputerGuide, setComputerGuide } from '../../src/runtime/input-takeover.js';

test('Guide changes interrupt a flow without locking subsequent runs', async () => {
  const previous = isComputerGuide();
  let calls = 0;
  const replay = () =>
    runFlow(
      {
        name: 'guide-change',
        version: FLOW_VERSION,
        params: {},
        steps: [
          { action: 'key', text: 'a' },
          { action: 'key', text: 'b' },
        ],
      },
      {},
      {
        async execute() {
          if (++calls === 1) setComputerGuide(true);
          return { status: 'success', output: 'ok' };
        },
        async resolveWindow() {
          throw Error();
        },
        async resolveRef() {
          throw Error();
        },
        async sleep() {},
      },
    );
  try {
    setComputerGuide(false);
    assert.equal((await replay()).status, 'aborted');
    assert.equal(calls, 1);
    setComputerGuide(false);
    assert.equal((await replay()).completed, 2);
  } finally {
    setComputerGuide(previous);
  }
});
