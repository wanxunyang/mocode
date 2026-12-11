import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnAgent } from '../../src/agent/spawn.js';
import { defaultAgentRuntimeContext } from '../../src/agent/runtime-context.js';
import { createRuntime } from '../../src/runtime/index.js';
import { __setChatCreateImpl, type ChatMessage } from '../../src/llm/index.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';
import { compactHistory, createContextState, getActiveSessionStore } from '../../src/session/index.js';
import { withNotesScope } from '../../src/session/state.js';
import { reduceTraceMetrics } from '../../src/session/trace-metrics.js';
import type { AgentTraceEvent } from '../../src/session/trace.js';
import '../../src/tools/builtins/index.js';

function stream(chunks: Array<Record<string, unknown>>): AsyncIterable<unknown> {
  return (async function* () {
    for (const delta of chunks) yield { choices: [{ delta }] };
  })();
}

test('子代理计划/笔记独立，压缩恢复快照不写主会话工作面', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mocode-subagent-notes-'));
  const previousRoot = setSandboxRoot(root);
  const previousSubagent = process.env.MOCODE_SUBAGENT_ENABLED;
  const previousSession = getActiveSessionStore().getCurrentSessionId();
  process.env.MOCODE_SUBAGENT_ENABLED = 'true';
  getActiveSessionStore().setCurrentSessionId('same-core-test');
  const requests: Array<{ messages?: Array<{ role?: string; content?: unknown }> }> = [];
  let step = 0;
  __setChatCreateImpl(async (body) => {
    requests.push(body as never);
    step++;
    if (step === 1) {
      return stream([
        {
          tool_calls: [
            {
              index: 0,
              id: 'p1',
              function: {
                name: 'plan_update',
                arguments: JSON.stringify({
                  title: 'child plan',
                  steps: [{ content: 'finish delegated task', status: 'in_progress' }],
                }),
              },
            },
          ],
        },
      ]);
    }
    if (step === 2) {
      return stream([
        {
          tool_calls: [
            {
              index: 0,
              id: 'n1',
              function: {
                name: 'note_append',
                arguments: JSON.stringify({
                  section: 'findings',
                  entry: 'child only fact',
                  tag: 'child',
                }),
              },
            },
          ],
        },
      ]);
    }
    return stream([{ content: 'done' }]);
  });
  try {
    const result = await spawnAgent({ prompt: 'plan then finish', callId: 'child-notes' });
    assert.equal(result.completed, true);
    const childScope = readdirSync(join(root, '.mocode/sessions/same-core-test/sub-agents'))[0]!;
    const childDir = join(root, '.mocode/sessions/same-core-test/sub-agents', childScope);
    assert.match(readFileSync(join(childDir, 'notes.md'), 'utf8'), /child plan[\s\S]*child only fact/);
    assert.throws(() => readFileSync(join(root, '.mocode/sessions/same-core-test/notes.md'), 'utf8'));
    assert.match(String(requests.at(-1)?.messages?.at(-1)?.content), /child plan[\s\S]*child only fact/);

    const snapshotHistory: ChatMessage[] = [
      { role: 'system' as const, content: 'child system' },
      { role: 'user' as const, content: 'old delegated task' },
      {
        role: 'assistant' as const,
        content: null,
        tool_calls: [
          { id: 'old-read', type: 'function', function: { name: 'read_file', arguments: '{"path":"old.ts"}' } },
        ],
      },
      { role: 'tool' as const, tool_call_id: 'old-read', content: 'old file evidence' },
      { role: 'user' as const, content: 'current delegated task' },
      { role: 'assistant' as const, content: 'current delegated work' },
    ];
    const compacted = await withNotesScope('sub-agents/child-compaction', () =>
      compactHistory(snapshotHistory, {
        window: 1000,
        threshold: 0.8,
        manual: true,
        force: true,
        contextState: createContextState(),
        summarize: async () =>
          '## Objective\nfinish child task\n## In Progress\nverify child behavior\n## Next Steps\nreturn summary',
      }),
    );
    assert.equal(compacted.summarized, true, JSON.stringify(compacted));
    assert.match(
      readFileSync(join(root, '.mocode/sessions/same-core-test/sub-agents/child-compaction/notes.md'), 'utf8'),
      /Compaction Snapshot[\s\S]*verify child behavior/,
    );
    assert.throws(() => readFileSync(join(root, '.mocode/sessions/same-core-test/notes.md'), 'utf8'));
  } finally {
    __setChatCreateImpl(null);
    getActiveSessionStore().setCurrentSessionId(previousSession);
    setSandboxRoot(previousRoot);
    if (previousSubagent === undefined) delete process.env.MOCODE_SUBAGENT_ENABLED;
    else process.env.MOCODE_SUBAGENT_ENABLED = previousSubagent;
    rmSync(root, { recursive: true, force: true });
  }
});

test('子代理继承父记忆与 trace sink，静默纪律不依赖用户开场白', async () => {
  const previousSubagent = process.env.MOCODE_SUBAGENT_ENABLED;
  process.env.MOCODE_SUBAGENT_ENABLED = 'true';
  const requests: Array<{ messages?: Array<{ role?: string; content?: unknown }> }> = [];
  const traces: AgentTraceEvent[] = [];
  __setChatCreateImpl(async (body) => {
    requests.push(body as never);
    return stream([{ content: 'done' }]);
  });
  try {
    await spawnAgent({
      prompt: 'answer from known facts',
      callId: 'child-memory',
      delegation: {
        history: [{ role: 'system', content: 'parent' }],
        tools: [],
        memoryTail: 'PARENT-MEMORY-TAIL',
        memoryRecall: 'PARENT-MEMORY-RECALL',
        onTraceEvent: (event) => traces.push(event),
      },
    });
    const tail = String(requests[0]?.messages?.at(-1)?.content);
    assert.match(tail, /Answer before investigating/);
    assert.match(tail, /PARENT-MEMORY-RECALL[\s\S]*PARENT-MEMORY-TAIL/);
    assert.doesNotMatch(tail, /Opening analysis/);
    assert.ok(traces.some((event) => event.type === 'model_start'));
    assert.ok(
      traces.every((event) => event.data.agentRole === 'sub-agent' && event.data.parentCallId === 'child-memory'),
    );
  } finally {
    __setChatCreateImpl(null);
    if (previousSubagent === undefined) delete process.env.MOCODE_SUBAGENT_ENABLED;
    else process.env.MOCODE_SUBAGENT_ENABLED = previousSubagent;
  }
});

test('子代理的已验证精确替换直接完成，不要求额外模型总结', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mocode-subagent-short-path-'));
  const previousSubagent = process.env.MOCODE_SUBAGENT_ENABLED;
  const previousRoot = setSandboxRoot(root);
  process.env.MOCODE_SUBAGENT_ENABLED = 'true';
  writeFileSync(join(root, 'target.js'), 'before\n');
  const traces: AgentTraceEvent[] = [];
  let modelCalls = 0;
  __setChatCreateImpl(async () => {
    modelCalls++;
    if (modelCalls === 1)
      return stream([
        { tool_calls: [{ index: 0, id: 'r1', function: { name: 'read_file', arguments: '{"path":"target.js"}' } }] },
      ]);
    if (modelCalls === 2)
      return stream([
        {
          tool_calls: [
            {
              index: 0,
              id: 'e1',
              function: {
                name: 'edit_file',
                arguments: '{"path":"target.js","old_string":"before","new_string":"after"}',
              },
            },
          ],
        },
      ]);
    return stream([{ content: 'unexpected extra summary' }]);
  });
  const runtime = createRuntime({
    sandboxRoot: root,
    configOverrides: { shortPathCompletion: true, permissionEnabled: false },
    // 与既有集成测试共用已打桩的 transport，但保留独立回滚/会话存储。
    modelTransport: defaultAgentRuntimeContext.modelTransport,
  });
  runtime.context.beginTurn('parent delegation');
  try {
    const result = await runtime.context.runInScope(() =>
      spawnAgent({
        prompt: '将 `target.js` 中的 `before` 替换为 `after`。无需运行检查。',
        delegation: {
          history: [{ role: 'system', content: 'parent' }],
          tools: ['read_file', 'edit_file'].map((name) => ({
            type: 'function' as const,
            function: { name, description: name, parameters: {} },
          })),
          onTraceEvent: (event) => traces.push(event),
        },
        runtime,
      }),
    );
    assert.equal(modelCalls, 2, JSON.stringify({ traces, transcript: result.transcript }));
    assert.equal(result.completed, true);
    assert.equal(readFileSync(join(root, 'target.js'), 'utf8'), 'after\n');
    assert.match(result.summary ?? '', /已在`target\.js`完成替换/);
    assert.deepEqual(traces.find((event) => event.type === 'short_path_completion')?.data, {
      status: 'completed',
      agentRole: 'sub-agent',
      parentCallId: null,
    });
  } finally {
    await runtime.close();
    __setChatCreateImpl(null);
    setSandboxRoot(previousRoot);
    if (previousSubagent === undefined) delete process.env.MOCODE_SUBAGENT_ENABLED;
    else process.env.MOCODE_SUBAGENT_ENABLED = previousSubagent;
    rmSync(root, { recursive: true, force: true });
  }
});

test('相同 callId 的嵌套子代理也各有独立工作面', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mocode-subagent-scope-id-'));
  const previousRoot = setSandboxRoot(root);
  const previousSubagent = process.env.MOCODE_SUBAGENT_ENABLED;
  const previousSession = getActiveSessionStore().getCurrentSessionId();
  process.env.MOCODE_SUBAGENT_ENABLED = 'true';
  getActiveSessionStore().setCurrentSessionId('scope-id-test');
  __setChatCreateImpl(async (body) => {
    const messages = (body as { messages: Array<{ role: string; content?: unknown }> }).messages;
    if (messages.some((message) => message.role === 'tool')) return stream([{ content: 'done' }]);
    const prompt = messages.map((message) => String(message.content ?? '')).join('\n');
    const title = prompt.includes('first task') ? 'first child plan' : 'second child plan';
    return stream([
      {
        tool_calls: [
          {
            index: 0,
            id: 'same-plan-call',
            function: {
              name: 'plan_update',
              arguments: JSON.stringify({
                title,
                steps: [{ content: 'finish nested task', status: 'in_progress' }],
              }),
            },
          },
        ],
      },
    ]);
  });
  try {
    await Promise.all([
      spawnAgent({ prompt: 'first task', callId: 'repeated-nested-id' }),
      spawnAgent({ prompt: 'second task', callId: 'repeated-nested-id' }),
    ]);
    const scopes = readdirSync(join(root, '.mocode/sessions/scope-id-test/sub-agents'));
    assert.equal(scopes.length, 2);
    const plans = scopes.map((scope) =>
      readFileSync(join(root, '.mocode/sessions/scope-id-test/sub-agents', scope, 'notes.md'), 'utf8'),
    );
    assert.ok(plans.some((plan) => plan.includes('first child plan')));
    assert.ok(plans.some((plan) => plan.includes('second child plan')));
  } finally {
    __setChatCreateImpl(null);
    getActiveSessionStore().setCurrentSessionId(previousSession);
    setSandboxRoot(previousRoot);
    if (previousSubagent === undefined) delete process.env.MOCODE_SUBAGENT_ENABLED;
    else process.env.MOCODE_SUBAGENT_ENABLED = previousSubagent;
    rmSync(root, { recursive: true, force: true });
  }
});

test('子代理 token 只从父编排 nestedUsage 累计一次', () => {
  const event = (type: AgentTraceEvent['type'], data: Record<string, unknown>): AgentTraceEvent => ({
    schemaVersion: 1,
    eventId: type,
    ts: '2026-12-12T00:00:00.000Z',
    sessionId: 'metrics-test',
    turnId: 1,
    type,
    data,
  });
  const metrics = reduceTraceMetrics([
    event('model_end', { totalTokens: 100 }),
    event('model_end', { totalTokens: 50, agentRole: 'sub-agent' }),
    event('tool_call_end', {
      tool: 'sub-agent',
      status: 'success',
      nestedUsage: { totalTokens: 70 },
    }),
    event('turn_end', { durationMs: 10 }),
  ]);
  assert.equal(metrics.tokens, 170);
  assert.equal(metrics.durationMs, 10);
});
