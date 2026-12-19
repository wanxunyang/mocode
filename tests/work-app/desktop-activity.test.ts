import test from 'node:test';
import assert from 'node:assert/strict';
import { DesktopActivityTracker } from '../../packages/work-app/src/desktop-activity.js';

test('desktop activity only publishes safe tool labels and handles deferred calls', () => {
  const seen: unknown[] = [];
  const tracker = new DesktopActivityTracker((label) => seen.push(label));
  const host = {};
  tracker.receive(host, 'tool_started', { id: '1', name: 'read_file' });
  tracker.receive(host, 'tool_started', { id: '2', name: 'defer_execute', arguments: '{bad' });
  tracker.receive(host, 'tool_started', {
    id: '3',
    name: 'defer_execute',
    arguments: JSON.stringify({ tool: 'computer', arguments: { text: 'secret' } }),
  });
  tracker.receive(host, 'tool_completed', { id: '1' });
  tracker.receive(host, 'tool_completed', { id: '3' });
  assert.deepEqual(seen, ['computer', undefined]);
});

test('host replacement, abort and exit clear only their own calls', () => {
  const seen: unknown[] = [];
  const tracker = new DesktopActivityTracker((label) => seen.push(label));
  const a = {},
    b = {};
  tracker.receive(a, 'tool_started', { id: '1', name: 'computer' });
  tracker.receive(b, 'tool_started', { id: '1', name: 'run_flow' });
  tracker.receive(b, 'run_aborted');
  tracker.receive(a, 'host_exit');
  assert.deepEqual(seen, ['computer', 'run_flow', 'computer', undefined]);
});
