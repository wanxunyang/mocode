/**
 * 延迟工具层端到端：runAgentCore 多步请求里 tools 数组全程不变
 * （search_tools 的 schema 走 tool_result，defer_execute 执行内层工具）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentCore } from '../../src/agent/core.js';
import { __setChatCreateImpl, type ChatMessage } from '../../src/llm/index.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';
import '../../src/tools/builtins/index.js';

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
    usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  }>,
): AsyncIterable<unknown> {
  return (async function* () {
    for (const chunk of chunks) {
      yield { choices: chunk.delta ? [{ delta: chunk.delta }] : [], ...(chunk.usage ? { usage: chunk.usage } : {}) };
    }
  })();
}

test('runAgentCore: search_tools + defer_execute 三步请求的 tools 数组完全一致', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mocode-deferred-e2e-'));
  const prevRoot = setSandboxRoot(root);
  const requests: Array<{ tools?: Array<{ function: { name: string } }>; messages?: ChatMessage[] }> = [];
  let step = 0;

  __setChatCreateImpl(async (body) => {
    requests.push(body as unknown as { tools?: Array<{ function: { name: string } }> });
    step += 1;
    if (step === 1) {
      return sseStream([
        {
          delta: {
            tool_calls: [
              { index: 0, id: 's1', function: { name: 'search_tools', arguments: '{"tool_names":["render_ui"]}' } },
            ],
          },
        },
      ]);
    }
    if (step === 2) {
      return sseStream([
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'd1',
                function: {
                  name: 'defer_execute',
                  arguments: '{"tool":"render_ui","arguments":{"html":"<p>deferred e2e</p>","title":"e2e"}}',
                },
              },
            ],
          },
        },
      ]);
    }
    return sseStream([{ delta: { content: 'ok' } }]);
  });

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const result = await runAgentCore({
      history,
      userInput: 'render a preview with a deferred tool',
      hooks: {},
      permissionPrompt: () => Promise.resolve({ action: 'cancelled' }),
    });
    assert.equal(result.completed, true, 'run should complete');
    assert.equal(result.finalText, 'ok');
    assert.equal(requests.length, 3, '应为 search → defer → 文本 三步请求');

    const names = (index: number) => (requests[index].tools ?? []).map((tool) => tool.function.name);
    assert.deepEqual(names(0), names(1), 'search_tools 之后 tools 数组不得变化');
    assert.deepEqual(names(1), names(2), 'defer_execute 之后 tools 数组不得变化');
    assert.ok(names(0).includes('search_tools') && names(0).includes('defer_execute'));
    assert.ok(!names(0).includes('render_ui'), '延迟工具不应进入 tools 数组');
    assert.ok(!names(0).includes('browser') && !names(0).includes('memory'));

    const toolMessages = history.filter(
      (message): message is ChatMessage & { role: 'tool'; content: string } => message.role === 'tool',
    );
    const searchMsg = toolMessages.find((message) => (message as { tool_call_id?: string }).tool_call_id === 's1');
    assert.ok(searchMsg, 'search_tools 结果应入 history');
    assert.ok(searchMsg.content.includes('"parameters"'), 'schema 应进入 tool_result');
    const deferMsg = toolMessages.find((message) => (message as { tool_call_id?: string }).tool_call_id === 'd1');
    assert.ok(deferMsg, 'defer_execute 结果应入 history');
    assert.ok(deferMsg.content.includes('.mocode/previews/'), deferMsg.content);
  } finally {
    __setChatCreateImpl(null);
    setSandboxRoot(prevRoot);
    rmSync(root, { recursive: true, force: true });
  }
});
