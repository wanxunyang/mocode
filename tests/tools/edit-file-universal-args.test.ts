/**
 * edit_file 普适性:任何模型都能用同一个工具。
 *
 * 两个真实问题:
 * 1. 只传 path 就调 edit_file(空编辑)。旧 schema 只 required ['path'],空调用能过校验,
 *    靠 execute 里的文字劝阻;弱模型不看劝阻,于是连续重发同样的空调用。现在由 schema 的
 *    anyOf 直接拦下,并且报错要列出三种模式,而不是一句泛化的 "must match a schema in anyOf"。
 * 2. 各模型的字段命名习惯不同:Anthropic text-editor 用 file_path/old_str/new_str,
 *    部分模型用驼峰 oldString/newString,还有的把 replacements 写成 edits、项内用 old/new。
 *    这些都能无损映射到规范参数,不该因为叫法不同就失败。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeToolOutcome } from '../../src/tools/registry.js';
import type { ToolOutcome } from '../../src/tools/types.js';
import { editFileTool } from '../../src/tools/builtins/edit-file.js';
import '../../src/tools/builtins/index.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';

let root: string;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'mocode-edit-universal-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

async function edit(args: Record<string, unknown>): Promise<ToolOutcome> {
  const prev = setSandboxRoot(root);
  try {
    return await executeToolOutcome('edit_file', JSON.stringify(args));
  } finally {
    setSandboxRoot(prev);
  }
}

function seed(name: string, content: string): string {
  writeFileSync(join(root, name), content);
  return name;
}

function read(name: string): string {
  return readFileSync(join(root, name), 'utf8');
}

test('schema 声明了三种编辑模式的 anyOf 约束', () => {
  const branches = editFileTool.parameters.anyOf;
  assert.ok(Array.isArray(branches), 'edit_file 必须用 anyOf 表达「必须提供编辑内容」');
  assert.equal(branches.length, 3);
  const requiredSets = branches.map((branch) => (branch as { required?: string[] }).required?.join('+'));
  assert.deepEqual(requiredSets, ['old_string+new_string', 'replacements', 'line_start+line_end+new_string']);
});

test('空编辑(只有 path 和 expected_hash)在校验层被拒,报错列出三种模式', async () => {
  const content = 'keep\n';
  const f = seed('empty.txt', content);
  const out = await edit({ path: f, expected_hash: `sha256:${'a'.repeat(64)}` });
  assert.equal(out.status, 'error');
  assert.equal(out.code, 'INVALID_ARGUMENTS');
  // 不是泛化的 anyOf 文案:必须点名三种模式,模型才知道该补什么。
  assert.match(out.output, /old_string/);
  assert.match(out.output, /replacements/);
  assert.match(out.output, /line_start/);
  assert.equal(read(f), content);
});

test('Anthropic text-editor 风格:file_path / old_str / new_str 可直接使用', async () => {
  const f = seed('anthropic.txt', 'alpha\nbeta\n');
  const out = await edit({ file_path: f, old_str: 'beta', new_str: 'BETA' });
  assert.equal(out.status, 'success', out.output);
  assert.equal(read(f), 'alpha\nBETA\n');
});

test('驼峰命名:oldString / newString 可直接使用', async () => {
  const f = seed('camel.txt', 'one\ntwo\n');
  const out = await edit({ path: f, oldString: 'two', newString: '2' });
  assert.equal(out.status, 'success', out.output);
  assert.equal(read(f), 'one\n2\n');
});

test('replacements 的别名 edits 与项内 old/new 可直接使用', async () => {
  const f = seed('aliases.txt', 'a\nb\nc\n');
  const out = await edit({
    path: f,
    edits: [
      { old: 'a', new: 'A' },
      { old: 'c', new: 'C' },
    ],
  });
  assert.equal(out.status, 'success', out.output);
  assert.equal(read(f), 'A\nb\nC\n');
});

test('同时给两种模式仍然被拒(互斥规则不变)', async () => {
  const f = seed('exclusive.txt', 'q\n');
  const out = await edit({ path: f, old_string: 'q', new_string: 'r', line_start: 1, line_end: 1 });
  assert.equal(out.status, 'error');
  assert.equal(read(f), 'q\n');
});
