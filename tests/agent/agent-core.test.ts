/**
 * runAgentCore 最小集成测试:用 __setChatCreateImpl 把 chat() 的 OpenAI create 桩掉,
 * 驱动完整的「流式 → tool_call → 执行 → 回灌 → 再流式 → 文本收尾」循环。
 *
 * 目的不是测模型质量,而是给后续拆分 runAgentCore(core.ts 940 行巨型函数)提供
 * 行为安全网:拆分前后,history 结构、hooks 触发顺序、最终文本必须字节级一致。
 *
 * 关键设计:
 *  - mock 的 SSE chunk 形状必须对齐 src/llm/index.ts chatOnce() 的解析逻辑
 *    (choices[0].delta.content / .tool_calls[].function.{name,arguments},usage 在末尾 chunk)。
 *  - 工具选 read_file:risk=safe,checkPermission 直接放行,不触发权限弹窗。
 *  - 沙箱根用临时目录并自带 fixture(--test-isolation=none 下与其它测试共享进程,
 *    sandbox.test.ts 会改全局根,故必须自带根且不依赖项目文件);after 恢复 null。
 *  - hooks 全部注入为记录器,验证执行顺序。
 */

import test from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentCore, type AgentHooks } from '../../src/agent/core.js';
import { defaultAgentRuntimeContext } from '../../src/agent/runtime-context.js';
import { __setChatCreateImpl, type ChatClientOverrides, type ChatMessage } from '../../src/llm/index.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';
import { ToolPolicyController } from '../../src/tools/policy.js';
import { defaultToolRuntime } from '../../src/tools/registry.js';
import { unregisteredToolOutcome } from '../../src/agent/tool-helpers.js';
import { buildBasePrompt, config } from '../../src/config/index.js';
import { t } from '../../src/i18n/index.js';
import { createRuntime } from '../../src/runtime/index.js';
import type { AgentTraceEvent } from '../../src/session/trace.js';
import type { Tool } from '../../src/tools/types.js';
// 装配官方默认工具包(提供本测试真执行的 read_file):registry 不再顶层 import builtins,须显式装配。
import '../../src/tools/builtins/index.js';

/** 构造一个符合 chatOnce() 解析预期的异步 SSE chunk 流。 */
function sseStream(
  chunks: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    usage?: {
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
    };
  }>,
): AsyncIterable<unknown> {
  return (async function* () {
    for (const chunk of chunks) {
      yield { choices: chunk.delta ? [{ delta: chunk.delta }] : [], ...(chunk.usage ? { usage: chunk.usage } : {}) };
    }
  })();
}

test('runAgentCore: 单 tool_call → 文本回复,history 与 hooks 字节级可复现', async () => {
  // 自带沙箱根 + fixture:--experimental-test-isolation=none 下所有测试共享进程,
  // sandbox.test.ts 会把全局沙箱根改到它的临时目录,故本测试必须自带根、
  // 不依赖项目根的 package.json。
  const root = mkdtempSync(join(tmpdir(), 'mocode-agent-core-test-'));
  writeFileSync(join(root, 'fixture.txt'), 'mocode-fixture-content', 'utf8');
  const prevRoot = setSandboxRoot(root);

  let createCallCount = 0;

  // 第一次 chat:模型要求 read_file fixture.txt;第二次:返回纯文本 "done"。
  __setChatCreateImpl(async () => {
    createCallCount++;
    if (createCallCount === 1) {
      return sseStream([
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call-1',
                function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
              },
            ],
          },
        },
        { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } },
      ]);
    }
    return sseStream([
      { delta: { content: 'done' } },
      { usage: { prompt_tokens: 200, completion_tokens: 5, total_tokens: 205 } },
    ]);
  });

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const events: string[] = [];
    const hooks: AgentHooks = {
      onStepStart: () => events.push('step_start'),
      onToolCall: (name) => events.push(`tool_call:${name}`),
      onToolHeader: (tc) => events.push(`tool_header:${tc.name}`),
      onToolStart: (name) => events.push(`tool_start:${name}`),
      onToolResult: (tc, output) => events.push(`tool_result:${tc.name}:${output.length > 0 ? 'ok' : 'empty'}`),
      onToolDone: () => events.push('tool_done'),
      onToolBatchEnd: () => events.push('batch_end'),
      onChatDone: () => events.push('chat_done'),
      onText: (delta) => events.push(`text:${delta}`),
      onTextEnd: () => events.push('text_end'),
      onDone: () => events.push('done'),
    };

    const result = await runAgentCore({
      history,
      userInput: 'hi',
      hooks,
      toolPolicy: new ToolPolicyController({ id: 'core-read-fixture', maxExpansions: 0 }),
      // 禁用真实权限弹窗;read_file 是 safe 不会走到,但显式传一个更稳。
      permissionPrompt: () => Promise.resolve({ action: 'cancelled' }),
    });

    // ── 结果断言 ──
    assert.equal(result.completed, true, '应正常完成');
    assert.equal(result.terminationReason, 'completed');
    assert.equal(result.finalText, 'done');
    assert.equal(result.usage?.totalTokens, 315, '两步 usage 应累加');

    // ── history 结构断言:[system, user, assistant(tool_call), tool, assistant(text)] ──
    assert.equal(history.length, 5, `history 应 5 条,实际 ${history.length}`);
    assert.equal(history[0].role, 'system');
    assert.equal(history[1].role, 'user');
    assert.equal((history[1] as { content?: string }).content, 'hi');

    assert.equal(history[2].role, 'assistant');
    const assistantMsg = history[2] as { tool_calls?: Array<{ function: { name: string; arguments: string } }> };
    assert.equal(assistantMsg.tool_calls?.[0]?.function.name, 'read_file');

    assert.equal(history[3].role, 'tool');
    const toolMsg = history[3] as { content?: string; tool_call_id?: string };
    assert.equal(toolMsg.tool_call_id, 'call-1');
    assert.ok(toolMsg.content?.includes('mocode-fixture-content'), '工具结果应含 fixture.txt 内容');

    assert.equal(history[4].role, 'assistant');
    assert.equal((history[4] as { content?: string }).content, 'done');

    // 模型漏写开场时，UI 先按实际参数说明动作，随后才显示工具状态并执行。
    assert.equal(history[2].content, null, '兜底开场不写进模型历史');
    const expectedSequence = [
      'step_start',
      `text:${t('agent.openingRead', { file: '"fixture.txt"' })}`,
      'text_end',
      'tool_call:read_file',
      'chat_done',
      'tool_header:read_file',
      'tool_start:read_file',
      'tool_result:read_file:ok',
      'tool_done',
      'batch_end',
      'step_start',
      'text:done',
      'chat_done',
      'text_end',
      'done',
    ];
    assert.deepEqual(events, expectedSequence, `hooks 顺序不一致:\n实际: ${JSON.stringify(events)}`);
  } finally {
    __setChatCreateImpl(null);
    setSandboxRoot(prevRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('runAgentCore: 工具名先到时完整开场仍显示在工具状态之前', async () => {
  // 回归:部分 OpenAI 兼容网关把 content 与 tool_calls delta 交错下发(正文流到一半先到
  // 工具名,剩余 content 随后补完)。onTextEnd 不能在工具名到达时就发,否则 TUI 会在
  // 词中间硬换行并封死 markdown 段(「d / ispatcher」断词 bug);它只能在整个流结束后、
  // onToolHeader 之前触发一次。
  const root = mkdtempSync(join(tmpdir(), 'mocode-agent-interleave-test-'));
  writeFileSync(join(root, 'fixture.txt'), 'mocode-fixture-content', 'utf8');
  const prevRoot = setSandboxRoot(root);

  let createCallCount = 0;
  __setChatCreateImpl(async () => {
    createCallCount++;
    if (createCallCount === 1) {
      return sseStream([
        {
          delta: {
            tool_calls: [{ index: 0, id: 'call-1', function: { name: 'read_file', arguments: '' } }],
          },
        },
        { delta: { content: '继续通读：d' } },
        { delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"fixture.txt"}' } }] } },
        { delta: { content: 'ispatcher 的执行段' } },
        { usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 } },
      ]);
    }
    return sseStream([
      { delta: { content: 'done' } },
      { usage: { prompt_tokens: 200, completion_tokens: 5, total_tokens: 205 } },
    ]);
  });

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const events: string[] = [];
    const hooks: AgentHooks = {
      onToolCall: (name) => events.push(`tool_call:${name}`),
      onToolHeader: (tc) => events.push(`tool_header:${tc.name}`),
      onText: (delta) => events.push(`text:${delta}`),
      onTextEnd: () => events.push('text_end'),
      onDone: () => events.push('done'),
    };

    const result = await runAgentCore({
      history,
      userInput: 'hi',
      hooks,
      toolPolicy: new ToolPolicyController({ id: 'interleave-fixture', maxExpansions: 0 }),
      permissionPrompt: () => Promise.resolve({ action: 'cancelled' }),
    });

    assert.equal(result.completed, true);
    // 第一段 content 必须完整(两段 content 都在工具前后到达,history 不被工具名切断):
    const firstAssistant = history[2] as { role?: string; content?: string };
    assert.equal(firstAssistant.role, 'assistant');
    assert.equal(firstAssistant.content, '继续通读：dispatcher 的执行段');

    // 关键时序:工具名到达时不发 text_end;text_end 只在流末、tool_header 之前出现一次,
    // 且两段 content 的 text 事件都在它之前。
    const firstStep = events.slice(0, events.indexOf('tool_header:read_file') + 1);
    assert.deepEqual(
      firstStep,
      ['text:继续通读：d', 'text:ispatcher 的执行段', 'text_end', 'tool_call:read_file', 'tool_header:read_file'],
      `交错分片下 text_end 应只在流末触发:\n实际: ${JSON.stringify(firstStep)}`,
    );
    assert.equal(events.filter((e) => e === 'text_end').length, 2, '两次 chat 各一个 text_end');
  } finally {
    __setChatCreateImpl(null);
    setSandboxRoot(prevRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('runAgentCore: 无工具直接文本回复', async () => {
  __setChatCreateImpl(async () =>
    sseStream([
      { delta: { content: 'hello' } },
      { usage: { prompt_tokens: 50, completion_tokens: 2, total_tokens: 52 } },
    ]),
  );

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const events: string[] = [];
    const result = await runAgentCore({
      history,
      userInput: 'hi',
      hooks: {
        onText: (d) => events.push(`text:${d}`),
        onDone: () => events.push('done'),
      },
    });

    assert.equal(result.completed, true);
    assert.equal(result.finalText, 'hello');
    assert.equal(history.length, 3); // system + user + assistant
    assert.deepEqual(events, ['text:hello', 'done']);
  } finally {
    __setChatCreateImpl(null);
  }
});

test('runAgentCore: abort 在第一步前还原 history', async () => {
  const controller = new AbortController();
  controller.abort(); // 立即中止

  __setChatCreateImpl(async () => {
    throw new Error('不应被调用:signal 已中止');
  });

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const result = await runAgentCore({
      history,
      userInput: 'hi',
      signal: controller.signal,
      hooks: {},
    });

    assert.equal(result.completed, false);
    assert.equal(result.terminationReason, 'aborted');
    assert.equal(result.finalText, null);
    // abort 还原:history 应只剩 system + user(循环顶的 signal.aborted 检查触发 abortRestore)
    assert.equal(history.length, 2);
    assert.equal(history[0].role, 'system');
    assert.equal(history[1].role, 'user');
  } finally {
    __setChatCreateImpl(null);
  }
});

test('runAgentCore: 自定义 runtimeContext 生效(参数化可用,非仅绑定全局单例)', async () => {
  // 注入一个自定义 context:覆盖 getCurrentSessionId(进 trace sessionId)与
  // getActiveModel(进 model_start trace / chat model 字段)。其余成员沿用全局默认。
  // 验证 runAgentCore 确实经 ctx 读取这两个值,而非直读模块级单例。
  __setChatCreateImpl(async () =>
    sseStream([{ delta: { content: 'ok' } }, { usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }]),
  );

  const traceEvents: Array<{ sessionId: string; type: string; data: Record<string, unknown> }> = [];

  try {
    const { defaultAgentRuntimeContext } = await import('../../src/agent/runtime-context.js');
    const customCtx = {
      ...defaultAgentRuntimeContext,
      getCurrentSessionId: () => 'custom-session-xyz',
      getActiveModel: () => 'custom-model-abc',
    };

    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const result = await runAgentCore({
      history,
      userInput: 'hi',
      hooks: {},
      runtimeContext: customCtx,
      onTraceEvent: (e) => traceEvents.push({ sessionId: e.sessionId, type: e.type, data: e.data }),
    });

    assert.equal(result.completed, true);
    assert.equal(result.finalText, 'ok');

    // 所有 trace 事件的 sessionId 必须来自自定义 context,而非全局 getCurrentSessionId()
    assert.ok(traceEvents.length > 0, '应有 trace 事件');
    for (const e of traceEvents) {
      assert.equal(e.sessionId, 'custom-session-xyz', `trace 事件 ${e.type} 的 sessionId 应来自自定义 context`);
    }
    // model_start 事件的 model 字段必须来自自定义 getActiveModel()
    const modelStart = traceEvents.find((e) => e.type === 'model_start');
    assert.ok(modelStart, '应有 model_start 事件');
    assert.equal(modelStart.data.model, 'custom-model-abc', 'model_start.model 应来自自定义 context');
  } finally {
    __setChatCreateImpl(null);
  }
});

interface CapturedAgentRequest {
  tools?: Array<{ function: { name: string } }>;
}

function capturedToolNames(request: CapturedAgentRequest): string[] {
  return request.tools?.map((tool) => tool.function.name) ?? [];
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test('runAgentCore: add_tool_groups 单独形成 step 屏障，新增 schema 只在下一 step 出现', async () => {
  const previousPolicyMode = process.env.MOCODE_TOOL_POLICY;
  delete process.env.MOCODE_TOOL_POLICY;
  // browser-debug 带 gateEnv，宿主环境可能把它关掉；显式开启，让扩容目标确定可路由。
  const previousFrontend = process.env.MOCODE_FRONTEND_TOOLS_ENABLED;
  process.env.MOCODE_FRONTEND_TOOLS_ENABLED = 'true';
  const requests: CapturedAgentRequest[] = [];
  let call = 0;
  __setChatCreateImpl(async (body) => {
    requests.push(body as unknown as CapturedAgentRequest);
    call++;
    if (call === 1) {
      return sseStream([
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'expand-1',
                function: {
                  name: 'add_tool_groups',
                  arguments: '{"groups":["browser-debug"],"reason":"need DOM debug"}',
                },
              },
            ],
          },
        },
      ]);
    }
    return sseStream([{ delta: { content: 'expanded done' } }]);
  });

  const policy = new ToolPolicyController({ id: 'core-expand', maxExpansions: 2 });
  const outcomes: Array<{ tool: string; status: string; code: string }> = [];
  const traces: Array<{ type: string; data: Record<string, unknown> }> = [];
  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const result = await runAgentCore({
      history,
      userInput: 'implement this',
      hooks: {},
      maxSteps: 2,
      toolPolicy: policy,
      runtimeContext: { ...defaultAgentRuntimeContext, getAgentMode: () => 'auto' as const },
      onToolOutcome: (tool, _args, outcome) => outcomes.push({ tool, status: outcome.status, code: outcome.code }),
      onTraceEvent: (event) => traces.push({ type: event.type, data: event.data }),
    });

    assert.equal(result.completed, true);
    assert.equal(result.finalText, 'expanded done');
    assert.equal(requests.length, 2);
    const firstNames = capturedToolNames(requests[0]);
    const secondNames = capturedToolNames(requests[1]);
    assert.ok(firstNames.includes('add_tool_groups'));
    // 扩容目标用非常驻组:workspace-write 现在每轮常驻,用它验证不了"下一 step 才生效"。
    // browser 属 browser-debug(本次扩容的簇);dev_server 已拆到无 gate 的 background-exec,
    // 但 browser-debug 蕴含 background-exec(profiles.ts TOOL_ROUTE_IMPLICATIONS),故扩容后
    // 两者都必须在位——否则"调试本地页面"会拿到浏览器却没有起服务的能力。
    assert.ok(!firstNames.includes('browser') && !firstNames.includes('dev_server'));
    assert.ok(secondNames.includes('browser') && secondNames.includes('dev_server'));
    assert.deepEqual(outcomes, [{ tool: 'add_tool_groups', status: 'success', code: 'OK' }]);
    assert.equal(policy.snapshot(false).version, 2);

    assert.equal(history.length, 5);
    const toolResult = history[3] as { role: string; tool_call_id?: string; content?: string };
    assert.equal(toolResult.role, 'tool');
    assert.equal(toolResult.tool_call_id, 'expand-1');
    assert.match(toolResult.content ?? '', /next model step/);

    const expansionTrace = traces.find((event) => event.type === 'tool_route_expand');
    assert.ok(expansionTrace);
    assert.equal(expansionTrace.data.fromVersion, 1);
    assert.equal(expansionTrace.data.toVersion, 2);
    assert.deepEqual(expansionTrace.data.addedGroups, ['browser-debug']);
  } finally {
    __setChatCreateImpl(null);
    restoreEnv('MOCODE_TOOL_POLICY', previousPolicyMode);
    restoreEnv('MOCODE_FRONTEND_TOOLS_ENABLED', previousFrontend);
  }
});

test('runAgentCore: add_tool_groups 与写/执行工具同批时仅跳过写调用，只读与扩容照常执行', async () => {
  // 部分执行语义:单个违规调用不再让整批陪葬。plan_update(写/串行)被配对拒绝并提示
  // 下一 step 重试,read_file 本 step 照常执行,扩容照常应用并在下一 step 生效。
  // 混批形态取自真实事故:模型把 plan_update + add_tool_groups + read_file 塞进同一条消息。
  for (const pipeline of ['legacy', 'staged'] as const) {
    const root = mkdtempSync(join(tmpdir(), `mocode-agent-mixed-expand-${pipeline}-`));
    writeFileSync(join(root, 'fixture.txt'), 'mixed-batch-content', 'utf8');
    const previousRoot = setSandboxRoot(root);
    const previousPolicyMode = process.env.MOCODE_TOOL_POLICY;
    delete process.env.MOCODE_TOOL_POLICY;
    const previousFrontend = process.env.MOCODE_FRONTEND_TOOLS_ENABLED;
    process.env.MOCODE_FRONTEND_TOOLS_ENABLED = 'true';
    const requests: CapturedAgentRequest[] = [];
    let call = 0;
    __setChatCreateImpl(async (body) => {
      requests.push(body as unknown as CapturedAgentRequest);
      call++;
      if (call === 1) {
        return sseStream([
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'mixed-plan',
                  function: { name: 'plan_update', arguments: '{"title":"t","steps":[]}' },
                },
                {
                  index: 1,
                  id: 'mixed-expand',
                  function: {
                    name: 'add_tool_groups',
                    arguments: '{"groups":["browser-debug"],"reason":"need DOM debug"}',
                  },
                },
                {
                  index: 2,
                  id: 'mixed-read',
                  function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
                },
              ],
            },
          },
        ]);
      }
      return sseStream([{ delta: { content: 'mixed handled' } }]);
    });

    const policy = new ToolPolicyController({ id: `core-mixed-${pipeline}` });
    const started: string[] = [];
    const outcomes: Array<{ tool: string; status: string; code: string }> = [];
    try {
      const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
      const result = await runAgentCore({
        history,
        userInput: 'plan, expand, then read',
        maxSteps: 2,
        pipeline,
        toolPolicy: policy,
        runtimeContext: { ...defaultAgentRuntimeContext, getAgentMode: () => 'auto' as const },
        hooks: { onToolStart: (name) => started.push(name) },
        onToolOutcome: (tool, _args, outcome) => outcomes.push({ tool, status: outcome.status, code: outcome.code }),
      });

      assert.equal(result.completed, true, `[${pipeline}] 应正常完成`);
      assert.equal(result.finalText, 'mixed handled');
      assert.deepEqual(started, ['read_file'], `[${pipeline}] 只读调用应启动，写/串行调用不得启动`);
      assert.deepEqual(
        outcomes,
        [
          { tool: 'plan_update', status: 'denied', code: 'TOOL_DISABLED' },
          { tool: 'add_tool_groups', status: 'success', code: 'OK' },
          { tool: 'read_file', status: 'success', code: 'OK' },
        ],
        `[${pipeline}] 写调用被配对拒绝，扩容与只读照常成功`,
      );
      assert.equal(policy.snapshot(false).version, 2, `[${pipeline}] 扩容应升版本`);
      assert.ok(policy.snapshot(false).allowedNames.has('browser'), `[${pipeline}] browser 应已入 allow-list`);

      // history:[system, user, assistant(3 calls), tool(denied plan), tool(expand), tool(read), assistant(text)]
      assert.equal(history.length, 7, `[${pipeline}] history 应 7 条`);
      const assistant = history[2] as { tool_calls?: Array<{ id: string }> };
      assert.deepEqual(
        assistant.tool_calls?.map((toolCall) => toolCall.id),
        ['mixed-plan', 'mixed-expand', 'mixed-read'],
      );
      const planResult = history[3] as { role: string; tool_call_id?: string; content?: string };
      assert.equal(planResult.role, 'tool');
      assert.equal(planResult.tool_call_id, 'mixed-plan');
      assert.match(planResult.content ?? '', /不能与写\/执行工具/, `[${pipeline}] 写调用应收到跳过说明`);
      const expandResult = history[4] as { role: string; tool_call_id?: string; content?: string };
      assert.equal(expandResult.tool_call_id, 'mixed-expand');
      assert.match(expandResult.content ?? '', /next model step/);
      const readResult = history[5] as { role: string; tool_call_id?: string; content?: string };
      assert.equal(readResult.tool_call_id, 'mixed-read');
      assert.match(readResult.content ?? '', /mixed-batch-content/, `[${pipeline}] 只读结果应含文件内容`);

      // 新增 schema 下一 step 才出现,本 step 的请求里没有 browser。
      assert.ok(!capturedToolNames(requests[0]).includes('browser'), `[${pipeline}] 本 step 不暴露 browser`);
      assert.ok(capturedToolNames(requests[1]).includes('browser'), `[${pipeline}] browser 下一 step 可用`);
    } finally {
      __setChatCreateImpl(null);
      setSandboxRoot(previousRoot);
      restoreEnv('MOCODE_TOOL_POLICY', previousPolicyMode);
      restoreEnv('MOCODE_FRONTEND_TOOLS_ENABLED', previousFrontend);
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('runAgentCore: add_tool_groups 与只读工具同批 → 只读本 step 执行、扩容下一 step 生效', async () => {
  for (const pipeline of ['legacy', 'staged'] as const) {
    const root = mkdtempSync(join(tmpdir(), `mocode-agent-readonly-expand-${pipeline}-`));
    writeFileSync(join(root, 'fixture.txt'), 'readonly-batch-content', 'utf8');
    const previousRoot = setSandboxRoot(root);
    const previousPolicyMode = process.env.MOCODE_TOOL_POLICY;
    delete process.env.MOCODE_TOOL_POLICY;
    const previousFrontend = process.env.MOCODE_FRONTEND_TOOLS_ENABLED;
    process.env.MOCODE_FRONTEND_TOOLS_ENABLED = 'true';
    const requests: CapturedAgentRequest[] = [];
    let call = 0;
    __setChatCreateImpl(async (body) => {
      requests.push(body as unknown as CapturedAgentRequest);
      call++;
      if (call === 1) {
        return sseStream([
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'batched-read',
                  function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
                },
                {
                  index: 1,
                  id: 'batched-expand',
                  function: {
                    name: 'add_tool_groups',
                    arguments: '{"groups":["browser-debug"],"reason":"need DOM debug next"}',
                  },
                },
              ],
            },
          },
        ]);
      }
      return sseStream([{ delta: { content: 'readonly expand handled' } }]);
    });

    const policy = new ToolPolicyController({ id: `core-readonly-expand-${pipeline}` });
    const started: string[] = [];
    const outcomes: Array<{ tool: string; status: string; code: string }> = [];
    try {
      const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
      const result = await runAgentCore({
        history,
        userInput: 'read and arm browser',
        maxSteps: 2,
        pipeline,
        toolPolicy: policy,
        runtimeContext: { ...defaultAgentRuntimeContext, getAgentMode: () => 'auto' as const },
        hooks: { onToolStart: (name) => started.push(name) },
        onToolOutcome: (tool, _args, outcome) => outcomes.push({ tool, status: outcome.status, code: outcome.code }),
      });

      assert.equal(result.completed, true, `[${pipeline}] 应正常完成`);
      assert.equal(result.finalText, 'readonly expand handled');
      // 只读批真的启动并执行(不是被屏障拒绝)。
      assert.deepEqual(started, ['read_file'], `[${pipeline}] read_file 应在本 step 启动`);
      assert.deepEqual(
        outcomes,
        [
          { tool: 'read_file', status: 'success', code: 'OK' },
          { tool: 'add_tool_groups', status: 'success', code: 'OK' },
        ],
        `[${pipeline}] 只读与扩容都应成功`,
      );
      assert.equal(policy.snapshot(false).version, 2, `[${pipeline}] 扩容应升版本`);

      // history:[system, user, assistant(2 calls), tool(read), tool(expand), assistant(text)]
      assert.equal(history.length, 6, `[${pipeline}] history 应 6 条`);
      const readResult = history[3] as { role: string; tool_call_id?: string; content?: string };
      assert.equal(readResult.role, 'tool');
      assert.equal(readResult.tool_call_id, 'batched-read');
      assert.match(readResult.content ?? '', /readonly-batch-content/, `[${pipeline}] 只读结果应含文件内容`);
      const expandResult = history[4] as { role: string; tool_call_id?: string; content?: string };
      assert.equal(expandResult.tool_call_id, 'batched-expand');
      assert.match(expandResult.content ?? '', /next model step/);

      // 新增 schema 下一 step 才出现,本 step 的请求里没有 browser/dev_server。
      assert.ok(!capturedToolNames(requests[0]).includes('browser'));
      assert.ok(
        capturedToolNames(requests[1]).includes('browser') && capturedToolNames(requests[1]).includes('dev_server'),
        `[${pipeline}] browser 与蕴含的 dev_server 应在下一 step 可用`,
      );
    } finally {
      __setChatCreateImpl(null);
      setSandboxRoot(previousRoot);
      restoreEnv('MOCODE_TOOL_POLICY', previousPolicyMode);
      restoreEnv('MOCODE_FRONTEND_TOOLS_ENABLED', previousFrontend);
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('runAgentCore: add_tool_groups 排在只读工具之前时,结果仍按声明序回灌不中断', async () => {
  // 回归:模型把 add_tool_groups 放在同批第一个(真实事故形态)。旧实现按执行序发布
  // tool_result(只读先、扩容后),而 history 批校验按 assistant 声明序逐位配对 id,
  // 必然 id 错位抛错回滚、整轮中断。修复后发布必须按 provider 原序交错。
  for (const pipeline of ['legacy', 'staged'] as const) {
    const root = mkdtempSync(join(tmpdir(), `mocode-agent-expand-first-${pipeline}-`));
    writeFileSync(join(root, 'fixture.txt'), 'expand-first-content', 'utf8');
    const previousRoot = setSandboxRoot(root);
    const previousPolicyMode = process.env.MOCODE_TOOL_POLICY;
    delete process.env.MOCODE_TOOL_POLICY;
    const previousFrontend = process.env.MOCODE_FRONTEND_TOOLS_ENABLED;
    process.env.MOCODE_FRONTEND_TOOLS_ENABLED = 'true';
    const requests: CapturedAgentRequest[] = [];
    let call = 0;
    __setChatCreateImpl(async (body) => {
      requests.push(body as unknown as CapturedAgentRequest);
      call++;
      if (call === 1) {
        return sseStream([
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'expand-first-control',
                  function: {
                    name: 'add_tool_groups',
                    arguments: '{"groups":["browser-debug"],"reason":"need DOM debug next"}',
                  },
                },
                {
                  index: 1,
                  id: 'expand-first-read',
                  function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
                },
              ],
            },
          },
        ]);
      }
      return sseStream([{ delta: { content: 'expand first handled' } }]);
    });

    const policy = new ToolPolicyController({ id: `core-expand-first-${pipeline}` });
    const outcomes: Array<{ tool: string; status: string; code: string }> = [];
    try {
      const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
      const result = await runAgentCore({
        history,
        userInput: 'expand then read',
        hooks: {},
        maxSteps: 2,
        pipeline,
        toolPolicy: policy,
        runtimeContext: { ...defaultAgentRuntimeContext, getAgentMode: () => 'auto' as const },
        onToolOutcome: (tool, _args, outcome) => outcomes.push({ tool, status: outcome.status, code: outcome.code }),
      });

      assert.equal(result.completed, true, `[${pipeline}] 应正常完成(不得因 id 错位中断)`);
      assert.equal(result.finalText, 'expand first handled');
      assert.deepEqual(
        outcomes,
        [
          { tool: 'add_tool_groups', status: 'success', code: 'OK' },
          { tool: 'read_file', status: 'success', code: 'OK' },
        ],
        `[${pipeline}] 扩容与只读都应成功,发布按声明序`,
      );
      assert.equal(policy.snapshot(false).version, 2, `[${pipeline}] 扩容应升版本`);

      // history:[system, user, assistant(2 calls), tool(expand), tool(read), assistant(text)]
      // tool_result 必须与 assistant tool_calls 逐位配对(id 一一对应),这是本次修复的核心断言。
      assert.equal(history.length, 6, `[${pipeline}] history 应 6 条`);
      const expandResult = history[3] as { role: string; tool_call_id?: string; content?: string };
      assert.equal(expandResult.role, 'tool');
      assert.equal(expandResult.tool_call_id, 'expand-first-control');
      assert.match(expandResult.content ?? '', /next model step/);
      const readResult = history[4] as { role: string; tool_call_id?: string; content?: string };
      assert.equal(readResult.role, 'tool');
      assert.equal(readResult.tool_call_id, 'expand-first-read');
      assert.match(readResult.content ?? '', /expand-first-content/);

      // 新增 schema 下一 step 生效;本 step 请求里没有 browser/dev_server。
      assert.ok(!capturedToolNames(requests[0]).includes('browser'));
      assert.ok(
        capturedToolNames(requests[1]).includes('browser') && capturedToolNames(requests[1]).includes('dev_server'),
        `[${pipeline}] browser 与蕴含的 dev_server 应在下一 step 可用`,
      );
    } finally {
      __setChatCreateImpl(null);
      setSandboxRoot(previousRoot);
      restoreEnv('MOCODE_TOOL_POLICY', previousPolicyMode);
      restoreEnv('MOCODE_FRONTEND_TOOLS_ENABLED', previousFrontend);
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('runAgentCore: runtimeAllowedToolNames 与 schema 同源拒绝伪造调用且不产生副作用', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mocode-agent-policy-deny-'));
  const previousRoot = setSandboxRoot(root);
  const previousPolicyMode = process.env.MOCODE_TOOL_POLICY;
  delete process.env.MOCODE_TOOL_POLICY;
  const requests: CapturedAgentRequest[] = [];
  let call = 0;
  __setChatCreateImpl(async (body) => {
    requests.push(body as unknown as CapturedAgentRequest);
    call++;
    if (call === 1) {
      return sseStream([
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'denied-write',
                function: { name: 'write_file', arguments: '{"path":"blocked.txt","content":"no"}' },
              },
            ],
          },
        },
      ]);
    }
    return sseStream([{ delta: { content: 'deny handled' } }]);
  });

  const policy = new ToolPolicyController({ id: 'core-runtime-deny', groups: ['workspace-write'] });
  const parentAllowed = new Set(policy.snapshot(false).allowedNames);
  parentAllowed.delete('write_file');
  let permissionPrompts = 0;
  const started: string[] = [];
  const traces: Array<{ type: string; data: Record<string, unknown> }> = [];
  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const result = await runAgentCore({
      history,
      userInput: 'write a file',
      maxSteps: 2,
      toolPolicy: policy,
      runtimeAllowedToolNames: parentAllowed,
      runtimeContext: { ...defaultAgentRuntimeContext, getAgentMode: () => 'auto' as const },
      hooks: { onToolStart: (name) => started.push(name) },
      permissionPrompt: async () => {
        permissionPrompts++;
        return { action: 'cancelled' };
      },
      onTraceEvent: (event) => traces.push({ type: event.type, data: event.data }),
    });

    assert.equal(result.completed, true);
    assert.equal(result.finalText, 'deny handled');
    assert.ok(!capturedToolNames(requests[0]).includes('write_file'));
    assert.deepEqual(started, []);
    assert.equal(permissionPrompts, 0);
    assert.equal(existsSync(join(root, 'blocked.txt')), false);

    const resultMessage = history[3] as { role: string; tool_call_id?: string };
    assert.equal(resultMessage.role, 'tool');
    assert.equal(resultMessage.tool_call_id, 'denied-write');
    const deniedTrace = traces.find((event) => event.type === 'tool_call_end' && event.data.tool === 'write_file');
    assert.ok(deniedTrace);
    assert.equal(deniedTrace.data.status, 'denied');
    assert.equal(deniedTrace.data.code, 'TOOL_DISABLED');
  } finally {
    __setChatCreateImpl(null);
    setSandboxRoot(previousRoot);
    restoreEnv('MOCODE_TOOL_POLICY', previousPolicyMode);
    rmSync(root, { recursive: true, force: true });
  }
});

test('runAgentCore: 模型幻觉出的未注册工具名返回 UNKNOWN_TOOL 纠错提示而非 /subagent gate 文案', async () => {
  for (const pipeline of ['legacy', 'staged'] as const) {
    const root = mkdtempSync(join(tmpdir(), `mocode-agent-unregistered-${pipeline}-`));
    const previousRoot = setSandboxRoot(root);
    const previousPolicyMode = process.env.MOCODE_TOOL_POLICY;
    delete process.env.MOCODE_TOOL_POLICY;
    let call = 0;
    __setChatCreateImpl(async () => {
      call++;
      if (call === 1) {
        return sseStream([
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'hallucinated-tool',
                  function: { name: 'runChecked', arguments: '{}' },
                },
              ],
            },
          },
        ]);
      }
      return sseStream([{ delta: { content: 'hallucination handled' } }]);
    });

    const policy = new ToolPolicyController({ id: `core-unregistered-${pipeline}` });
    const traces: Array<{ type: string; data: Record<string, unknown> }> = [];
    try {
      const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
      const result = await runAgentCore({
        history,
        userInput: 'run the thing',
        maxSteps: 2,
        pipeline,
        toolPolicy: policy,
        runtimeContext: { ...defaultAgentRuntimeContext, getAgentMode: () => 'auto' as const },
        hooks: {},
        onTraceEvent: (event) => traces.push({ type: event.type, data: event.data as Record<string, unknown> }),
      });

      assert.equal(result.completed, true, `[${pipeline}] 应正常完成`);
      assert.equal(result.finalText, 'hallucination handled');
      const endTrace = traces.find((event) => event.type === 'tool_call_end' && event.data.tool === 'runChecked');
      assert.ok(endTrace, `[${pipeline}] 应有 runChecked 的 tool_call_end`);
      assert.equal(endTrace.data.status, 'denied');
      assert.equal(endTrace.data.code, 'UNKNOWN_TOOL', `[${pipeline}] 未注册名应报 UNKNOWN_TOOL`);
      // 纠错语义:不再误导用户去开 /subagent;错误正文点名幻觉工具名。
      // (runChecked 与 run_command 编辑距离 4 > 阈值 3,不硬凑候选,允许 noCloseMatch。)
      const resultMessage = history[3] as { role: string; tool_call_id?: string; content?: string };
      assert.equal(resultMessage.role, 'tool');
      assert.equal(resultMessage.tool_call_id, 'hallucinated-tool');
      assert.ok(
        !resultMessage.content?.includes('/subagent'),
        `[${pipeline}] 不得复用 task.disabled 的 /subagent 误导文案`,
      );
      assert.match(resultMessage.content ?? '', /runChecked/, `[${pipeline}] 错误正文应点名未注册的工具名`);
    } finally {
      __setChatCreateImpl(null);
      setSandboxRoot(previousRoot);
      restoreEnv('MOCODE_TOOL_POLICY', previousPolicyMode);
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('unregisteredToolOutcome: 拼写接近的幻觉名给出相近候选,已注册名回落 policy 文案', () => {
  // read_filez 与 read_file 编辑距离 1 → 应给出候选。
  const close = unregisteredToolOutcome('read_filez', defaultToolRuntime);
  assert.equal(close.code, 'UNKNOWN_TOOL');
  assert.ok(close.output.includes('read_file'), '应建议最相近的 read_file');
  assert.ok(!close.output.includes('/subagent'));
  // 完全不像的名字(如 zzzzzzzzzz)不硬凑候选。
  const far = unregisteredToolOutcome('zzzzzzzzzz', defaultToolRuntime);
  assert.equal(far.code, 'UNKNOWN_TOOL');
  assert.ok(!far.output.includes('read_file'), '无相近候选时不应硬凑');
});

test('runAgentCore: inline skill deny 同批生效并统一收窄 schema 与后代 allow-list', async () => {
  const { mkdirSync } = await import('node:fs');
  const { invalidateSkillsCache } = await import('../../src/skills/index.js');
  const { clearSkillActivation } = await import('../../src/skills/activation.js');
  const { registerToolsExtension, clearToolsExtension } = await import('../../src/tools/registry.js');

  const root = mkdtempSync(join(tmpdir(), 'mocode-agent-skill-deny-'));
  const previousDirs = process.env.SKILLS_DIRS;
  const previousMcp = process.env.MOCODE_MCP_ENABLED;
  const extensionSource = 'test-agent-core-skill-effective-list';
  process.env.SKILLS_DIRS = root;
  process.env.MOCODE_MCP_ENABLED = 'true';

  const writeDenySkill = (name: string, disallowedTool: string): void => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      [
        '---',
        `name: ${name}`,
        `description: deny ${disallowedTool} for policy regression`,
        `disallowed-tools: ${disallowedTool}`,
        '---',
        `Follow the ${name} workflow.`,
      ].join('\n'),
      'utf8',
    );
  };
  writeDenySkill('deny-read', 'Read');
  writeDenySkill('deny-web', 'WebFetch');
  invalidateSkillsCache();
  clearSkillActivation();

  let descendantAllowed: string[] | undefined;
  registerToolsExtension(extensionSource, [
    {
      name: 'mcp__capture_effective_allow_list',
      description: 'Capture the effective parent allow-list for a regression test.',
      parameters: { type: 'object', properties: {} },
      capabilities: { effect: 'read', concurrency: 'parallel' },
      async execute(_args, ctx) {
        descendantAllowed = [...(ctx?.allowedToolNames ?? [])];
        return 'captured';
      },
    },
  ]);

  const requests: CapturedAgentRequest[] = [];
  let call = 0;
  __setChatCreateImpl(async (body) => {
    requests.push(body as unknown as CapturedAgentRequest);
    call++;
    if (call === 1) {
      return sseStream([
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'activate-read-deny',
                function: { name: 'use_skill', arguments: '{"name":"deny-read"}' },
              },
              {
                index: 1,
                id: 'activate-web-deny',
                function: { name: 'use_skill', arguments: '{"name":"deny-web"}' },
              },
              {
                index: 2,
                id: 'capture-effective-list',
                function: { name: 'mcp__capture_effective_allow_list', arguments: '{}' },
              },
              {
                index: 3,
                id: 'skill-denied-read',
                function: { name: 'read_file', arguments: '{"path":"blocked.txt"}' },
              },
              {
                index: 4,
                id: 'skill-denied-web',
                function: { name: 'web_fetch', arguments: '{"url":"https://example.invalid"}' },
              },
            ],
          },
        },
      ]);
    }
    return sseStream([{ delta: { content: 'skill deny handled' } }]);
  });

  const started: string[] = [];
  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const policy = new ToolPolicyController({
      id: 'core-skill-effective-list',
      groups: ['mcp'],
      maxExpansions: 0,
    });
    const result = await runAgentCore({
      history,
      userInput: 'load both skills then continue',
      maxSteps: 2,
      toolPolicy: policy,
      runtimeContext: { ...defaultAgentRuntimeContext, getAgentMode: () => 'auto' as const },
      hooks: { onToolStart: (name) => started.push(name) },
    });

    assert.equal(result.completed, true);
    assert.equal(result.finalText, 'skill deny handled');
    assert.ok(capturedToolNames(requests[0]).includes('read_file'));
    assert.ok(capturedToolNames(requests[0]).includes('web_fetch'));
    assert.ok(!capturedToolNames(requests[1]).includes('read_file'));
    assert.ok(!capturedToolNames(requests[1]).includes('web_fetch'));
    assert.ok(descendantAllowed);
    assert.ok(!descendantAllowed.includes('read_file'));
    assert.ok(!descendantAllowed.includes('web_fetch'));
    assert.deepEqual(started, ['use_skill', 'use_skill', 'mcp__capture_effective_allow_list']);

    const toolResults = history.filter(
      (message): message is ChatMessage & { role: 'tool'; tool_call_id: string; content: string } =>
        message.role === 'tool',
    );
    for (const id of ['skill-denied-read', 'skill-denied-web']) {
      const denied = toolResults.find((message) => message.tool_call_id === id);
      assert.ok(denied, `${id} 应有配对 tool result`);
      assert.ok(denied.content.length > 0, `${id} 的拒绝结果不应为空`);
    }
  } finally {
    __setChatCreateImpl(null);
    clearToolsExtension(extensionSource);
    clearSkillActivation();
    if (previousDirs === undefined) delete process.env.SKILLS_DIRS;
    else process.env.SKILLS_DIRS = previousDirs;
    if (previousMcp === undefined) delete process.env.MOCODE_MCP_ENABLED;
    else process.env.MOCODE_MCP_ENABLED = previousMcp;
    invalidateSkillsCache();
    rmSync(root, { recursive: true, force: true });
  }
});

test('runAgentCore: max_steps 只在完整工具批次后终止并调用 onDone', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mocode-agent-max-steps-'));
  writeFileSync(join(root, 'fixture.txt'), 'complete-batch', 'utf8');
  const previousRoot = setSandboxRoot(root);
  __setChatCreateImpl(async () =>
    sseStream([
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: 'max-step-read',
              function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
            },
          ],
        },
      },
    ]),
  );

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const events: string[] = [];
    const result = await runAgentCore({
      history,
      userInput: 'read once',
      maxSteps: 1,
      toolPolicy: new ToolPolicyController({ id: 'core-max-steps', maxExpansions: 0 }),
      hooks: {
        onToolBatchEnd: () => events.push('batch_end'),
        onMaxSteps: () => events.push('max_steps'),
        onDone: () => events.push('done'),
      },
    });

    assert.equal(result.completed, false);
    assert.equal(result.terminationReason, 'max_steps');
    assert.equal(result.finalText, null);
    assert.deepEqual(events, ['batch_end', 'max_steps', 'done']);
    assert.equal(history.length, 4);
    assert.equal(history[2].role, 'assistant');
    assert.equal(history[3].role, 'tool');
    assert.equal((history[3] as { tool_call_id?: string }).tool_call_id, 'max-step-read');
  } finally {
    __setChatCreateImpl(null);
    setSandboxRoot(previousRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('runAgentCore: 空模型回复保持 completed 与 onNoReply 语义', async () => {
  __setChatCreateImpl(async () => sseStream([]));

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const events: string[] = [];
    const result = await runAgentCore({
      history,
      userInput: 'say nothing',
      hooks: {
        onChatDone: () => events.push('chat_done'),
        onNoReply: () => events.push('no_reply'),
        onDone: () => events.push('done'),
      },
    });

    assert.equal(result.completed, true);
    assert.equal(result.terminationReason, 'completed');
    assert.equal(result.finalText, null);
    assert.deepEqual(events, ['chat_done', 'no_reply', 'done']);
    assert.equal(history.length, 3);
    assert.equal(history[2].role, 'assistant');
    // 落盘形状必须是 "" 而不是 null:无 tool_calls 的 assistant 带 content:null 会被严格
    // OpenAI 兼容网关整请求拒(实测 speedbear "messages[N].content 不能为 null"),而它一旦
    // 进 history 就每轮重发 → 整个会话永久 400,换会话同模型却正常。见 src/llm/message-shape.ts。
    // 注意:返回值语义(terminationReason=completed / finalText=null / onNoReply)不变。
    assert.equal((history[2] as { content?: string | null }).content, '');
  } finally {
    __setChatCreateImpl(null);
  }
});

test('runAgentCore: model stream 中止会丢弃半步内容并恢复到 turn 初始快照', async () => {
  const controller = new AbortController();
  __setChatCreateImpl(async () =>
    (async function* () {
      yield { choices: [{ delta: { content: 'partial' } }] };
      controller.abort();
      throw new DOMException('cancelled by test', 'AbortError');
    })(),
  );

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const hooks: string[] = [];
    const traces: Array<{ type: string; status?: unknown }> = [];
    const result = await runAgentCore({
      history,
      userInput: 'abort while streaming',
      signal: controller.signal,
      hooks: {
        onText: (text) => hooks.push(`text:${text}`),
        onAbort: () => hooks.push('abort'),
        onDone: () => hooks.push('done'),
      },
      traceContext: { sessionId: 'abort-stream', turnId: 101 },
      onTraceEvent: (event) => traces.push({ type: event.type, status: event.data.status }),
    });

    assert.equal(result.completed, false);
    assert.equal(result.terminationReason, 'aborted');
    assert.deepEqual(hooks, ['text:partial', 'abort']);
    assert.deepEqual(
      history.map((message) => message.role),
      ['system', 'user'],
    );
    assert.equal(traces.filter((event) => event.type === 'abort').length, 1);
    assert.equal(traces.find((event) => event.type === 'model_end')?.status, 'aborted');
    assert.equal(traces.find((event) => event.type === 'turn_end')?.status, 'aborted');
  } finally {
    __setChatCreateImpl(null);
  }
});

test('runAgentCore: 下一 model step 中止时保留上一完整工具批次', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mocode-agent-abort-after-tool-'));
  writeFileSync(join(root, 'fixture.txt'), 'preserved-tool-result', 'utf8');
  const previousRoot = setSandboxRoot(root);
  const controller = new AbortController();
  let call = 0;
  __setChatCreateImpl(async () => {
    call++;
    if (call === 1) {
      return sseStream([
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'preserved-read',
                function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
              },
            ],
          },
        },
      ]);
    }
    return (async function* () {
      yield { choices: [{ delta: { content: 'discard me' } }] };
      controller.abort();
      throw new DOMException('cancelled after completed batch', 'AbortError');
    })();
  });

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const result = await runAgentCore({
      history,
      userInput: 'read then abort',
      signal: controller.signal,
      toolPolicy: new ToolPolicyController({ id: 'core-abort-after-tool', maxExpansions: 0 }),
      hooks: {},
    });

    assert.equal(result.terminationReason, 'aborted');
    assert.equal(call, 2);
    assert.deepEqual(
      history.map((message) => message.role),
      ['system', 'user', 'assistant', 'tool'],
    );
    const assistant = history[2] as { tool_calls?: Array<{ id: string }> };
    const toolResult = history[3] as { tool_call_id?: string; content?: string };
    assert.equal(assistant.tool_calls?.[0]?.id, 'preserved-read');
    assert.equal(toolResult.tool_call_id, 'preserved-read');
    assert.match(toolResult.content ?? '', /preserved-tool-result/);
    assert.ok(!history.some((message) => message.role === 'assistant' && message.content === 'discard me'));
  } finally {
    __setChatCreateImpl(null);
    setSandboxRoot(previousRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('runAgentCore: 普通 model error 原样抛出并以 error trace 收尾', async () => {
  const modelError = new Error('model exploded');
  __setChatCreateImpl(async () => {
    throw modelError;
  });

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const hooks: string[] = [];
    const traces: Array<{ type: string; status?: unknown }> = [];
    await assert.rejects(
      runAgentCore({
        history,
        userInput: 'fail normally',
        hooks: { onDone: () => hooks.push('done') },
        traceContext: { sessionId: 'model-error', turnId: 102 },
        onTraceEvent: (event) => traces.push({ type: event.type, status: event.data.status }),
      }),
      (error) => error === modelError,
    );

    assert.deepEqual(hooks, []);
    assert.equal(traces.find((event) => event.type === 'model_end')?.status, 'error');
    assert.ok(traces.some((event) => event.type === 'step_end'));
    assert.equal(traces.find((event) => event.type === 'turn_end')?.status, 'error');
    assert.deepEqual(
      history.map((message) => message.role),
      ['system', 'user'],
    );
  } finally {
    __setChatCreateImpl(null);
  }
});

test('runAgentCore: trace sinks 抛错不改变成功结果', async () => {
  __setChatCreateImpl(async () => sseStream([{ delta: { content: 'trace-safe' } }]));

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const result = await runAgentCore({
      history,
      userInput: 'ignore trace sink errors',
      hooks: {},
      traceContext: { sessionId: 'trace-sink-error', turnId: 103 },
      onTraceEvent: () => {
        throw new Error('event sink failed');
      },
      onTrace: () => {
        throw new Error('summary sink failed');
      },
    });

    assert.equal(result.completed, true);
    assert.equal(result.finalText, 'trace-safe');
    assert.equal(history.at(-1)?.role, 'assistant');
    assert.equal(history.at(-1)?.content, 'trace-safe');
  } finally {
    __setChatCreateImpl(null);
  }
});

test('runAgentCore legacy: 同轮多个编排调用并发执行,结果按 provider 原序回灌', async () => {
  // 覆盖生产默认路径(pipeline='legacy' 走 run-coordinator 内联循环,而非 staged dispatcher):
  // 同轮两个 parallelOrchestration 调用必须在同一块内并发,且 history 回灌保持 provider 原序。
  const { registerToolsExtension, clearToolsExtension } = await import('../../src/tools/registry.js');
  const source = 'agent-core-orchestration-parallel';
  const log: string[] = [];
  const makeOrchestrationTool = (name: string, waitMs: number): Tool => ({
    name,
    description: `${name} orchestration stub`,
    risk: 'dangerous',
    parameters: {
      type: 'object',
      properties: { prompt: { type: 'string' } },
      required: ['prompt'],
      additionalProperties: false,
    },
    capabilities: {
      effect: 'write',
      concurrency: 'resource-locked',
      delegatesResourceLocks: true,
      parallelOrchestration: true,
    },
    async execute(args) {
      log.push(`start:${name}`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      log.push(`end:${name}`);
      return `result:${String(args.prompt)}`;
    },
  });
  registerToolsExtension(source, [
    makeOrchestrationTool('mcp__orch_slow', 30),
    makeOrchestrationTool('mcp__orch_fast', 1),
  ]);

  let call = 0;
  __setChatCreateImpl(async () => {
    call++;
    if (call === 1) {
      return sseStream([
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'orch-slow', function: { name: 'mcp__orch_slow', arguments: '{"prompt":"slow"}' } },
              { index: 1, id: 'orch-fast', function: { name: 'mcp__orch_fast', arguments: '{"prompt":"fast"}' } },
            ],
          },
        },
      ]);
    }
    return sseStream([{ delta: { content: 'orchestration done' } }]);
  });

  const orchestrationNames = ['mcp__orch_slow', 'mcp__orch_fast'] as const;
  const orchestrationSchemas = orchestrationNames.map((name) => ({
    type: 'function' as const,
    function: {
      name,
      description: `${name} orchestration stub`,
      parameters: {
        type: 'object',
        properties: { prompt: { type: 'string' } },
        required: ['prompt'],
      },
    },
  }));

  // 这两个用断言工具输出的**字节内容**与事件发生顺序，必须完全确定性。
  // 前摄记忆注入会往工具结果尾部拼 `[proactive memory]` 段，且首次匹配要读真实记忆库
  // （仓库 .mocode/memory.jsonl 与 ~/.mocode/memory.jsonl）建索引，既污染 content 断言，
  // 又让首批任务多花几十毫秒、把动态补位的时序搅乱。共享进程下逐次 set/restore，
  // 记忆通道本身由 tests/memory/** 覆盖。
  const prevMemoryEnv = process.env.MEMORY_ENABLED;
  process.env.MEMORY_ENABLED = 'false';
  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const result = await runAgentCore({
      history,
      userInput: 'run two orchestration tasks',
      maxSteps: 2,
      // 直供 schema + 白名单,绕开路由组装配:本用例验证的是调度分支本身,
      // 而非 policy 的组暴露规则(扩展工具默认不进 common 组,会先被 isToolDeniedForStep 拦成 TOOL_DISABLED)。
      toolsOverride: orchestrationSchemas,
      runtimeAllowedToolNames: new Set<string>(orchestrationNames),
      runtimeContext: {
        ...defaultAgentRuntimeContext,
        getAgentMode: () => 'auto' as const,
        checkPermission: async () => 'allow' as const,
      },
      hooks: {},
    });

    assert.equal(result.completed, true);
    assert.equal(result.finalText, 'orchestration done');
    // 并行的判别式:慢调用结束前快调用已启动;若串行,log 必为 start:slow,end:slow,start:fast,end:fast。
    assert.deepEqual(log, ['start:mcp__orch_slow', 'start:mcp__orch_fast', 'end:mcp__orch_fast', 'end:mcp__orch_slow']);

    // 完成顺序与 provider 顺序相反,但 history 回灌必须仍是 provider 原序。
    const toolResults = history.filter(
      (message): message is ChatMessage & { role: 'tool'; tool_call_id: string } => message.role === 'tool',
    );
    assert.deepEqual(
      toolResults.map((message) => message.tool_call_id),
      ['orch-slow', 'orch-fast'],
    );
    assert.deepEqual(
      toolResults.map((message) => message.content),
      ['result:slow', 'result:fast'],
    );
  } finally {
    if (prevMemoryEnv === undefined) delete process.env.MEMORY_ENABLED;
    else process.env.MEMORY_ENABLED = prevMemoryEnv;
    __setChatCreateImpl(null);
    clearToolsExtension(source);
  }
});

test('runAgentCore legacy: 编排批动态补位——concurrency=2 时第三个不等整块完成', async () => {
  // 静态分块的缺陷场景:7 个任务分块 [1,2][3,4][5,6][7],块 2 必须等块 1 全部完成。
  // 这里用 5 个任务 + concurrency=2 构造可判别的事件序:task1 慢(40ms),其余快(5ms)。
  // 动态补位:task1/task2 启动 → task2 完成(≈5ms)立即补位 task3 → 依此类推,
  // task3/4/5 全部在 task1(40ms)结束前启动。静态分块下 task3 必须等 task1 完成后才开始。
  const { registerToolsExtension, clearToolsExtension } = await import('../../src/tools/registry.js');
  const source = 'agent-core-orch-backfill';
  const log: string[] = [];
  const makeOrchestrationTool = (name: string, waitMs: number): Tool => ({
    name,
    description: `${name} orchestration stub`,
    risk: 'dangerous',
    parameters: {
      type: 'object',
      properties: { prompt: { type: 'string' } },
      required: ['prompt'],
      additionalProperties: false,
    },
    capabilities: {
      effect: 'write',
      concurrency: 'resource-locked',
      delegatesResourceLocks: true,
      parallelOrchestration: true,
    },
    async execute(args) {
      log.push(`start:${name}`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      log.push(`end:${name}`);
      return `result:${String(args.prompt)}`;
    },
  });
  registerToolsExtension(source, [
    makeOrchestrationTool('mcp__bf_slow', 40),
    makeOrchestrationTool('mcp__bf_t2', 5),
    makeOrchestrationTool('mcp__bf_t3', 5),
    makeOrchestrationTool('mcp__bf_t4', 5),
    makeOrchestrationTool('mcp__bf_t5', 5),
  ]);

  let call = 0;
  __setChatCreateImpl(async () => {
    call++;
    if (call === 1) {
      return sseStream([
        {
          delta: {
            tool_calls: [
              { index: 0, id: 'bf-slow', function: { name: 'mcp__bf_slow', arguments: '{"prompt":"1"}' } },
              { index: 1, id: 'bf-t2', function: { name: 'mcp__bf_t2', arguments: '{"prompt":"2"}' } },
              { index: 2, id: 'bf-t3', function: { name: 'mcp__bf_t3', arguments: '{"prompt":"3"}' } },
              { index: 3, id: 'bf-t4', function: { name: 'mcp__bf_t4', arguments: '{"prompt":"4"}' } },
              { index: 4, id: 'bf-t5', function: { name: 'mcp__bf_t5', arguments: '{"prompt":"5"}' } },
            ],
          },
        },
      ]);
    }
    return sseStream([{ delta: { content: 'backfill done' } }]);
  });

  const names = ['mcp__bf_slow', 'mcp__bf_t2', 'mcp__bf_t3', 'mcp__bf_t4', 'mcp__bf_t5'] as const;
  const schemas = names.map((name) => ({
    type: 'function' as const,
    function: {
      name,
      description: `${name} orchestration stub`,
      parameters: {
        type: 'object',
        properties: { prompt: { type: 'string' } },
        required: ['prompt'],
      },
    },
  }));

  const prevConcurrency = config.subAgentConcurrency;
  config.subAgentConcurrency = 2;
  // 同上一例:断言的是事件发生顺序,而前摄记忆注入的首次索引构建（读真实记忆库）
  // 会让首批任务多耗几十毫秒、吃掉补位窗口。关掉记忆通道,只测调度本身。
  const prevMemoryEnv = process.env.MEMORY_ENABLED;
  process.env.MEMORY_ENABLED = 'false';
  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const result = await runAgentCore({
      history,
      userInput: 'run five orchestration tasks',
      maxSteps: 2,
      toolsOverride: schemas,
      runtimeAllowedToolNames: new Set<string>(names),
      runtimeContext: {
        ...defaultAgentRuntimeContext,
        getAgentMode: () => 'auto' as const,
        checkPermission: async () => 'allow' as const,
      },
      hooks: {},
    });
    assert.equal(result.completed, true);
    assert.equal(result.finalText, 'backfill done');
    // 判别式:slow 的 end 之前,除了首批 2 个,后续 3 个必须都已 start(补位生效)。
    const slowEndIdx = log.indexOf('end:mcp__bf_slow');
    assert.ok(slowEndIdx > 0, 'slow 必须完成');
    const startsBeforeSlowEnd = log.slice(0, slowEndIdx).filter((entry) => entry.startsWith('start:'));
    assert.equal(
      startsBeforeSlowEnd.length,
      5,
      `动态补位:slow 结束前 5 个任务应全部启动(静态分块只会是 2),实际 ${JSON.stringify(log)}`,
    );
    // history 回灌不变量:provider 原序。
    const toolResults = history.filter(
      (message): message is ChatMessage & { role: 'tool'; tool_call_id: string } => message.role === 'tool',
    );
    assert.deepEqual(
      toolResults.map((m) => m.tool_call_id),
      ['bf-slow', 'bf-t2', 'bf-t3', 'bf-t4', 'bf-t5'],
    );
  } finally {
    config.subAgentConcurrency = prevConcurrency;
    if (prevMemoryEnv === undefined) delete process.env.MEMORY_ENABLED;
    else process.env.MEMORY_ENABLED = prevMemoryEnv;
    __setChatCreateImpl(null);
    clearToolsExtension(source);
  }
});

test('glob/grep 不取资源锁:workspace 写锁持有期间读枚举不被阻塞', async () => {
  // 直接断言工具执行层语义(不经过 agent 循环):run_command 持 workspace 写锁的
  // 同时,grep 工具照常完成。旧声明下 grep 会排队等锁释放,Promise.all 时序即可判别。
  const { toolResourceLockManager } = await import('../../src/tools/resource-lock.js');
  const { grepTool } = await import('../../src/tools/builtins/grep.js');
  const release = await toolResourceLockManager.acquire([{ key: 'workspace', scope: 'workspace', mode: 'write' }]);
  let grepFinishedDuringHold = false;
  const grepPromise = (async () => {
    const outcome = await grepTool.execute({ pattern: 'nomatch-x1y2z3', glob: 'src/nested.ts' }, undefined);
    return outcome;
  })();
  const watchdog = new Promise<void>((resolve) => setTimeout(resolve, 300));
  const first = await Promise.race([grepPromise.then(() => 'grep'), watchdog.then(() => 'timeout')]);
  if (first === 'grep') grepFinishedDuringHold = true;
  release();
  const outcome = await grepPromise;
  assert.equal(grepFinishedDuringHold, true, 'workspace 写锁持有期间 grep 必须不被阻塞(读枚举容忍瞬时不一致)');
  assert.ok(typeof outcome === 'string' || typeof outcome === 'object');
});
test('R17: memoryTail 追加在请求末尾的 ephemeral system 段,且不触碰 history[0]', async () => {
  // 钉的是 R17.3 的硬约束:尾注必须走「history 末尾追加一条 system」而不是重建 history[0]。
  // 后者会让整段对话的前缀缓存每轮失效(每轮全价重算 prompt),而这件事在类型层面
  // 完全看不出来——只有抓真实请求体才能证明。同时证明 history 本身不被追加。
  const requests: Array<{ messages?: ChatMessage[] }> = [];
  __setChatCreateImpl(async (body) => {
    requests.push(body as unknown as { messages?: ChatMessage[] });
    return sseStream([{ delta: { content: 'ok' } }]);
  });

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys-original' }];
    const result = await runAgentCore({
      history,
      userInput: 'hi',
      hooks: {},
      toolPolicy: new ToolPolicyController({ id: 'core-memory-tail', maxExpansions: 0 }),
      runtimeContext: { ...defaultAgentRuntimeContext, getAgentMode: () => 'auto' as const },
      memoryTail: '## Memory updated during this session\n- [pitfall] tail-id: 尾注条目',
    });

    assert.equal(result.completed, true);
    const sent = requests[0].messages ?? [];
    // 尾注作为最后一条 system 消息出现。
    const last = sent[sent.length - 1];
    assert.equal(last.role, 'system', '尾注应是请求末尾的 ephemeral system 消息');
    assert.match(String(last.content), /Memory updated during this session/);
    assert.match(String(last.content), /tail-id/);
    // 前缀逐字节不变 —— 这是前缀缓存能否命中的分界。
    assert.equal((sent[0] as { content?: string }).content, 'sys-original');
    // history 本身不被追加(ephemeral 只作用于本次请求),且 system 仍是第一条。
    assert.equal(history[0].role, 'system');
    assert.equal((history[0] as { content?: string }).content, 'sys-original');
    assert.ok(
      !history.some((m) =>
        String((m as { content?: string }).content ?? '').includes('Memory updated during this session'),
      ),
      'ephemeral 段不得落进 history',
    );
  } finally {
    __setChatCreateImpl(null);
  }
});

test('R17: 无 memoryTail 时请求里不出现该段(零注入)', async () => {
  const requests: Array<{ messages?: ChatMessage[] }> = [];
  __setChatCreateImpl(async (body) => {
    requests.push(body as unknown as { messages?: ChatMessage[] });
    return sseStream([{ delta: { content: 'ok' } }]);
  });

  try {
    await runAgentCore({
      history: [{ role: 'system', content: 'sys' }],
      userInput: 'hi',
      hooks: {},
      toolPolicy: new ToolPolicyController({ id: 'core-no-tail', maxExpansions: 0 }),
      runtimeContext: { ...defaultAgentRuntimeContext, getAgentMode: () => 'auto' as const },
    });
    const sent = requests[0].messages ?? [];
    assert.ok(
      !sent.some((m) =>
        String((m as { content?: string }).content ?? '').includes('Memory updated during this session'),
      ),
      '没传 memoryTail 就不该出现尾注段',
    );
  } finally {
    __setChatCreateImpl(null);
  }
});

test('Opening analysis 与 Silent work 互斥:step 0 只前者,step≥1 只后者(且都不落进 history)', async () => {
  // 捕获两次模型请求，验证开场和静默提示各自在需要时注入。
  //   ① step 0 只有 Opening analysis;
  //   ② step 1 有 Silent work,没有 Opening analysis;
  //   ③ 两段都没有写进 history(否则会被压缩反复带下去,并在下一用户轮重复出现)。
  const root = mkdtempSync(join(tmpdir(), 'mocode-silent-work-test-'));
  writeFileSync(join(root, 'fixture.txt'), 'mocode-fixture-content', 'utf8');
  const prevRoot = setSandboxRoot(root);

  const requests: Array<{ messages?: ChatMessage[] }> = [];
  let createCallCount = 0;
  __setChatCreateImpl(async (body) => {
    requests.push(body as unknown as { messages?: ChatMessage[] });
    createCallCount++;
    if (createCallCount === 1) {
      return sseStream([
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call-silent',
                function: { name: 'read_file', arguments: '{"path":"fixture.txt"}' },
              },
            ],
          },
        },
        { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } },
      ]);
    }
    return sseStream([
      { delta: { content: 'done' } },
      { usage: { prompt_tokens: 200, completion_tokens: 5, total_tokens: 205 } },
    ]);
  });

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys-original' }];
    const result = await runAgentCore({
      history,
      userInput: 'hi',
      hooks: {},
      toolPolicy: new ToolPolicyController({ id: 'core-silent-work', maxExpansions: 0 }),
      permissionPrompt: () => Promise.resolve({ action: 'cancelled' }),
    });
    assert.equal(result.completed, true);
    assert.equal(requests.length, 2, `应有两步请求,实际 ${requests.length}`);

    const ephemeralOf = (i: number): string => {
      const sent = requests[i].messages ?? [];
      const last = sent[sent.length - 1] as { role?: string; content?: unknown };
      assert.equal(last.role, 'system', `第 ${i + 1} 次请求末尾应是 ephemeral system 段`);
      return String(last.content ?? '');
    };

    // ① step 0:只有开场分析。两段互斥后不再需要白名单交叉引用。
    const first = ephemeralOf(0);
    assert.match(first, /## Opening analysis/, 'step 0 必须带开场分析');
    assert.ok(!first.includes('## Silent work'), '互斥:step 0 不应同时出现正文纪律');
    // 主 agent 的开场和静默规则由阶段提示负责，子 agent 的静默规则随委派注入。
    const staticPrompt = buildBasePrompt('opening-analysis-test');
    assert.doesNotMatch(
      staticPrompt,
      /Opening and silent execution:|Sub-agents stay silent|Work silently until your final reply/,
    );
    assert.doesNotMatch(staticPrompt, /begin a focused change with the needed tool call/);
    assert.match(
      first,
      /Before your first tool call in every user-facing turn, you MUST output exactly one short visible sentence/,
    );
    assert.match(first, /what you will check or change first and what it will help you establish/);
    assert.match(first, /put the sentence first in the SAME assistant response as the tool calls/);
    assert.match(first, /If no tools are needed, answer directly/);
    assert.match(
      first,
      /If the task already warrants a new plan and `plan_update` is available, make it your first tool call/,
    );

    // ② 继续调用工具时保持静默:正文只在闭集四例外里出现,并点名禁止进度汇报句式。
    const second = ephemeralOf(1);
    assert.match(second, /## Silent work\n/, 'step≥1 必须带正文纪律');
    const silentWork = second.slice(second.indexOf('## Silent work'));
    assert.match(silentWork, /emit no visible prose/);
    assert.match(silentWork, /you need the user to decide something.*ask_human/s);
    assert.match(silentWork, /the turn is over — write the final report/);
    assert.match(silentWork, /Forbidden during tool work: progress reports/);
    assert.match(silentWork, /this section wins/, '必须显式裁决与 Output discipline 的冲突');
    assert.ok(!second.includes('## Opening analysis'), 'Opening analysis 只该在 step 0 出现');
    // 静默纪律排在 ephemeral 段最末:会话变长后它仍紧贴生成点,不被 notes/召回/尾注淹没。
    assert.ok(
      second.lastIndexOf('## Silent work') > second.indexOf('## Output discipline'),
      'Silent work 必须排在 Output discipline 之后',
    );

    // ④ 「能答就直接答」的近场重申:每一步都有,不只在 step 0。
    // 动机:history[0] 的 Answer first 离决策最远,而每轮都在的具体指令(codegraph 段、
    // 知识图谱段、Do not stop prematurely)更容易被遵守 → 一句话能答的问题先跑三条 grep。
    // 三条不变量(改措辞时守住即可,别锁死文案):
    //   a. 必须以「已有同源证据」为前提,不能写成无条件的「核实不算回答」——
    //      后者会把证据不全时的必要核查一起禁掉;
    //   b. 必须显式把改代码/改行为排除,否则会被读成「改到一半就下结论也合规」;
    //   c. 必须短:这段每步都发,长一倍的禁令换不来一倍遵守度。
    for (const [index, text] of [first, second].entries()) {
      const section = text.slice(text.indexOf('## Answer before investigating'));
      assert.ok(section.length > 0, `step ${index} 应带 Answer-first 近场重申`);
      const body = section.split('\n\n')[0]!;
      assert.match(body, /if the evidence already sits in/, '前提必须是「证据已在上下文」,不是无条件禁核实');
      assert.match(body, /skip the confirm-again read or re-run/);
      assert.match(body, /Code changes keep/, '必须把实现任务排除在外');
      assert.ok(body.split(/\s+/).length <= 60, `近场重申应保持简短,实际 ${body.split(/\s+/).length} 词`);
    }

    // ③ ephemeral 段不得落进 history:system 仍是第一条且逐字节未变。
    assert.equal((history[0] as { content?: string }).content, 'sys-original');
    assert.ok(
      !history.some((m) => {
        const text = String((m as { content?: unknown }).content ?? '');
        return text.includes('## Silent work') || text.includes('## Opening analysis');
      }),
      'ephemeral 纪律段不得写进 history',
    );
  } finally {
    __setChatCreateImpl(null);
    setSandboxRoot(prevRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('短路径只省略已验收的收尾请求，保留原有请求尾段和回退路径', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mocode-short-path-test-'));
  const previousCwd = process.cwd();
  const file = 'target.js';
  const opening = '我先读取目标文件。';
  const command = 'node --version';
  const input = '将 `target.js` 中的 `before` 替换为 `after`。然后运行 `' + command + '`。';
  const modelFinal = '模型收尾。';
  process.chdir(root);

  async function run({
    enabled = true,
    pipeline = 'legacy',
    update = false,
    failedCheck = false,
    missingOpening = false,
    requireCheck = true,
    explicitSkip = true,
    wrongEdit = false,
    externallyChanged = false,
    multiFile = false,
  }: {
    enabled?: boolean;
    pipeline?: 'legacy' | 'staged';
    update?: boolean;
    failedCheck?: boolean;
    missingOpening?: boolean;
    requireCheck?: boolean;
    explicitSkip?: boolean;
    wrongEdit?: boolean;
    externallyChanged?: boolean;
    multiFile?: boolean;
  } = {}) {
    writeFileSync(file, 'before\n', 'utf8');
    const request = failedCheck ? input.replace(command, 'node missing-short-path-test-file.js') : input;
    const replacement = request.split('。')[0] + '。';
    const userInput = multiFile
      ? request + ' 也修改其他文件。'
      : requireCheck
        ? request
        : replacement + (explicitSkip ? '无需运行检查。' : '');
    const calls = [
      { name: 'read_file', arguments: JSON.stringify({ path: file }) },
      {
        name: 'edit_file',
        arguments: JSON.stringify({ path: file, old_string: 'before', new_string: wrongEdit ? 'other' : 'after' }),
      },
      ...(requireCheck
        ? [
            {
              name: 'run_command',
              arguments: JSON.stringify({ command: failedCheck ? 'node missing-short-path-test-file.js' : command }),
            },
          ]
        : []),
    ];
    const output: string[] = [];
    const tails: string[] = [];
    const traces: AgentTraceEvent[] = [];
    let batches = 0;
    let sentUpdate = false;
    const history: ChatMessage[] = [{ role: 'system', content: 'unchanged prefix' }];
    const options = {
      pipeline,
      history,
      hooks: {
        onText: (part: string) => output.push(part),
        onToolBatchEnd: () => {
          batches += 1;
          if (externallyChanged && batches === calls.length) writeFileSync(file, 'changed outside agent\n');
        },
      },
      toolPolicy: new ToolPolicyController({ id: 'short-path-compatibility', maxExpansions: 0 }),
      memoryRecall: 'recall fixture',
      memoryTail: 'memory tail fixture',
      onTraceEvent: (event: AgentTraceEvent) => traces.push(event),
    };
    const openAICreateImpl: ChatClientOverrides['openAICreateImpl'] = async (body) => {
      const step = tails.length;
      const { messages } = body as unknown as { messages: ChatMessage[] };
      tails.push(String(messages.at(-1)?.content ?? ''));
      const call = calls[step];
      if (!call) return sseStream([{ delta: { content: modelFinal } }]);
      return sseStream([
        {
          delta: {
            ...(step === 0 && !missingOpening ? { content: opening } : {}),
            tool_calls: [{ index: 0, id: `short-path-${step}`, function: call }],
          },
        },
      ]);
    };
    const runtime = createRuntime({
      sandboxRoot: root,
      initialMode: 'auto',
      configOverrides: {
        permissionEnabled: false,
        shortPathCompletion: enabled,
        provider: 'openai',
        baseURL: 'http://127.0.0.1:1/v1',
        apiKey: 'short-path-test',
      },
      modelClientOverrides: { openAICreateImpl },
    });
    try {
      const result = await runtime.run({
        ...options,
        userInput,
        drainUserMessages: () => {
          if (!update || sentUpdate || batches !== calls.length) return [];
          sentUpdate = true;
          return ['保留先前要求，并说明检查的结果。'];
        },
      });
      return { result, tails, output, traces, history, fileContent: readFileSync(file, 'utf8') };
    } finally {
      await runtime.close();
    }
  }

  try {
    const control = await run({ enabled: false });
    assert.equal(control.tails.length, 4);
    assert.equal(control.result.finalText, modelFinal);
    assert.ok(!control.traces.some((event) => event.type === 'short_path_completion'));
    for (const pipeline of ['legacy', 'staged'] as const) {
      const treatment = await run({ pipeline });
      assert.equal(treatment.result.completed, true);
      assert.equal(treatment.fileContent, 'after\n');
      assert.deepEqual(treatment.tails, control.tails.slice(0, 3));
      assert.match(treatment.tails[0], /Opening analysis/);
      assert.match(treatment.tails[1], /Silent work/);
      assert.match(treatment.tails[1], /recall fixture[\s\S]*target\.js[\s\S]*memory tail fixture/);
      assert.equal(treatment.tails[1].includes('Opening analysis'), false);
      assert.deepEqual(treatment.output, [opening, '已在`target.js`完成替换，指定检查已通过。']);
      assert.equal(treatment.history.at(-1)?.content, treatment.result.finalText);
      assert.equal(treatment.history[0].content, 'unchanged prefix');
      assert.equal(treatment.history.filter((m) => m.role === 'system').length, 1);
      assert.deepEqual(treatment.traces.find((e) => e.type === 'short_path_completion')?.data, { status: 'completed' });
    }
    const withoutCheck = await run({ requireCheck: false });
    assert.equal(withoutCheck.tails.length, 2);
    assert.equal(withoutCheck.result.finalText, '已在`target.js`完成替换。');
    const unspecifiedCheck = await run({ requireCheck: false, explicitSkip: false });
    assert.equal(unspecifiedCheck.result.finalText, modelFinal);
    assert.equal(unspecifiedCheck.tails.length, 3);

    for (const [args, reason] of [
      [{ update: true }, 'user_update'],
      [{ failedCheck: true }, 'tool_failed'],
      [{ missingOpening: true }, 'opening_missing'],
      [{ wrongEdit: true }, 'edit_unproven'],
      [{ externallyChanged: true }, 'workspace_changed'],
    ] as const) {
      const runResult = await run(args);
      assert.equal(runResult.result.finalText, modelFinal, reason);
      assert.equal(runResult.tails.length, 4, reason);
      assert.deepEqual(runResult.traces.find((e) => e.type === 'short_path_completion')?.data, {
        status: 'fallback',
        reason,
      });
      if (reason === 'user_update') assert.match(runResult.tails.at(-1) ?? '', /Live user updates/);
    }
    const complex = await run({ multiFile: true });
    assert.equal(complex.result.finalText, modelFinal);
    assert.ok(!complex.traces.some((event) => event.type === 'short_path_completion'));
  } finally {
    process.chdir(previousCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

for (const pipeline of ['legacy', 'staged'] as const) {
  test(`重复结果在 ${pipeline} 调度器按模型轮次提醒，只进入当次请求`, async () => {
    const { registerToolsExtension, clearToolsExtension } = await import('../../src/tools/registry.js');
    const reminders: boolean[] = [];
    __setChatCreateImpl(async (body) => {
      const { messages } = body as unknown as { messages: ChatMessage[] };
      const reminder = String(messages.at(-1)?.content ?? '').includes('## Repeated tool results');
      reminders.push(reminder);
      if (reminder || reminders.length > 4) return sseStream([{ delta: { content: 'done' } }]);
      return sseStream([
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: `probe-${reminders.length}`,
                function: { name: 'probe_stuck', arguments: '{}' },
              },
            ],
          },
        },
      ]);
    });
    const source = 'convergence-progress-test';
    registerToolsExtension(source, [
      {
        name: 'probe_stuck',
        description: 'Check a pending operation',
        parameters: { type: 'object', properties: {} },
        risk: 'safe',
        capabilities: { effect: 'read', concurrency: 'parallel' },
        async execute() {
          return { status: 'error', code: 'EXECUTION_ERROR', retryable: false, output: 'Unavailable' };
        },
      },
    ]);
    try {
      const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
      const result = await runAgentCore({
        pipeline,
        history,
        userInput: 'Check the operation',
        hooks: {},
        runtimeContext: { ...defaultAgentRuntimeContext, getAgentMode: () => 'auto' as const },
      });
      assert.equal(result.completed, true);
      assert.equal(result.finalText, 'done');
      assert.deepEqual(reminders, [false, false, false, true]);
      assert.ok(!history.some((m) => String(m.content ?? '').includes('## Repeated tool results')));
    } finally {
      __setChatCreateImpl(null);
      clearToolsExtension(source);
    }
  });
}

test('探索连击 e2e:真实 read_file 连读 7 个新文件 → 第 8 个请求的 ephemeral 出现一次性提醒', async () => {
  // 用**真实** read_file 而非假名工具:守卫按 read_file/grep/glob 匹配,假名会绕过
  // explored 标记(单测里踩过的坑)——只有 e2e 能锁住「生产工具名 ↔ 守卫集合」不漂移。
  const root = mkdtempSync(join(tmpdir(), 'mocode-exploration-streak-'));
  for (let i = 1; i <= 7; i++) writeFileSync(join(root, `f${i}.txt`), `content-${i}`, 'utf8');
  const prevRoot = setSandboxRoot(root);
  const requests: Array<{ messages?: ChatMessage[] }> = [];
  let step = 0;
  __setChatCreateImpl(async (body) => {
    step += 1;
    requests.push(body as unknown as { messages?: ChatMessage[] });
    if (step <= 7) {
      return sseStream([
        {
          delta: {
            tool_calls: [
              { index: 0, id: `streak-${step}`, function: { name: 'read_file', arguments: `{"path":"f${step}.txt"}` } },
            ],
          },
        },
      ]);
    }
    return sseStream([{ delta: { content: 'done' } }]);
  });
  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const result = await runAgentCore({
      history,
      userInput: '看看这些文件',
      hooks: {},
      toolPolicy: new ToolPolicyController({ id: 'streak-e2e', maxExpansions: 0 }),
      permissionPrompt: () => Promise.resolve({ action: 'cancelled' }),
    });
    assert.equal(result.completed, true);
    // 前 7 个请求无提醒(连击 1..6);第 8 个请求(结算第 7 批后)出现一次性 advisory。
    for (let i = 0; i < 7; i++) {
      const msgs = requests[i]?.messages ?? [];
      assert.ok(
        !msgs.some((m) => String((m as { content?: string }).content ?? '').includes('## Long exploration')),
        `第 ${i + 1} 个请求不该有连击提醒`,
      );
    }
    const eighth = (requests[7]?.messages ?? []).at(-1);
    assert.equal(eighth?.role, 'system', '提醒应在第 8 请求末尾的 ephemeral system 段');
    assert.match(String(eighth?.content ?? ''), /## Long exploration without a change/);
    assert.match(String(eighth?.content ?? ''), /7 recent steps/);
    assert.ok(
      !history.some((m) => String((m as { content?: string }).content ?? '').includes('## Long exploration')),
      'ephemeral 提醒不得落进 history',
    );
  } finally {
    __setChatCreateImpl(null);
    setSandboxRoot(prevRoot);
    rmSync(root, { recursive: true, force: true });
  }
});
