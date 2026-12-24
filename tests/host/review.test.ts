import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewChanges } from '../../src/host/review.js';

const snapshot = { files: ['a.ts'], diff: '+x', fingerprint: 'fixture', tool: async () => '1: x' };
const signal = new AbortController().signal;

test('review denies unadvertised tool calls before dispatch', async () => {
  let calls = 0;
  for (const name of ['edit_file', 'write_file', 'run_command', 'defer_execute', 'sub-agent', 'mcp', 'browser']) {
    await assert.rejects(
      reviewChanges(
        {
          ...snapshot,
          tool: async () => {
            calls++;
            return '';
          },
        },
        'staged',
        'zh-CN',
        signal,
        async (messages, _, __, tools) => {
          assert.deepEqual(
            messages.map((m) => m.role),
            ['system', 'user'],
          );
          assert.deepEqual(
            tools?.map((t) => t.type === 'function' && t.function.name),
            ['list_files', 'search_text', 'read_file'],
          );
          return { content: null, toolCalls: [{ id: '1', name, arguments: '{}' }] };
        },
      ),
      /not permitted/,
    );
  }
  assert.equal(calls, 0);
});

test('snapshot tool answers reach review only; reject malformed or unrelated findings', async () => {
  const result = await reviewChanges(snapshot, 'all', 'en-US', signal, async (messages) => {
    if (messages.length === 2)
      return { content: null, toolCalls: [{ id: '1', name: 'read_file', arguments: '{"path":"a.ts"}' }] };
    assert.equal(messages.at(-1)?.content, '1: x');
    return { content: '{"findings":[]}', toolCalls: [] };
  });
  assert.deepEqual(result, []);
  for (const content of ['{}', '{"findings":null}']) {
    await assert.rejects(
      reviewChanges(snapshot, 'all', 'en-US', signal, async () => ({ content, toolCalls: [] })),
      /Invalid review/,
    );
  }
});

test('review preserves the side of same-number old and new lines', async () => {
  const findings = ['old', 'new'].map((side) => ({
    side,
    path: 'a.ts',
    line: 1,
    priority: 2,
    title: 'issue',
    body: 'example',
  }));
  const result = await reviewChanges(
    { ...snapshot, diff: 'diff --git a/a.ts b/a.ts\n@@ -1,1 +1,1 @@\n-before\n+after' },
    'staged',
    'en-US',
    signal,
    async () => ({
      content: JSON.stringify({
        findings: [...findings, { ...findings[0], path: 'other.ts' }, { ...findings[1], line: 283 }],
      }),
      toolCalls: [],
    }),
  );
  assert.deepEqual(result, [...findings, { ...findings[1], line: 283, unlocated: true }]);
});

test('schema fallback tolerates fenced JSON surrounded by prose', async () => {
  let calls = 0;
  const result = await reviewChanges(snapshot, 'all', 'en-US', signal, async (_, __, ___, ____, options) => {
    if (++calls === 1) {
      assert.equal(options?.jsonSchema?.name, 'code_review');
      throw Object.assign(new Error('unsupported response_format'), { status: 400 });
    }
    assert.equal(options?.jsonSchema, undefined);
    return { content: 'Report:\n```json\n{"findings":[]}\n```\nDone.', toolCalls: [] };
  });
  assert.equal(calls, 2);
  assert.deepEqual(result, []);
});

test('repair uses only raw output once without tools', async () => {
  let calls = 0;
  const raw = '{"findings":[]} {"findings":[]}';
  const result = await reviewChanges(snapshot, 'all', 'en-US', signal, async (messages, _, __, tools) => {
    if (++calls === 1) return { content: raw, toolCalls: [] };
    assert.deepEqual(tools, []);
    assert.equal(messages.length, 2);
    assert.equal(messages[1].content, raw);
    return { content: '{"findings":[]}', toolCalls: [] };
  });
  assert.deepEqual(result, []);
  assert.equal(calls, 2);
});

test('reject context, wrong side and nonexistent anchors', async () => {
  const diff = 'diff --git a/a.ts b/a.ts\n@@ -8,1 +8,2 @@\n context\n+added';
  for (const [line, side] of [
    [8, 'new'],
    [9, 'old'],
    [999, 'new'],
  ]) {
    const content = JSON.stringify({
      findings: [{ line, side, path: 'a.ts', priority: 2, title: 'issue', body: 'example' }],
    });
    const result = await reviewChanges({ ...snapshot, diff }, 'all', 'en-US', signal, async () => ({
      content,
      toolCalls: [],
    }));
    assert.equal(result.length, 1);
    assert.equal(result[0].unlocated, true);
  }
});
