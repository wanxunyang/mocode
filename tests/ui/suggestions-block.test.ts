// 内容区「下一步候选」块的行登记 / 回读定位 / 点击命中。
//
// 这块的可靠性全在「行文本 → 候选下标」这一跳上：点了要填进输入框的必须是被点那条，
// 而不是同一行里出现的文件名（候选文本常带 `config.ts`、`npm test`）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  beginSuggestionBlock,
  currentSuggestionBlock,
  locateSuggestionBlock,
  renderSuggestionLines,
  resetSuggestionBlock,
  suggestionIndexAtLine,
} from '../../src/ui/suggestions-block.js';

/**
 * 用渲染结果的 **plain** 行造一个假缓冲:真实 `lineTextAt` 返回的是剥色 + trimEnd 的文本,
 * 拿带 ANSI 的 `lines` 去造缓冲只会测到一个真实环境里不存在的形态。
 */
function bufferWith(prefix: string[], plain: string[]): { getLine: (abs: number) => string | null; total: number } {
  const rows = [...prefix, ...plain];
  return { getLine: (abs) => rows[abs] ?? null, total: rows.length };
}

test('渲染:头行 + 每条一行,plain 与带色行一一对应', () => {
  const { lines, plain } = renderSuggestionLines([{ text: '给 config.ts 补测试' }, { text: '提交代码' }], 100);
  assert.equal(lines.length, 3);
  assert.equal(plain.length, 3);
  plain.slice(1).forEach((text, i) => {
    assert.ok(text.startsWith(`${i + 1}) `), `第 ${i + 1} 条应带序号前缀`);
  });
  // 带色行里除了 ANSI 之外必须含同一段文本,否则回读定位永远匹配不上。
  assert.ok(lines[1]!.includes('给 config.ts 补测试'));
});

test('定位:按行文本找回候选块,前缀无关;块被改写后放弃', () => {
  resetSuggestionBlock();
  const items = [{ text: '补测试' }, { text: '提交代码' }];
  const { plain } = renderSuggestionLines(items, 100);
  const block = beginSuggestionBlock(items, plain);
  const buffer = bufferWith(['上一轮输出', ''], plain);
  // 块头在缓冲第 2 行(0-based),前后都有内容。
  assert.equal(locateSuggestionBlock(buffer.getLine, buffer.total, block), 2);

  // 行号漂了(上面又写了两行)也还能找回:定位靠文本而不是记下的行号。
  const shifted = bufferWith(['上一轮输出', '', '又一行', ''], plain);
  assert.equal(locateSuggestionBlock(shifted.getLine, shifted.total, block), 4);

  // 块被改写过(行文本对不上)→ 宁可放弃,也不要在陌生位置插删。
  const tampered = bufferWith(['上一轮输出', ''], [plain[0]!, '1) 换了一条', plain[2]!]);
  assert.equal(locateSuggestionBlock(tampered.getLine, tampered.total, block), null);

  // 扫描窗口只有尾部 40 行:块后面又堆了很多新内容时匹配不到,别去改一段老内容。
  const buried = bufferWith([], [...plain, ...Array.from({ length: 60 }, () => '之后的新输出')]);
  assert.equal(locateSuggestionBlock(buried.getLine, buried.total, block), null);
});

test('点击命中:整行映射回候选下标;头行与无关行返回 null', () => {
  resetSuggestionBlock();
  const items = [{ text: '给 config.ts 补测试' }, { text: '提交代码' }];
  const { plain } = renderSuggestionLines(items, 100);
  // 头行在 abs 0,两条候选在 1 / 2。
  const buffer = bufferWith([], plain);
  beginSuggestionBlock(items, plain);

  assert.equal(suggestionIndexAtLine(buffer.getLine, 1), 0);
  assert.equal(suggestionIndexAtLine(buffer.getLine, 2), 1);
  // 头行不是候选：点它不该填任何东西。
  assert.equal(suggestionIndexAtLine(buffer.getLine, 0), null);
  assert.equal(suggestionIndexAtLine(buffer.getLine, 99), null);
});

test('reset 之后同文本的旧行不再命中(切轮后残留行不该还能点)', () => {
  const items = [{ text: '提交代码' }];
  const { plain } = renderSuggestionLines(items, 100);
  const buffer = bufferWith([], plain);
  beginSuggestionBlock(items, plain);
  assert.equal(suggestionIndexAtLine(buffer.getLine, 1), 0);
  resetSuggestionBlock();
  assert.equal(currentSuggestionBlock(), null);
  assert.equal(suggestionIndexAtLine(buffer.getLine, 1), null);
});
