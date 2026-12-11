import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLAUSE_LIMIT,
  CLAUSE_MAX_CHARS,
  ORIGINAL_MAX_CHARS,
  composeTaskContract,
  oneLine,
} from '../../src/agent/task-contract.js';

test('oneLine: 折叠空白、去首尾、超长截断并留省略号', () => {
  assert.equal(oneLine('  a   b\n\tc  '), 'a b c');
  const long = 'x'.repeat(CLAUSE_MAX_CHARS + 50);
  const cut = oneLine(long);
  assert.equal(cut.length, CLAUSE_MAX_CHARS);
  assert.ok(cut.endsWith('…'));
});

test('composeTaskContract: 没有补充时不注入任何东西', () => {
  assert.equal(composeTaskContract({ original: 'build a login page', updates: [] }), '');
  // 纯空白补充同样不算一条条款。
  assert.equal(composeTaskContract({ original: 'a', updates: ['   ', '\n\t'] }), '');
  // 修订比对段只在真有补充时出现：单轮任务不该为此付任何 token。
  assert.equal(composeTaskContract({ original: 'a', updates: ['  '] }), '');
});

test('composeTaskContract: 原始需求与补充按到达顺序编号', () => {
  const text = composeTaskContract({
    original: 'build a login page',
    updates: ['use Chinese', 'add captcha'],
  });
  assert.match(text, /^## Current task contract$/m);
  assert.match(text, /Original request: build a login page/);
  assert.match(text, /\[1\] use Chinese/);
  assert.match(text, /\[2\] add captcha/);
  // 后到的必须排在先到的之后（模型按顺序读「谁覆盖谁」）。
  assert.ok(text.indexOf('[1] use Chinese') < text.indexOf('[2] add captcha'));
  assert.match(text, /These updates are clauses of the same task, not separate tasks\./);
});

test('composeTaskContract: 有补充时要求先做修订比对', () => {
  const text = composeTaskContract({ original: 'build a login page', updates: ['use Chinese'] });
  assert.match(text, /^## Re-reading the request$/m);
  // 三种落点各有判据：替换、追加、判不出来就问。
  assert.match(text, /the earlier statement is replaced/);
  assert.match(text, /keep everything earlier in force/);
  assert.match(text, /say so and ask, do not guess/);
  // 判据必须排在清单之后——先给事实，再给比对要求。
  assert.ok(text.indexOf('[1] use Chinese') < text.indexOf('## Re-reading the request'));
});

test('composeTaskContract: 不收归与 liveUpdateReminder 重复的裁决规则', () => {
  // 冲突覆盖、不许重启、换任务条件由 liveUpdateReminder 常驻承担；两段同时出现时重复即互相稀释。
  const text = composeTaskContract({ original: 'o', updates: ['u'] });
  assert.doesNotMatch(text, /superseded clause is void/);
  assert.doesNotMatch(text, /do not restart because a clause arrived/);
  assert.doesNotMatch(text, /Only replace the original task/);
});

test('composeTaskContract: 续接历史会话时改用「见上文」措辞', () => {
  const text = composeTaskContract({ original: '', updates: ['tighten the scope'] });
  assert.match(text, /Original request: the first user turn of this conversation/);
  assert.doesNotMatch(text, /Original request: \n/);
});

test('composeTaskContract: 超过上限只保留最近的若干条，并说明省略了几条', () => {
  const updates = Array.from({ length: CLAUSE_LIMIT + 3 }, (_, i) => `update ${i + 1}`);
  const text = composeTaskContract({ original: 'original', updates });
  // 最早的三条不上桌，但只要出现在契约段之外的历史里就没丢信息。
  assert.doesNotMatch(text, /\[1\] update 1\n/);
  assert.match(text, /3 earlier updates still in the conversation above/);
  // 编号用「第几条补充」而不是「第几行显示」。
  assert.match(text, /\[4\] update 4/);
  assert.match(text, new RegExp(`\\[${CLAUSE_LIMIT + 3}\\] update ${CLAUSE_LIMIT + 3}`));
  const shown = text.match(/^ {2}\[\d+\] /gm) ?? [];
  assert.equal(shown.length, CLAUSE_LIMIT);
});

test('composeTaskContract: 只省略一条时用单数措辞', () => {
  const updates = Array.from({ length: CLAUSE_LIMIT + 1 }, (_, i) => `update ${i + 1}`);
  const text = composeTaskContract({ original: 'original', updates });
  assert.match(text, /1 earlier update still in the conversation above/);
  assert.doesNotMatch(text, /1 earlier updates/);
});

test('composeTaskContract: 原始需求按 ORIGINAL_MAX_CHARS 截断，但补充不受影响', () => {
  const longOriginal = 'a'.repeat(ORIGINAL_MAX_CHARS + 100);
  const text = composeTaskContract({ original: longOriginal, updates: ['short clause'] });
  assert.match(text, /\[1\] short clause/);
  const originalLine = text.split('\n').find((line) => line.startsWith('Original request: '))!;
  assert.equal(originalLine.length, 'Original request: '.length + ORIGINAL_MAX_CHARS);
  assert.ok(originalLine.endsWith('…'));
});

test('composeTaskContract: limit 可覆盖，便于测试与将来的配置化', () => {
  const text = composeTaskContract({ original: 'o', updates: ['a', 'b', 'c'], limit: 2 });
  assert.doesNotMatch(text, /\[1\] a/);
  assert.match(text, /1 earlier update still in the conversation above/);
  assert.match(text, /\[2\] b/);
  assert.match(text, /\[3\] c/);
});
