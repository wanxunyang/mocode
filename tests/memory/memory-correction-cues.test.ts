/**
 * R1.1 用户纠正捕获:确定性线索扫描。
 *
 * 为什么需要这一层:真实库 `memory.log` 里 `纠正` 一次都没出现过,而提示词⑨已经写过两版。
 * 通道本身是通的(`corrections` 桶有实现、有测试),问题是**供料不可见**——与 R3 当年
 * trigger 覆盖率为 0 完全同型:提示词允许一件事,不代表模型会在一段几千字的转录里主动
 * 逐行去找它。把候选句子直接摆到眼前,把「自助发现」降级成「二选一判断」。
 *
 * 这里钉住四条边界:
 *  1. 只扫 **user** 行——assistant 的「不对」不是用户在纠正自己;
 *  2. 只认线索词,不做任何语义判断(判断仍全交给模型);
 *  3. 最近的在前、去重、封顶(线索段是紧邻指令的位置,不能变成第二份转录);
 *  4. 零线索时整段不出现——常态零噪音,否则每次反思都多一段空壳。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractCorrectionCues, correctionCueSection } from '../../src/memory/reflect.js';

test('extractCorrectionCues: 只认 user 行,assistant 的同样措辞不算', () => {
  const transcript = [
    'assistant: 不对,你应该先跑 typecheck',
    'user: 不对,我现在住杭州了',
    'tool: 输出里提到 不对 这个词再多也不算',
  ].join('\n');
  const cues = extractCorrectionCues(transcript);
  assert.deepEqual(cues, ['不对,我现在住杭州了']);
});

test('extractCorrectionCues: 无线索词的用户行不入选', () => {
  const transcript = ['user: 帮我看一下这个文件', 'user: 继续'].join('\n');
  assert.deepEqual(extractCorrectionCues(transcript), []);
});

test('extractCorrectionCues: 最近的在前,超长截断,去重,封顶 3 条', () => {
  const long = '我说的是' + '很长的补充说明'.repeat(40);
  const transcript = [
    'user: 不对,第一次纠正',
    'user: 别这样,第二次纠正',
    long,
    'user: 我更喜欢短一点的回复',
    'user: 不对,第一次纠正',
  ].join('\n');
  const cues = extractCorrectionCues(transcript);
  assert.equal(cues.length, 3, '封顶 3 条');
  // 倒序扫描:最后一行(与第一行重复)→ 去重后应只剩一次
  assert.equal(cues.filter((c) => c.includes('第一次纠正')).length, 1);
  assert.ok(cues.some((c) => c.includes('短一点的回复')));
  for (const c of cues) assert.ok(c.length <= 161, `线索过长:${c.length}`);
});

test('correctionCueSection: 无线索返回空串(常态零噪音)', () => {
  assert.equal(correctionCueSection([]), '');
});

test('correctionCueSection: 有线索时明确「这是线索不是结论」并给出宁缺勿猜的判据', () => {
  const section = correctionCueSection(['不对,我现在住杭州了']);
  assert.match(section, /Possible user corrections/);
  assert.match(section, /NOT conclusions/, '必须说明这是线索而非已判定的纠正');
  assert.match(section, /unrelated to this task|OMIT|omit/i, '必须给出「不确定就留空」的判据');
  assert.match(section, /不对,我现在住杭州了/);
});
