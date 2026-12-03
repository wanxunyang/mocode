/**
 * grep 的 `path` 参数。
 *
 * 背景:模型本能地传 `path` 限定到单文件/单目录,但 schema 里一直没有它,ajv 又不开
 * additionalProperties 拦截 —— 参数被静默丢弃,搜索退化成全仓扫描。真实会话里因此出现
 * 「限定单文件的 grep 跑了 65.9 秒」,而同一条 rg 直接跑只要 0.03s。本文件锁住 path 生效。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { grepTool } from '../../src/tools/builtins/grep.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';

let root: string;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'mocode-grep-path-'));
  mkdirSync(join(root, 'src', 'deep'), { recursive: true });
  mkdirSync(join(root, 'other'), { recursive: true });
  writeFileSync(join(root, 'src', 'target.ts'), 'export const needle = 1;\n');
  writeFileSync(join(root, 'src', 'deep', 'nested.ts'), 'const nestedNeedle = 2;\n');
  writeFileSync(join(root, 'other', 'target.ts'), 'export const needle = 3;\n');
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

async function run(args: Record<string, unknown>): Promise<string> {
  const prev = setSandboxRoot(root);
  try {
    const out = await grepTool.execute(args);
    return typeof out === 'string' ? out : out.output;
  } finally {
    setSandboxRoot(prev);
  }
}

test('grep path: 文件根只搜该文件', async () => {
  const out = await run({ pattern: 'needle', path: 'src/target.ts' });
  assert.match(out, /src\/target\.ts/);
  assert.ok(!/other\/target\.ts/.test(out), 'path 指向单文件时不得搜到其它同名文件');
  // 输出口径与 glob 一致:相对路径,不带临时目录前缀。
  assert.ok(!out.includes(root.replace(/\\/g, '/')), '输出不应出现绝对路径');
});

test('grep path: 目录根递归搜索且不越界', async () => {
  // (?i):rg 默认区分大小写，而样例里 needle / nestedNeedle 大小写不同。
  const out = await run({ pattern: '(?i)needle', path: 'src' });
  assert.match(out, /src\/target\.ts/);
  assert.match(out, /src\/deep\/nested\.ts/);
  assert.ok(!/other\/target\.ts/.test(out), 'path 指向目录时不得搜到兄弟目录');
});

test('grep path + mode=files: 文件根返回该文件', async () => {
  const out = await run({ pattern: 'needle', path: 'other/target.ts', mode: 'files' });
  assert.match(out, /other\/target\.ts/);
  assert.ok(!/src\/target\.ts/.test(out));
});

test('grep path + glob: 两者同时生效', async () => {
  const out = await run({ pattern: '(?i)needle', path: 'src', glob: '**/*.ts', mode: 'files' });
  assert.match(out, /src\/target\.ts/);
  assert.match(out, /src\/deep\/nested\.ts/);
});

test('grep path: 不存在的路径按零命中返回,不抛错', async () => {
  const out = await run({ pattern: 'needle', path: 'src/does-not-exist.ts' });
  assert.match(out, /无匹配|No match/i);
});
