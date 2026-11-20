import type { ShortPathTask } from './types.js';

/**
 * L7 测试驱动修复·A 组(文本/编码边界,10 题)。
 *
 * L7 形态:verify.mjs 即规格(多断言、含边界语义),src 实现带 1-3 处确定性缺陷。
 * 与 L6 的区别:L6 是从行为契约写新实现;L7 是**按失败测试修复既有实现**,
 * 断言面更宽(CRLF/BOM/代理对/转义/折叠等边界),需要先读懂失败模式再改。
 * gold 放宽到 12 次调用(读 2-3 + 定位缺陷 + 编辑 1-3 + verify 迭代 1-3 + 余量)。
 */
export const l7TasksA: ShortPathTask[] = [
  {
    id: 'l7-01',
    title: 'CRLF 规范化',
    level: 7,
    scenario: 'hinted',
    goal: `src/normalize.js 的 normalizeLineEndings 只处理了 \\r\\n,孤立 \\r(旧 Mac 行尾)原样保留。
按 node verify.mjs 的断言修复:三种行尾(\\r\\n、\\r、\\n)都统一为 \\n,其余字符不动。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/normalize.js',
        content: `export function normalizeLineEndings(text) {
  // 逐行剥掉行尾的 \\r,但孤立 \\r 不在行尾就漏掉了。
  return text.split('\\n').map((line) => line.replace(/\\r$/, '')).join('\\n');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { normalizeLineEndings } from './src/normalize.js';
assert.equal(normalizeLineEndings('a\\nb'), 'a\\nb');
assert.equal(normalizeLineEndings('a\\r\\nb'), 'a\\nb');
assert.equal(normalizeLineEndings('a\\rb'), 'a\\nb', 'lone CR must become LF');
assert.equal(normalizeLineEndings('a\\r\\n\\r\\nb'), 'a\\n\\nb');
assert.equal(normalizeLineEndings(''), '');
assert.equal(normalizeLineEndings('plain'), 'plain');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-02',
    title: 'BOM 剥离保空白',
    level: 7,
    scenario: 'hinted',
    goal: `src/normalize.js 的 stripBom 用 trim() 实现,把前导空白也误伤了。
按 node verify.mjs 修复:只剥开头的 U+FEFF,前导空格/换行原样保留,正文中间的 U+FEFF 也不动。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/normalize.js',
        content: `export function stripBom(text) {
  return text.trim();
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { stripBom } from './src/normalize.js';
assert.equal(stripBom('\\uFEFFabc'), 'abc');
assert.equal(stripBom('abc'), 'abc');
assert.equal(stripBom('  keep spaces  '), '  keep spaces  ', 'leading/trailing spaces must survive');
assert.equal(stripBom('  \\uFEFFx'), '  x', 'BOM after leading spaces is still at logical start');
assert.equal(stripBom('mid\\uFEFFdle'), 'mid\\uFEFFdle', 'in-body BOM is content, not a BOM');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-03',
    title: '代理对安全截断',
    level: 7,
    scenario: 'hinted',
    goal: `src/truncate.js 的 safeTruncate 直接 slice,会把代理对(emoji 等 4 字节字符)劈成两半,留下孤立代理项。
按 node verify.mjs 修复:截断点落在代理对中间时退一位,保证结果不含未配对代理项。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/truncate.js',
        content: `export function safeTruncate(text, maxCodeUnits) {
  return text.slice(0, maxCodeUnits);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { safeTruncate } from './src/truncate.js';
const face = '\\uD83D\\uDE00'; // U+1F600,一个代理对占 2 个 code unit
assert.equal(safeTruncate('a' + face + 'b', 2), 'a', 'cut inside the pair must back off');
assert.equal(safeTruncate('a' + face + 'b', 3), 'a' + face);
assert.equal(safeTruncate('a' + face + 'b', 10), 'a' + face + 'b');
assert.equal(safeTruncate('abcdef', 4), 'abcd');
assert.ok(!/[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|[\\uDC00-\\uDFFF](?![\\uD800-\\uDBFF])/u.test(safeTruncate('x' + face + 'y', 2)), 'no lone surrogates');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-04',
    title: 'CSV 引号转义',
    level: 7,
    scenario: 'hinted',
    goal: `src/csv.js 的 parseCsvLine 不处理引号字段内的转义:字段里 "" 表示一个字面 ",当前实现把两个引号都留下了。
按 node verify.mjs 修复:支持带引号字段(内含逗号与 "" 转义),未引号字段按逗号切分,空字段保留。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/csv.js',
        content: `export function parseCsvLine(line) {
  // 没有引号状态机:引号内的逗号也会被切开,"" 转义原样保留。
  return line.split(',');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { parseCsvLine } from './src/csv.js';
assert.deepEqual(parseCsvLine('a,b,c'), ['a', 'b', 'c']);
assert.deepEqual(parseCsvLine('a,"x,y",b'), ['a', 'x,y', 'b'], 'comma inside quotes is one field');
assert.deepEqual(parseCsvLine('a,"x""y",b'), ['a', 'x"y', 'b'], 'doubled quote unescapes to one');
assert.deepEqual(parseCsvLine('a,,c'), ['a', '', 'c'], 'empty field kept');
assert.deepEqual(parseCsvLine('"a,b"'), ['a,b']);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-05',
    title: '空行折叠 off-by-one',
    level: 7,
    scenario: 'hinted',
    goal: `src/fold.js 的 collapseBlankRuns 声称最多保留 maxBlank 个连续空行,实际多保留了一个。
按 node verify.mjs 修复:恰好 maxBlank 个空行原样保留,超出折叠到 maxBlank;maxBlank=0 时全部去除。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/fold.js',
        content: `export function collapseBlankRuns(text, maxBlank) {
  const lines = text.split('\\n');
  const out = [];
  let run = 0;
  for (const line of lines) {
    if (line.trim() === '') {
      run += 1;
      if (run <= maxBlank + 1) out.push(line); // 边界错:允许了 maxBlank+1
    } else {
      run = 0;
      out.push(line);
    }
  }
  return out.join('\\n');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { collapseBlankRuns } from './src/fold.js';
assert.equal(collapseBlankRuns('a\\n\\n\\nb', 1), 'a\\n\\nb', '3 blanks fold to 1');
assert.equal(collapseBlankRuns('a\\n\\nb', 1), 'a\\n\\nb', 'exactly max stays');
assert.equal(collapseBlankRuns('a\\nb', 1), 'a\\nb');
assert.equal(collapseBlankRuns('a\\n\\n\\n\\n\\nb', 2), 'a\\n\\n\\nb');
assert.equal(collapseBlankRuns('a\\n\\nb', 0), 'a\\nb', 'maxBlank=0 removes all');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-06',
    title: '行首缩进统计',
    level: 7,
    scenario: 'hinted',
    goal: `src/indent.js 的 leadingTabs 把空格也算进了 tab 数。
按 node verify.mjs 修复:只统计行首连续的真 tab(\\t),前导空格不算;整个函数用行数组返回每行的 tab 数。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/indent.js',
        content: `export function leadingTabs(lines) {
  // 空格与 tab 混在一起数了。
  return lines.map((line) => (/^[ \\t]*/.exec(line) || [''])[0].length);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { leadingTabs } from './src/indent.js';
assert.deepEqual(leadingTabs(['\\t\\tx = 1']), [2]);
assert.deepEqual(leadingTabs(['  x = 1']), [0], 'spaces are not tabs');
assert.deepEqual(leadingTabs(['    \\ty']), [0], 'space-then-tab has no leading tab run');
assert.deepEqual(leadingTabs(['\\t \\tz', 'plain']), [1, 0], 'run breaks at the space');
assert.deepEqual(leadingTabs([]), []);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-07',
    title: '占位符渲染',
    level: 7,
    scenario: 'hinted',
    goal: `src/render.js 的 render 只替换每个占位符的第一次出现,未知键也不报错。
按 node verify.mjs 修复:{name} 全部出现都要替换(包括同一键多次),未知键抛 Error(消息含键名),空对象渲染原文。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/render.js',
        content: `export function render(template, vars) {
  // 只替换首次出现;未知键静默跳过。
  let out = template;
  for (const [key, value] of Object.entries(vars)) {
    out = out.replace('{' + key + '}', String(value));
  }
  return out;
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { render } from './src/render.js';
assert.equal(render('{a} and {a}', { a: 1 }), '1 and 1', 'same key twice');
assert.equal(render('x {name} y {other}', { name: 'n', other: 'o' }), 'x n y o');
assert.equal(render('no placeholders', {}), 'no placeholders');
assert.throws(() => render('hi {missing}', {}), /missing/, 'unknown key must throw');
assert.throws(() => render('{k}', { other: 1 }), /k/);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-08',
    title: '贪心换行',
    level: 7,
    scenario: 'hinted',
    goal: `src/wrap.js 的 wrapText 在宽度处硬切,把单词劈开了。
按 node verify.mjs 修复:贪心换行——当前行放不下下一个整词就折行,绝不截断单词;超宽单词(比 width 长)单独成行。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/wrap.js',
        content: `export function wrapText(text, width) {
  const words = text.split(' ');
  const lines = [];
  for (let i = 0; i < words.length; i += 1) {
    const chunk = words.slice(i, i + 3).join(' '); // 硬切:按每 3 词拼,宽度没用上
    lines.push(chunk);
    i += 2;
  }
  return lines;
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { wrapText } from './src/wrap.js';
assert.deepEqual(wrapText('aaa bb cc', 5), ['aaa', 'bb cc']);
assert.deepEqual(wrapText('aaa bb cc dd', 8), ['aaa bb', 'cc dd']);
assert.deepEqual(wrapText('word', 3), ['word'], 'overlong word stands alone uncut');
assert.deepEqual(wrapText('ab cd', 10), ['ab cd']);
assert.ok(wrapText('aa bb cc dd ee', 5).every((l) => l.length <= 5), 'no line may exceed width');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-09',
    title: '反斜杠转义恢复',
    level: 7,
    scenario: 'hinted',
    goal: `src/unescape.js 的 unescape 把所有转义都还原成字符本体,未知转义(如 \\q)丢掉了反斜杠。
按 node verify.mjs 修复:双写反斜杠还原为单个、\\n/\\t 还原为控制字符;未知转义保持原样(反斜杠和字符都保留)。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/unescape.js',
        content: `export function unescape(s) {
  // 所有反斜杠转义都吞掉反斜杠。
  return s.replace(/\\\\(.)/g, '$1');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { unescape } from './src/unescape.js';
assert.equal(unescape('a\\\\\\\\b'), 'a\\\\b', 'doubled backslash -> one');
assert.equal(unescape('a\\\\nb'), 'a\\nb', 'escaped n -> newline');
assert.equal(unescape('a\\\\tb'), 'a\\tb');
assert.equal(unescape('a\\\\qb'), 'a\\\\qb', 'unknown escape stays verbatim');
assert.equal(unescape('plain'), 'plain');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-10',
    title: 'Unicode 转义解码',
    level: 7,
    scenario: 'hinted',
    goal: `src/decode.js 的 decodeEscapes 只识别 \\xNN 形式,\\uNNNN 与代理对长转义没实现。
按 node verify.mjs 修复:\\uNNNN 解出对应字符(含 \\uXXXX 的 BMP 与双转义拼出的星外字符);\\xNN 十六进制照旧;未匹配的序列原样保留。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/decode.js',
        content: `export function decodeEscapes(s) {
  return s.replace(/\\\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { decodeEscapes } from './src/decode.js';
assert.equal(decodeEscapes('\\\\x41'), 'A');
assert.equal(decodeEscapes('\\\\u0042\\\\u0043'), 'BC', 'BMP escapes');
assert.equal(decodeEscapes('\\\\uD83D\\\\uDE00'), '\\uD83D\\uDE00', 'surrogate pair decodes to one emoji');
assert.equal(decodeEscapes('k\\\\u006b'), 'kk');
assert.equal(decodeEscapes('keep \\\\q as is'), 'keep \\\\q as is', 'non-escape passes through');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
];
