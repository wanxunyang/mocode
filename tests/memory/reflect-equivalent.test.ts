import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setChatCreateImpl } from '../../src/llm/index.js';
import { runReflection } from '../../src/memory/reflect.js';
import { loadAll, saveEntry } from '../../src/memory/store.js';

test('R23: conservative reflection coalescing vs saveEntry baseline', async () => {
  const cwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), 'mocode-r23-'));
  const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    process.env.HOME = process.env.USERPROFILE = root;
    const variants = ['用户喜欢简洁回复', '用户喜欢简洁回复。', '用户喜欢 简洁回复'];
    const candidates = [...variants, '用户不喜欢简洁回复', '用户喜欢详细回复', '用户使用相机。'].map((summary, i) => ({
      name: `sample-${i}`,
      summary,
      body: summary,
    }));
    const global = { name: 'global-camera', summary: '用户使用相机', body: '用户使用相机', scope: 'global' } as const;
    assert.ok(saveEntry(global).ok);
    mkdirSync(join(root, 'baseline'));
    process.chdir(join(root, 'baseline'));
    for (const c of candidates) assert.ok(saveEntry(c).ok);
    assert.equal(loadAll().filter((e) => e.scope === 'project').length, 6);
    mkdirSync(join(root, 'reflection'));
    process.chdir(join(root, 'reflection'));
    let calls = 0;
    __setChatCreateImpl(async () => {
      calls++;
      return {
        async *[Symbol.asyncIterator]() {
          const content = JSON.stringify({ saves: candidates });
          yield { choices: [{ delta: { content } }] };
          yield { choices: [{ delta: {} }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
        },
      };
    });
    await runReflection('user: 用户喜欢简洁回复');
    assert.equal(calls, 1);
    assert.deepEqual(
      loadAll()
        .filter((e) => e.scope === 'project')
        .map((e) => e.name),
      ['sample-0', 'sample-3', 'sample-4', 'sample-5'],
    );
    const id = loadAll().find((e) => e.name === 'sample-0')!.id;
    const saves = ['用户偏爱精炼的答复', '用户不喜欢精炼的答复', '用户要求回复少于30字', '用户倾向简短作答'].map(
      (summary, i) => ({ name: `semantic-${i}`, summary, body: summary, equivalentTo: i === 3 ? 'unknown' : id }),
    );
    __setChatCreateImpl(async () => ({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: JSON.stringify({ saves }) } }] };
      },
    }));
    await runReflection('user: 用户偏爱精炼的答复');
    assert.deepEqual(
      loadAll()
        .filter((e) => e.name.startsWith('semantic-'))
        .map((e) => e.name),
      ['semantic-1', 'semantic-2', 'semantic-3'],
    );
  } finally {
    __setChatCreateImpl(null);
    process.chdir(cwd);
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
