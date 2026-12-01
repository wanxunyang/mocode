/**
 * codeEncoder 的改写窗口。
 *
 * 该编码器只服务 read_file(见 context/classifier.ts 的 BY_NAME)。它被接进
 * age-aware 的 sweep 通道后,「什么时候允许改写」成了承重不变量:
 *  - 首读是模型对该文件的 ground truth,必须逐字节原样返回;
 *  - 非 JS/TS 没有可折叠结构,同样原样返回;
 *  - 只有「冷区 + 同一文件二次读 + JS/TS」才折叠 import 块与函数体;
 *  - 行号永远保留,edit_file 的行定位不受影响。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { codeEncoder } from '../../src/context/encoders/code.js';
import type { EncoderInput } from '../../src/context/types.js';

function readFileOutput(path: string, body: string[]): string {
  const header = `[artifact source=read_file path=${path} hash=sha256:${'a'.repeat(64)}]`;
  const lines = body.map((line, index) => `${String(index + 1).padStart(6, ' ')}\t${line}`);
  return [header, ...lines].join('\n');
}

const JS_BODY = [
  "import { alpha } from './alpha.js';",
  "import { beta } from './beta.js';",
  "import { gamma } from './gamma.js';",
  "import { delta } from './delta.js';",
  '',
  'export function computeThings(input: string): string {',
  '  const trimmed = input.trim();',
  '  const upper = trimmed.toUpperCase();',
  '  const parts = upper.split(" ");',
  '  const joined = parts.join("-");',
  '  const padded = joined.padStart(24, "x");',
  '  const sliced = padded.slice(0, 16);',
  '  const checksum = sliced.length + parts.length;',
  '  return `${sliced}:${checksum}`;',
  '}',
];

function input(overrides: Partial<EncoderInput> = {}): EncoderInput {
  return {
    toolName: 'read_file',
    output: readFileOutput('/workspace/src/service.ts', JS_BODY),
    args: { path: 'src/service.ts' },
    budget: 32_000,
    age: 3,
    isCold: true,
    isFirstRead: false,
    phase: 'sweep',
    ...overrides,
  };
}

test('codeEncoder: 首读逐字节原样返回(不折叠空行,不改写任何内容)', () => {
  const req = input({ isFirstRead: true });
  const out = codeEncoder.encode(req);
  assert.equal(out.text, req.output);
  assert.equal(out.meta?.note, 'no change');
});

test('codeEncoder: 非 JS/TS 文件即使冷区二次读也原样返回', () => {
  const req = input({ args: { path: 'docs/design.md' } });
  const out = codeEncoder.encode(req);
  assert.equal(out.text, req.output);
});

test('codeEncoder: push 阶段与热区都不改写', () => {
  assert.equal(codeEncoder.encode(input({ phase: 'push' })).text, input({ phase: 'push' }).output);
  assert.equal(codeEncoder.encode(input({ isCold: false })).text, input({ isCold: false }).output);
  assert.equal(codeEncoder.encode(input({ age: 1 })).text, input({ age: 1 }).output);
});

test('codeEncoder: 冷区二次读 JS 折叠 import 块与函数体', () => {
  const req = input();
  const out = codeEncoder.encode(req);
  assert.ok(out.text.length < req.output.length, '必须真的更短');
  assert.match(out.text, /import lines folded/);
  assert.match(out.text, /function-body lines folded/);
});

test('codeEncoder: 折叠不会重编号,保留下来的每行都与原文逐字一致', () => {
  const req = input();
  const out = codeEncoder.encode(req);
  const original = new Map<string, string>();
  for (const line of req.output.split('\n')) {
    const match = /^(\s*\d+)\t/.exec(line);
    if (match) original.set(match[1].trim(), line);
  }
  assert.ok(original.size > 0);
  for (const line of out.text.split('\n')) {
    const match = /^(\s*\d+)\t/.exec(line);
    if (!match) continue;
    assert.equal(line, original.get(match[1].trim()), `行号 ${match[1]} 的内容被改动了`);
  }
});
