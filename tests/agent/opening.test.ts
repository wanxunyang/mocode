import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOpeningSection } from '../../src/agent/opening.js';

test('buildOpeningSection: 没有开场时返回空串（step>0 的静默步不注入）', () => {
  assert.equal(buildOpeningSection(undefined), '');
});

test('buildOpeningSection: 两种 mode 共用骨架，但说的是两件事', () => {
  const initial = buildOpeningSection('initial');
  const steering = buildOpeningSection('steering');
  assert.match(initial, /^## Opening analysis/);
  assert.match(steering, /^## Steering opening/);
  // 骨架共用：都要求说完就闭嘴。
  assert.match(initial, /work silently\.$/);
  assert.match(steering, /work silently\.$/);
  // 但内容必须分开：initial 说的是「我要先做什么」，steering 说的是「这条补充动了哪一点」。
  assert.match(initial, /what you will check or change first/);
  assert.match(steering, /what it changes in the current work/);
  assert.match(steering, /which prior analysis, changes, or results remain valid/);
  assert.notEqual(initial, steering);
});

test('buildOpeningSection: steering 是硬要求，不得退回「需要工具才说」', () => {
  const steering = buildOpeningSection('steering');
  assert.match(steering, /MUST begin/);
  assert.doesNotMatch(steering, /If you need tools/);
  // 空确认不合格这条必须在文案里说清，否则模型会用「好的，明白了」交差。
  assert.match(steering, /bare acknowledgement/);
});

test('buildOpeningSection: 提示词里不出现任何示范句式', () => {
  // 用户明确否决过「把例句当模板」：文案只规定要说什么，不给可以照抄的句子。
  for (const mode of ['initial', 'steering'] as const) {
    const text = buildOpeningSection(mode);
    assert.doesNotMatch(text, /收到|我已收到/);
    assert.doesNotMatch(text, /I received your update/);
    assert.doesNotMatch(text, /e\.g\.|for example/i);
  }
});

test('buildOpeningSection: initial 不得退回条件句（开场白整体消失过的回归点）', () => {
  const initial = buildOpeningSection('initial');
  assert.match(initial, /you MUST output exactly one short visible sentence/);
  assert.doesNotMatch(initial, /only when/i);
});

test('buildOpeningSection: 首步按请求产物和实际未知点走最短路径', () => {
  const initial = buildOpeningSection('initial');
  // 删除 initialOpening 的范围控制时本测试必须失败；不是只测现有 shortest-path 总纲。
  assert.match(initial, /requested deliverables/);
  assert.match(initial, /first action that directly advances delivery/);
  assert.match(initial, /unknown.*next action/);
  assert.match(initial, /as soon as the target and effect are clear/);
  assert.match(initial, /Do not survey the repository/);
  assert.match(initial, /Multiple requested artifacts for one logical change/);
  assert.match(initial, /does not justify broader exploration/);
  assert.match(initial, /no new plan/);
  // steering 的既有语义不被首轮控界规则污染。
  assert.doesNotMatch(buildOpeningSection('steering'), /Do not survey the repository/);
});
