// 「下一步」候选完全由 LLM 判断；这里锁定提示词契约、上下文取舍与容错解析。
import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChatMessage, ChatTool } from '../../src/llm/index.js';
import {
  CACHE_MAX_TOKENS,
  __resetSuggestionStateForTests,
  buildSuggestionRequest,
  kickoffSuggestions,
  parseSuggestions,
  setSuggestionListener,
} from '../../src/agent/suggestions/index.js';
import { recordToolOutcome, drainFailedCommands, resetFailedCommands } from '../../src/agent/suggestions/failures.js';

const sys = (): ChatMessage => ({ role: 'system', content: 'system' });

test('提示词围绕用户目标续接，按需输出 0～3 条消息，不要求机械补测试', () => {
  const out = buildSuggestionRequest({
    history: [sys(), { role: 'user', content: '做一个旅行规划' }, { role: 'assistant', content: '已完成初稿' }],
    finalText: '已完成初稿',
    userText: '做一个旅行规划',
    terminationReason: 'completed',
  });
  const prompt = String(out.messages.at(-1)!.content);
  assert.match(prompt, /用户真正想完成的事/);
  assert.match(prompt, /输出 0～3 条/);
  assert.match(prompt, /当前会话 > 工作区习惯 > 全局画像/);
  for (const items of [[], ['怎么验证？'], ['怎么验证？', '先对比两版'], ['A', 'B', 'C']]) {
    assert.deepEqual(parseSuggestions(JSON.stringify({ items })), items);
  }
  assert.match(prompt, /不超过 20 字/);
  assert.match(prompt, /不得因为改过文件就默认推荐补测试/);
  assert.doesNotMatch(prompt, /0-2 条/);
});

test('长上下文保留最初目标、后续修正和本轮事实，不只截最后一条请求', () => {
  const filler = 'x'.repeat(CACHE_MAX_TOKENS * 8);
  const history: ChatMessage[] = [
    sys(),
    { role: 'user', content: '最初目标：做一个让人愿意继续派任务的 App' },
    { role: 'assistant', content: filler },
    { role: 'user', content: '后续修正：少而准，不要机械补测试' },
    { role: 'assistant', content: filler },
    { role: 'user', content: '最新修正：完成交互后先真实试用' },
    { role: 'assistant', content: '本轮已经完成交互并通过类型检查' },
  ];
  const out = buildSuggestionRequest({
    history,
    finalText: '本轮已经完成交互并通过类型检查',
    userText: '最新修正：完成交互后先真实试用',
    terminationReason: 'completed',
    editedFiles: ['src/renderer.ts'],
    openPlanSteps: [{ no: 2, label: '真实项目试用' }],
    failedCommands: [{ command: 'npm run visual', code: 'EXIT_1' }],
  });
  assert.equal(out.tier, 'tail');
  const prompt = String(out.messages[1]!.content);
  assert.match(prompt, /最初目标：做一个让人愿意继续派任务的 App/);
  assert.match(prompt, /后续修正：少而准，不要机械补测试/);
  assert.match(prompt, /最新修正：完成交互后先真实试用/);
  assert.match(prompt, /src\/renderer\.ts/);
  assert.match(prompt, /真实项目试用/);
  assert.match(prompt, /npm run visual/);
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

test('解析:接受空建议，容忍围栏与逐行兜底，最多 3 条且去重', () => {
  assert.deepEqual(parseSuggestions('{"items":[]}'), []);
  assert.deepEqual(parseSuggestions('{"items":["真实试用","提交代码"]}'), ['真实试用', '提交代码']);
  assert.deepEqual(parseSuggestions('先看结果:\n```json\n{"items":["真实试用"]}\n```'), ['真实试用']);
  assert.deepEqual(parseSuggestions('1. 真实试用\n2. 真实试用\n3. 提交代码'), ['真实试用', '提交代码']);
  assert.deepEqual(parseSuggestions('这不是 JSON'), []);
  assert.deepEqual(parseSuggestions('{"items":["a1","b2","c3","d4"]}'), ['a1', 'b2', 'c3']);
});

test('候选原文不按展示宽度裁剪：它会被原样填进输入框并可能直接发出', () => {
  const long =
    '用浏览器登录 https://taskbear.redbearai.com/manage/dashboard，把本周开发任务拉下来，按你之前对菜单改码预检的完整流程逐个核对，最后把结论写进 task.md';
  assert.ok(long.length > 80, '用例本身要超过旧的 80 字上限');
  assert.deepEqual(parseSuggestions(JSON.stringify({ items: [long] })), [long]);
});

test('生成完全由 LLM 结果驱动：无规则首屏，空结果不上屏', async () => {
  __resetSuggestionStateForTests();
  const shown: string[][] = [];
  let calls = 0;
  setSuggestionListener((outcome) => shown.push(outcome.items.map((item) => item.text)));
  try {
    const pending = kickoffSuggestions(
      {
        history: [sys(), { role: 'user', content: '解释一下这个函数' }],
        finalText: '这个函数负责解析参数',
        userText: '解释一下这个函数',
        terminationReason: 'completed',
        editedFiles: [],
        failedCommands: [],
        openPlanSteps: [],
      },
      async () => {
        calls++;
        return { content: '{"items":[]}', toolCalls: [] };
      },
    );
    assert.ok(pending, '纯问答也允许模型判断是否有值得续接的下一步');
    await pending;
    assert.equal(calls, 1);
    assert.deepEqual(shown, [], '没有值得推荐的下一步时不产生候选块');
  } finally {
    __resetSuggestionStateForTests();
  }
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

test('长上下文保留画像、用户口吻和工作区偏好', () => {
  const built = buildSuggestionRequest(
    {
      history: [
        { role: 'system', content: '## About you(长期用户画像)\n- 偏好实测\n## Index\n' + '内容'.repeat(30000) },
        { role: 'user', content: '这得多久啊？' },
      ],
      userText: '这得多久啊？',
      finalText: '还没测',
      terminationReason: 'completed',
    },
    '追问 2/5',
    ['耗时多少？'],
  );
  assert.equal(built.tier, 'tail');
  const input = String(built.messages[1]!.content);
  assert.match(input, /偏好实测/);
  assert.match(input, /近期用户说法.*这得多久啊/);
  assert.match(input, /追问 2\/5/);
  assert.match(input, /耗时多少/);
  assert.doesNotMatch(input, /## Index/);
});
