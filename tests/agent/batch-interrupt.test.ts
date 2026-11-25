import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgentCore } from '../../src/agent/core.js';
import { __setChatCreateImpl, type ChatMessage } from '../../src/llm/index.js';
import { createContextState } from '../../src/session/compact.js';
import { defaultAgentRuntimeContext } from '../../src/agent/runtime-context.js';
import { clearToolsExtension, registerToolsExtension } from '../../src/tools/registry.js';
import { beginBatchInterrupt, interruptActiveBatches, linkAbortSignal } from '../../src/agent/batch-interrupt.js';
import type { ToolOutcome } from '../../src/tools/registry.js';
import '../../src/tools/builtins/index.js';

test('批次打断按 run 根 signal 定向，并覆盖同源嵌套批次', () => {
  const callerA = new AbortController();
  const callerB = new AbortController();
  const runA = new AbortController();
  const runB = new AbortController();
  linkAbortSignal(runA.signal, callerA.signal);
  linkAbortSignal(runB.signal, callerB.signal);

  const batchA = beginBatchInterrupt(runA.signal);
  const nestedA = beginBatchInterrupt(batchA.signal);
  const batchB = beginBatchInterrupt(runB.signal);
  try {
    assert.equal(interruptActiveBatches(callerA.signal), 1);
    assert.equal(batchA.signal.aborted, true);
    assert.equal(nestedA.signal.aborted, true, '同一 run 下的子 agent 批次应随父批次一起中断');
    assert.equal(batchB.signal.aborted, false, '并行的无关 run 不得被误伤');
  } finally {
    nestedA.release();
    batchA.release();
    batchB.release();
  }
});

/**
 * 引导即时打断的行为契约：
 *   1. 运行中收到补充 → 正在跑的工具立刻以 aborted 终态结束，不等它自己跑完；
 *   2. 工具结果照常回灌，assistant 的 tool_call 不悬空（否则下一次请求 400）；
 *   3. 本轮不取消：同一个 run 的下一步就在 ephemeral 里带上 Steering opening + 契约；
 *   4. 被砍掉的工具不会被自动重试。
 */
for (const pipeline of ['legacy', 'staged'] as const) {
  test(`${pipeline}: 引导到达时立刻打断在跑的工具批次，本轮继续并带到下一步`, async () => {
    const source = `batch-interrupt-${pipeline}`;
    const controller = new AbortController();
    const pending: string[] = [];
    const outcomes: Array<{ tool: string; status: string }> = [];
    let toolStarted = false;
    let toolFinishedNaturally = false;

    registerToolsExtension(source, [
      {
        name: 'mcp__interruptible_wait',
        description: 'waits until aborted',
        parameters: { type: 'object', properties: {} },
        capabilities: { effect: 'read', concurrency: 'parallel', supportsAbort: true },
        async execute(_args, ctx) {
          toolStarted = true;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              toolFinishedNaturally = true;
              resolve();
            }, 5000);
            ctx?.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
          return 'waited';
        },
      },
    ]);

    let requests = 0;
    __setChatCreateImpl(async (body) => {
      const step = ++requests;
      const tail = String((body.messages as ChatMessage[]).at(-1)?.content ?? '');
      if (step === 2) {
        // 补充已被摘要成 steered 开场段，且原始目标仍在契约里。
        assert.match(tail, /## Steering opening/);
        assert.match(tail, /## Current task contract/);
        assert.match(tail, /\[1\] 换个思路/);
        // 明确告诉模型：被打断的调用不是失败，别无脑重试。
        assert.match(tail, /interrupted on purpose/);
      }
      return (async function* () {
        if (step === 1) {
          yield {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'wait-1',
                      function: { name: 'mcp__interruptible_wait', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          };
          return;
        }
        yield { choices: [{ delta: { content: '继续按新思路做。' } }] };
      })();
    });

    // 工具一开始跑就模拟「用户此刻发了补充」。
    const inject = setInterval(() => {
      if (!toolStarted) return;
      clearInterval(inject);
      pending.push('换个思路');
      interruptActiveBatches(controller.signal);
    }, 5);

    try {
      const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
      const result = await runAgentCore({
        pipeline,
        history,
        userInput: 'original',
        signal: controller.signal,
        maxSteps: 3,
        hooks: {
          onToolResult: (call, _output, _parsed, _old, _start, _hunks, outcome?: ToolOutcome) => {
            outcomes.push({ tool: call.name, status: outcome?.status ?? 'unknown' });
          },
        },
        runtimeContext: { ...defaultAgentRuntimeContext, checkPermission: async () => 'allow' },
        contextState: createContextState(),
        drainUserMessages: () => pending.splice(0),
        suppressSessionState: true,
      });

      assert.equal(toolStarted, true, '工具必须真的开始执行');
      assert.equal(toolFinishedNaturally, false, '工具不该自己跑完，应被引导打断');
      assert.deepEqual(outcomes, [{ tool: 'mcp__interruptible_wait', status: 'aborted' }]);
      // 本轮未被取消：正常收尾。
      assert.equal(result.completed, true);
      assert.equal(result.finalText, '继续按新思路做。');
      assert.equal(requests, 2, '打断后应立刻进入下一步，而不是重来或重试同一工具');
      // 配对完整：assistant 的 tool_call 有一条 tool 结果，之后才是用户补充，最后是本轮收尾。
      assert.deepEqual(
        history.map((message) => message.role),
        ['system', 'user', 'assistant', 'tool', 'user', 'assistant'],
      );
      assert.deepEqual(
        history.filter((message) => message.role === 'tool').map((message) => message.tool_call_id),
        ['wait-1'],
      );
      assert.equal(history.at(-2)?.content, '换个思路');
    } finally {
      clearInterval(inject);
      clearToolsExtension(source);
      __setChatCreateImpl(null);
    }
  });

  test(`${pipeline}: 模型流式期间到达的引导会阻止尚未开始的旧工具批`, async () => {
    const source = `batch-interrupt-before-dispatch-${pipeline}`;
    const pending: string[] = [];
    const outcomes: Array<{ id: string | undefined; status: string }> = [];
    const visible: string[] = [];
    let toolExecuted = false;
    let requests = 0;

    registerToolsExtension(source, [
      {
        name: 'mcp__must_not_start_after_steer',
        description: 'records whether an obsolete tool call actually started',
        parameters: { type: 'object', properties: {} },
        capabilities: { effect: 'read', concurrency: 'parallel', supportsAbort: true },
        async execute() {
          toolExecuted = true;
          return 'obsolete tool executed';
        },
      },
    ]);

    __setChatCreateImpl(async (body) => {
      const step = ++requests;
      const tail = String((body.messages as ChatMessage[]).at(-1)?.content ?? '');
      if (step === 2) {
        assert.match(tail, /## Steering opening/);
        assert.match(tail, /## Current task contract/);
        assert.match(tail, /\[1\] 不要执行旧工具/);
      }
      return (async function* () {
        if (step === 1) {
          yield {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'obsolete-1',
                      function: { name: 'mcp__must_not_start_after_steer', arguments: '{}' },
                    },
                    {
                      index: 1,
                      id: 'obsolete-route',
                      function: {
                        name: 'add_tool_groups',
                        arguments: '{"groups":["execution"],"reason":"old direction"}',
                      },
                    },
                  ],
                },
              },
            ],
          };
          // 真实 host/TUI 此时已收到用户输入，但工具批要等模型流结束后才会注册。
          // 旧实现只打断 active batch，因此这里会漏掉并真的执行上面的旧调用。
          pending.push('不要执行旧工具');
          return;
        }
        yield { choices: [{ delta: { content: '收到，我会跳过旧工具并按新要求继续。' } }] };
      })();
    });

    try {
      const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
      const result = await runAgentCore({
        pipeline,
        history,
        userInput: 'original',
        maxSteps: 3,
        hooks: {
          onText: (text) => visible.push(`text:${text}`),
          onToolHeader: (call) => visible.push(`tool-start:${call.id}`),
          onToolResult: (call, _output, _parsed, _old, _start, _hunks, outcome?: ToolOutcome) => {
            outcomes.push({ id: call.id, status: outcome?.status ?? 'unknown' });
            visible.push(`tool-end:${call.id}:${outcome?.status ?? 'unknown'}`);
          },
        },
        runtimeContext: { ...defaultAgentRuntimeContext, checkPermission: async () => 'allow' },
        contextState: createContextState(),
        drainUserMessages: () => pending.splice(0),
        suppressSessionState: true,
      });

      assert.equal(toolExecuted, false, '引导先于批次注册时，旧工具也绝不能启动');
      assert.deepEqual(outcomes, [
        { id: 'obsolete-1', status: 'aborted' },
        { id: 'obsolete-route', status: 'aborted' },
      ]);
      assert.equal(result.completed, true);
      assert.equal(result.finalText, '收到，我会跳过旧工具并按新要求继续。');
      assert.equal(requests, 2);
      assert.deepEqual(
        history.map((message) => message.role),
        ['system', 'user', 'assistant', 'tool', 'tool', 'user', 'assistant'],
      );
      assert.equal(history.at(-2)?.content, '不要执行旧工具');
      assert.deepEqual(
        visible.filter((item) => item.startsWith('text:')),
        ['text:收到，我会跳过旧工具并按新要求继续。'],
        '知道旧批已被引导废止后，不得再为它生成 opening fallback',
      );
      assert.ok(
        visible.indexOf('tool-end:obsolete-1:aborted') < visible.indexOf('text:收到，我会跳过旧工具并按新要求继续。'),
        '旧调用必须先以 aborted 配对，随后才出现引导开场白',
      );
    } finally {
      clearToolsExtension(source);
      __setChatCreateImpl(null);
    }
  });
}
