/**
 * add_tool_groups 按需加载回归：frontend / computer / subagent / memory / extras 五簇默认不进
 * schema，调用 add_tool_groups 后整簇或单个工具在下一步生效，env=false 仍是硬否决。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyToolActivation } from '../../src/tools/tool-activation.js';
import { getRuntimeDisabledTools, PLAN_DISABLED_TOOLS } from '../../src/tools/constants.js';
import { defaultToolRuntime } from '../../src/tools/registry.js';
import { runAgentCore } from '../../src/agent/core.js';
import { defaultAgentRuntimeContext } from '../../src/agent/runtime-context.js';
import { __setChatCreateImpl, type ChatMessage } from '../../src/llm/index.js';
import { createContextState } from '../../src/session/compact.js';
import '../../src/tools/builtins/index.js';

function sseStream(toolCall?: { id: string; name: string; arguments: string }, text?: string): AsyncIterable<unknown> {
  return (async function* () {
    if (toolCall) {
      yield {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, id: toolCall.id, function: { name: toolCall.name, arguments: toolCall.arguments } },
              ],
            },
          },
        ],
      };
    }
    if (text) yield { choices: [{ delta: { content: text } }] };
  })();
}

test('applyToolActivation: 支持整簇与单个工具，拒绝未知名字与 env 硬否决', () => {
  const previousFrontend = process.env.MOCODE_FRONTEND_TOOLS_ENABLED;
  delete process.env.MOCODE_FRONTEND_TOOLS_ENABLED;
  try {
    const state: { activatedTools?: string[] } = {};
    const byGroup = applyToolActivation(state, { groups: ['subagent'] }, defaultToolRuntime);
    assert.deepEqual(byGroup.added, ['sub-agent']);
    assert.deepEqual(state.activatedTools, ['sub-agent']);

    const byTool = applyToolActivation(state, { tools: ['browser'] }, defaultToolRuntime);
    assert.deepEqual(byTool.added, ['browser']);
    assert.deepEqual(byTool.activated, ['sub-agent', 'browser']);

    const again = applyToolActivation(state, { tools: ['browser'] }, defaultToolRuntime);
    assert.deepEqual(again.added, []);
    assert.deepEqual(again.already, ['browser']);

    const unknown = applyToolActivation(
      state,
      { groups: ['frontend'], tools: ['nope', 'read_file'] },
      defaultToolRuntime,
    );
    assert.deepEqual(unknown.added, ['screenshot']);
    assert.deepEqual(unknown.already, ['browser', 'read_file']);
    assert.ok(unknown.rejected.some((item) => item.startsWith('nope: unknown tool')));

    process.env.MOCODE_FRONTEND_TOOLS_ENABLED = 'false';
    const blocked = applyToolActivation({}, { tools: ['browser'] }, defaultToolRuntime);
    assert.deepEqual(blocked.added, []);
    assert.ok(blocked.rejected.some((item) => item.includes('disabled by configuration')));
  } finally {
    if (previousFrontend === undefined) delete process.env.MOCODE_FRONTEND_TOOLS_ENABLED;
    else process.env.MOCODE_FRONTEND_TOOLS_ENABLED = previousFrontend;
  }
});

test('applyToolActivation: extras 簇可整簇加载，memory 簇受 MEMORY_ENABLED=false 否决', () => {
  const prevMemory = process.env.MEMORY_ENABLED;
  delete process.env.MEMORY_ENABLED;
  try {
    const state: { activatedTools?: string[] } = {};
    const extras = applyToolActivation(state, { groups: ['extras'] }, defaultToolRuntime);
    assert.deepEqual(extras.added, ['dev_server', 'render_ui', 'arena', 'message_bus']);
    assert.deepEqual(state.activatedTools, ['dev_server', 'render_ui', 'arena', 'message_bus']);
    // 单工具加载 extras 成员
    const single = applyToolActivation(state, { tools: ['dev_server'] }, defaultToolRuntime);
    assert.deepEqual(single.added, []);
    assert.deepEqual(single.already, ['dev_server']);

    // memory 按需簇：profile=coding 且 MEMORY_ENABLED 未设 → isMemoryEnabled=false → 硬否决
    const memBlocked = applyToolActivation({}, { groups: ['memory'] }, defaultToolRuntime);
    assert.deepEqual(memBlocked.added, []);
    assert.ok(memBlocked.rejected.some((item) => item.includes('disabled by configuration')));

    process.env.MEMORY_ENABLED = 'true';
    const memAllowed = applyToolActivation({}, { groups: ['memory'] }, defaultToolRuntime);
    assert.deepEqual(memAllowed.added, ['memory', 'session_search']);
  } finally {
    if (prevMemory === undefined) delete process.env.MEMORY_ENABLED;
    else process.env.MEMORY_ENABLED = prevMemory;
  }
});

test('getRuntimeDisabledTools: 按需簇默认隐藏，激活后放行，env=false 仍是否决', () => {
  const prev = {
    frontend: process.env.MOCODE_FRONTEND_TOOLS_ENABLED,
    computer: process.env.MOCODE_COMPUTER_USE_ENABLED,
    subagent: process.env.MOCODE_SUBAGENT_ENABLED,
    memory: process.env.MEMORY_ENABLED,
  };
  delete process.env.MOCODE_FRONTEND_TOOLS_ENABLED;
  delete process.env.MOCODE_COMPUTER_USE_ENABLED;
  delete process.env.MOCODE_SUBAGENT_ENABLED;
  process.env.MEMORY_ENABLED = 'true';
  try {
    const base = getRuntimeDisabledTools();
    for (const name of [
      'browser',
      'screenshot',
      'computer',
      'run_flow',
      'sub-agent',
      'memory',
      'session_search',
      'dev_server',
      'render_ui',
      'arena',
      'message_bus',
    ]) {
      assert.ok(base.has(name), `${name} 默认应隐藏`);
    }
    const activated = getRuntimeDisabledTools(['browser', 'sub-agent']);
    assert.ok(!activated.has('browser') && !activated.has('sub-agent'));
    assert.ok(activated.has('screenshot') && activated.has('computer'));
    // memory 簇在 MEMORY_ENABLED=true 后激活可见；extras 无 env gate。
    const mem = getRuntimeDisabledTools(['memory', 'session_search']);
    assert.ok(!mem.has('memory') && !mem.has('session_search'));
    const extras = getRuntimeDisabledTools(['dev_server', 'render_ui', 'arena', 'message_bus']);
    assert.ok(
      !extras.has('dev_server') && !extras.has('render_ui') && !extras.has('arena') && !extras.has('message_bus'),
    );

    process.env.MOCODE_SUBAGENT_ENABLED = 'false';
    const vetoed = getRuntimeDisabledTools(['sub-agent']);
    assert.ok(vetoed.has('sub-agent'), 'env=false 硬否决不得被激活覆盖');
    assert.ok(PLAN_DISABLED_TOOLS.has('add_tool_groups'));
  } finally {
    if (prev.frontend === undefined) delete process.env.MOCODE_FRONTEND_TOOLS_ENABLED;
    else process.env.MOCODE_FRONTEND_TOOLS_ENABLED = prev.frontend;
    if (prev.computer === undefined) delete process.env.MOCODE_COMPUTER_USE_ENABLED;
    else process.env.MOCODE_COMPUTER_USE_ENABLED = prev.computer;
    if (prev.subagent === undefined) delete process.env.MOCODE_SUBAGENT_ENABLED;
    else process.env.MOCODE_SUBAGENT_ENABLED = prev.subagent;
    if (prev.memory === undefined) delete process.env.MEMORY_ENABLED;
    else process.env.MEMORY_ENABLED = prev.memory;
  }
});

test('runAgentCore: add_tool_groups 扩容在下一步生效（整簇与单个工具）', async () => {
  const prevEnvs = {
    frontend: process.env.MOCODE_FRONTEND_TOOLS_ENABLED,
    computer: process.env.MOCODE_COMPUTER_USE_ENABLED,
    subagent: process.env.MOCODE_SUBAGENT_ENABLED,
    memory: process.env.MEMORY_ENABLED,
  };
  delete process.env.MOCODE_FRONTEND_TOOLS_ENABLED;
  delete process.env.MOCODE_COMPUTER_USE_ENABLED;
  delete process.env.MOCODE_SUBAGENT_ENABLED;
  process.env.MEMORY_ENABLED = 'false';

  const requests: Array<{ tools?: Array<{ function: { name: string } }> }> = [];
  let call = 0;
  __setChatCreateImpl(async (body) => {
    requests.push(body as never);
    call++;
    if (call === 1) {
      return sseStream({
        id: 'expand-1',
        name: 'add_tool_groups',
        arguments: JSON.stringify({
          groups: ['subagent', 'extras'],
          tools: ['browser'],
          reason: 'need delegation, extras and browser',
        }),
      });
    }
    return sseStream(undefined, 'done');
  });

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const result = await runAgentCore({
      history,
      userInput: 'expand tools',
      maxSteps: 2,
      contextState: createContextState(),
      runtimeContext: { ...defaultAgentRuntimeContext, getAgentMode: () => 'auto' as const },
      hooks: {},
    });
    assert.equal(result.completed, true);
    assert.equal(requests.length, 2);
    const first = requests[0].tools?.map((tool) => tool.function.name) ?? [];
    for (const name of [
      'browser',
      'screenshot',
      'computer',
      'run_flow',
      'sub-agent',
      'memory',
      'session_search',
      'dev_server',
      'render_ui',
      'arena',
      'message_bus',
    ]) {
      assert.ok(!first.includes(name), `默认工具面不应包含 ${name}`);
    }
    assert.ok(first.includes('add_tool_groups'), 'add_tool_groups 必须默认暴露');
    const second = requests[1].tools?.map((tool) => tool.function.name) ?? [];
    assert.ok(second.includes('sub-agent'), '整簇扩容应包含 sub-agent');
    assert.ok(second.includes('browser'), '单个工具扩容应包含 browser');
    assert.ok(
      second.includes('dev_server') &&
        second.includes('render_ui') &&
        second.includes('arena') &&
        second.includes('message_bus'),
      'extras 整簇扩容应包含全部成员',
    );
    assert.ok(!second.includes('memory'), 'MEMORY_ENABLED=false 时 memory 不可加载');
    assert.ok(!second.includes('screenshot'), '未激活的同簇成员不应被带出');
    assert.ok(!second.includes('computer'), '未激活的 computer 不应被带出');

    const toolMessage = history.find((message) => message.role === 'tool');
    assert.ok(toolMessage && String(toolMessage.content).includes('Added on-demand tools'));
  } finally {
    __setChatCreateImpl(null);
    if (prevEnvs.frontend === undefined) delete process.env.MOCODE_FRONTEND_TOOLS_ENABLED;
    else process.env.MOCODE_FRONTEND_TOOLS_ENABLED = prevEnvs.frontend;
    if (prevEnvs.computer === undefined) delete process.env.MOCODE_COMPUTER_USE_ENABLED;
    else process.env.MOCODE_COMPUTER_USE_ENABLED = prevEnvs.computer;
    if (prevEnvs.subagent === undefined) delete process.env.MOCODE_SUBAGENT_ENABLED;
    else process.env.MOCODE_SUBAGENT_ENABLED = prevEnvs.subagent;
    if (prevEnvs.memory === undefined) delete process.env.MEMORY_ENABLED;
    else process.env.MEMORY_ENABLED = prevEnvs.memory;
  }
});
