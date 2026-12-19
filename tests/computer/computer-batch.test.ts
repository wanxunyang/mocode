import assert from 'node:assert/strict';
import test from 'node:test';
import { createLegacyToolDispatcher } from '../../src/agent/stages/tool-dispatcher.js';
import type { ToolDispatchRequest } from '../../src/agent/stages/contracts.js';
import { computerTool } from '../../src/tools/builtins/computer.js';
import { defaultToolRuntime } from '../../src/tools/registry.js';
import { ComputerBatch, currentComputerBatch } from '../../src/runtime/computer-batch.js';

for (const mode of ['success', 'denied', 'error', 'unsafe']) {
  test(`desktop batch: ${mode}`, async () => {
    const events: string[] = [];
    const calls = ['e1', 'e2', 'e3'].map((ref, i) => {
      const args = { action: 'set_value', ref, via: mode === 'unsafe' ? 'keys' : 'pattern', text: 'example' };
      return {
        id: ref,
        name: i ? 'defer_execute' : 'computer',
        arguments: JSON.stringify(i ? { tool: 'computer', arguments: args } : args),
      };
    });
    const dispatcher = createLegacyToolDispatcher({
      checkPermission: async (_, args) => {
        events.push(`check:${args.ref}`);
        return mode === 'denied' && args.ref === 'e2' ? 'deny' : 'allow';
      },
      toolRuntime: new Proxy(defaultToolRuntime, {
        get(target, key) {
          if (key === 'findTool') return (name: string) => (name === 'computer' ? computerTool : target.findTool(name));
          if (key !== 'executeToolOutcome') return Reflect.get(target, key, target);
          return async (_: string, raw: string) => {
            const parsed = JSON.parse(raw);
            const ref = (parsed.arguments ?? parsed).ref;
            events.push(`write:${ref}`);
            assert.ok(currentComputerBatch());
            return { status: mode === 'error' && ref === 'e2' ? 'error' : 'success', output: '' };
          };
        },
      }),
    });
    const result = await dispatcher.dispatch({
      calls,
      policy: { mode: 'auto' },
      isDenied: () => false,
      currentAllowedToolNames: () => ['computer', 'defer_execute'],
      delegation: () => ({}),
      argumentErrorHint: () => undefined,
      onEvent: () => {},
    } as unknown as ToolDispatchRequest);
    assert.equal(result.orderedResults.length, 3);
    assert.deepEqual(
      events,
      ['check:e1', 'write:e1', 'check:e2', 'write:e2', 'check:e3', 'write:e3'].slice(
        0,
        mode === 'unsafe' ? 0 : mode === 'denied' ? 3 : mode === 'error' ? 4 : 6,
      ),
    );
  });
}
test('batch refuses changed snapshot and duplicate refs', () => {
  const batch = new ComputerBatch();
  const snapshot = {};
  batch.bind(snapshot, 'e1');
  assert.throws(() => batch.bind({}, 'e2'));
  assert.throws(() => batch.bind(snapshot, 'e1'));
});
