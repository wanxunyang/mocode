/**
 * 输出纪律段(B)的单元测试。
 *
 * 这段每步都注入请求尾部,所以测试盯两件事:
 *  1. 关键约束在场(去冗余、保否定词与原文、例外场景);
 *  2. 文本足够短——它按 step 计费,膨胀会吃掉收益。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOutputDisciplineBody,
  buildOutputDisciplineSection,
  buildSilentWorkSection,
} from '../../src/agent/output-discipline.js';

test('Output discipline 段含标题与关键约束', () => {
  const section = buildOutputDisciplineSection();
  assert.ok(section.startsWith('## Output discipline\n'));
  assert.match(section, /Drop filler, pleasantries/);
  // 「别宣告下一步」只在 Silent work 出现一次:两条同义禁令会让模型挑更「显得有价值」的那条。
  assert.doesNotMatch(section, /Do not announce the next call/);
  assert.match(section, /One idea per sentence/);
  // 保精度:绝不允许压缩掉否定词与逐字原文。
  assert.match(section, /Never drop negatives, numbers, units, paths, or exact error strings/);
  // 例外场景:安全警告 / 不可逆确认 / 有序步骤。
  assert.match(section, /warnings, irreversible confirmations, and ordered steps/);
});

test('Silent work 段是可判定的闭集,并点名禁止进度汇报', () => {
  const section = buildSilentWorkSection();
  assert.ok(section.startsWith('## Silent work\n'));
  // 允许出正文的四种情况必须逐条在场(闭集,不给「material findings」这种可自解释的缝)。
  assert.match(section, /emit no visible prose/);
  assert.match(section, /you need the user to decide something/);
  assert.match(section, /the user asked a direct question/);
  assert.match(section, /a tool failed and you cannot recover/);
  assert.match(section, /the turn is over — write the final report/);
  assert.match(section, /Forbidden during tool work: progress reports/);
  assert.match(section, /restating a point already made in this turn/);
  // 冲突裁决:与 Output discipline 同时适用时本段优先。
  assert.match(section, /this section wins/);
  // 旧的愿望式表述不得回潮。
  assert.doesNotMatch(section, /material findings for the final report\)/);
});

test('Output discipline 文本保持精简(每步都要付这段 token)', () => {
  const body = buildOutputDisciplineBody();
  const lines = body.split('\n').filter((line) => line.trim().length > 0);
  assert.ok(lines.length <= 6, `行数应 ≤6,实际 ${lines.length}`);
  assert.ok(body.length <= 600, `正文长度应 ≤600 字符,实际 ${body.length}`);
});
