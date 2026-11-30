// 「下一步」候选引擎:三档取舍与解析都是纯逻辑,可在没有终端、没有网络的前提下断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChatMessage, ChatTool } from '../../src/llm/index.js';
import { deriveRuleSuggestions } from '../../src/agent/suggestions/rules.js';
import { CACHE_MAX_TOKENS, buildSuggestionRequest, parseSuggestions } from '../../src/agent/suggestions/index.js';
import { recordToolOutcome, drainFailedCommands, resetFailedCommands } from '../../src/agent/suggestions/failures.js';

const sys = (): ChatMessage => ({ role: 'system', content: 'system' });

test('A 档:撞步数上限 + plan 未完步 + 失败命令 + 改动文件,按优先级出候选且不超 3 条', () => {
  const items = deriveRuleSuggestions({
    terminationReason: 'max_steps',
    editedFiles: ['src/a.ts', 'src/b.ts'],
    failedCommands: [{ command: 'npm test' }],
    openPlanSteps: [{ no: 2, label: '补测试' }],
    userText: '改一下 a.ts',
  });
  assert.equal(items.length, 3);
  assert.ok(items.every((item) => item.source === 'rules'));
  assert.match(items[0]!.text, /继续/);
  assert.match(items[1]!.text, /第 2 步/);
  assert.match(items[2]!.text, /npm test/);
});

test('A 档:纯问答轮(无改动/无失败/没撞限/plan 清空)不硬凑候选', () => {
  assert.deepEqual(
    deriveRuleSuggestions({
      terminationReason: 'completed',
      editedFiles: [],
      failedCommands: [],
      openPlanSteps: [],
      userText: '解释一下这个函数',
    }),
    [],
  );
});

test('B/C 档取舍:小上下文携带完整历史(前缀复用),超过阈值退回尾段摘要', () => {
  const small: ChatMessage[] = [sys(), { role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }];
  const smallOut = buildSuggestionRequest({
    history: small,
    finalText: 'ok',
    userText: 'hi',
    terminationReason: 'completed',
  });
  assert.equal(smallOut.tier, 'prefix');
  assert.equal(smallOut.messages.length, small.length + 1);
  // 追加的那条必须是 user:system 出现在对话中段会被部分 provider 拒绝或丢弃。
  assert.equal(smallOut.messages.at(-1)!.role, 'user');

  // 造一份超过阈值的上下文:一根长 user 消息即可。
  const big: ChatMessage[] = [
    sys(),
    { role: 'user', content: 'x'.repeat(CACHE_MAX_TOKENS * 8) },
    { role: 'assistant', content: 'ok' },
  ];
  const bigOut = buildSuggestionRequest({
    history: big,
    finalText: 'ok',
    userText: '长上下文',
    terminationReason: 'completed',
  });
  assert.equal(bigOut.tier, 'tail');
  assert.equal(bigOut.messages.length, 2);
  // 尾段档不带 tools,也不带历史。
  assert.equal(bigOut.tools, undefined);
  assert.match(String(bigOut.messages[1]!.content), /用户最后一条请求/);
});

test('C 档必须原样复用本轮 tools:少传会让整条前缀缓存作废', () => {
  const tools: ChatTool[] = [
    {
      type: 'function',
      function: { name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } },
    },
  ];
  const out = buildSuggestionRequest({
    history: [sys(), { role: 'user', content: 'hi' }],
    activeTools: tools,
    finalText: null,
    userText: 'hi',
    terminationReason: 'completed',
  });
  assert.equal(out.tools, tools);
});

test('解析:容忍 ``` 围栏、前后解释、尾逗号与逐行兜底,最多 3 条且去重', () => {
  assert.deepEqual(parseSuggestions('{"items":["补测试","提交代码"]}'), ['补测试', '提交代码']);
  assert.deepEqual(parseSuggestions('先看结果:\n```json\n{"items":["补测试"]}\n```'), ['补测试']);
  assert.deepEqual(parseSuggestions('1. 补测试\n2. 补测试\n3. 提交代码'), ['补测试', '提交代码']);
  assert.deepEqual(parseSuggestions('这不是 JSON'), []);
  assert.equal(parseSuggestions('{"items":["a1","b2","c3","d4"]}').length, 3);
});

test('失败命令记录:只收 run_command 的非成功 outcome,去重,取走即清空', () => {
  resetFailedCommands();
  recordToolOutcome('read_file', { path: 'a.ts' }, { status: 'failed', code: 'ENOENT' });
  recordToolOutcome('run_command', { command: 'npm test' }, { status: 'failed', code: 'EXIT_1' });
  recordToolOutcome('run_command', { command: 'npm test' }, { status: 'failed', code: 'EXIT_1' });
  recordToolOutcome('run_command', { command: 'npm run lint' }, { status: 'success' });
  const drained = drainFailedCommands();
  assert.deepEqual(drained, [{ command: 'npm test', code: 'EXIT_1' }]);
  assert.deepEqual(drainFailedCommands(), [], '取走即清空');
});
