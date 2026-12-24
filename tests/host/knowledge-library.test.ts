import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readLibrary, readNote } from '../../src/host/knowledge-library.js';

test('项目阅读：实体归组、请求标题、正文与图谱命中，归档或移除后不再可见', async () => {
  const cwd = process.cwd();
  const root = mkdtempSync(path.join(tmpdir(), 'knowledge-library-'));
  const enabled = process.env.MEMORY_ENABLED;
  try {
    process.env.MEMORY_ENABLED = 'true';
    process.chdir(root);
    mkdirSync('.mocode');
    const updatedAt = '2025-01-01T00:00:00Z';
    const note = {
      id: 'a',
      name: 'test-note',
      type: 'fact',
      body: '隐藏在正文的短语',
      summary: '对比 JEV 的效果',
      status: 'active',
      updatedAt,
      source: { session: 's1' },
    };
    const episode = {
      ...note,
      id: 'b',
      type: 'episode',
      name: 'session s2',
      summary: '2 个请求',
      updatedAt: '2025-01-02T00:00:00Z',
      body: '## 请求\n- 评测 JEV 模型\n- 好的\n\n## 改动\n- model.ts',
    };
    const file = '.mocode/memory.jsonl';
    const input = [note, episode, { ...note, id: 'c', status: 'archived' }].map((e) => JSON.stringify(e)).join('\n');
    writeFileSync(file, input);
    writeFileSync(
      '.mocode/memory-graph.json',
      JSON.stringify({
        entities: [
          { id: 'x', name: 'JEV', aliases: [] },
          { id: 'y', name: '意图分类', aliases: [] },
        ],
        edges: [
          {
            id: 'z',
            src: 'x',
            dst: 'y',
            relation: 'uses',
            sourceEntry: 'a',
            validAt: updatedAt,
            invalidAt: null,
            fact: '采用二分类',
          },
        ],
      }),
    );
    const { entries } = await readLibrary();
    assert.deepEqual(
      entries.map((e) => e.id),
      ['b', 'a'],
    );
    assert.equal(entries[0].summary, '评测 JEV 模型');
    assert.deepEqual(
      entries.map((e) => e.topic),
      ['JEV', 'JEV'],
    );
    assert.deepEqual(entries[1].related, ['意图分类']);
    assert.equal((await readLibrary('正文')).entries[0].snippet, note.body);
    assert.equal((await readLibrary('二分类')).facts[0].fromSession, 's1');
    assert.deepEqual(await readNote('a'), { body: note.body, fromSession: 's1' });
    assert.equal((await readNote('c')).missing, true);
    assert.equal(readFileSync(file, 'utf8'), input);
    writeFileSync(file, '');
    assert.equal((await readNote('a')).missing, true);
    assert.deepEqual(await readLibrary('二分类'), { entries: [], facts: [] });
  } finally {
    process.chdir(cwd);
    if (enabled === undefined) delete process.env.MEMORY_ENABLED;
    else process.env.MEMORY_ENABLED = enabled;
    rmSync(root, { recursive: true, force: true });
  }
});
