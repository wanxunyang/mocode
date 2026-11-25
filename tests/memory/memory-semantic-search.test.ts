import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addTriple } from '../../src/memory/graph.js';
import { hybridMemoryIds, withMemorySemanticSearch } from '../../src/memory/semantic-search.js';
import { saveEntry } from '../../src/memory/store.js';
import { buildHybridTurnRecallSection } from '../../src/memory/turn-recall.js';
import { memorySearchTool } from '../../src/tools/builtins/memory-search.js';

async function isolated(run: () => Promise<void>): Promise<void> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mocode-memory-semantic-'));
  const cwd = process.cwd();
  const environment = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    MEMORY_ENABLED: process.env.MEMORY_ENABLED,
  };
  try {
    process.chdir(root);
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.MEMORY_ENABLED = 'true';
    await run();
  } finally {
    process.chdir(cwd);
    for (const [key, value] of Object.entries(environment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

test('记忆工具融合关键词、向量条目和向量图谱候选，模型故障时给出原有结果', () =>
  isolated(async () => {
    const lexical = saveEntry({
      name: 'stale output',
      summary: 'stale output',
      body: 'Keep lexical evidence.',
      type: 'fact',
    });
    const semantic = saveEntry({ name: '清除构建产物', summary: '编译缓存', body: '构建前清除旧文件。', type: 'fact' });
    assert.ok(lexical.ok && semantic.ok);
    const relation = addTriple({
      src: 'builder',
      relation: 'writes',
      dst: 'compiled-bundle',
      fact: '旧产物会重复运行。',
    });
    assert.ok(relation.ok);
    const query = 'stale output from obsolete execution';
    const normal = String(await memorySearchTool.execute({ query }));
    assert.match(normal, /Keep lexical evidence/);
    assert.doesNotMatch(normal, /构建前清除旧文件|旧产物会重复运行/);
    const fused = await withMemorySemanticSearch(
      async ({ documents }) =>
        documents.map(({ id }) => id).filter((id) => id === semantic.id || id.endsWith(relation.edgeId)),
      () => memorySearchTool.execute({ query }),
    );
    assert.match(String(fused), /Keep lexical evidence/);
    assert.match(String(fused), /构建前清除旧文件/);
    assert.match(String(fused), /旧产物会重复运行/);
    const fallback = await withMemorySemanticSearch(
      async () => {
        throw new Error('worker unavailable');
      },
      () => memorySearchTool.execute({ query }),
    );
    assert.match(String(fallback), /Keep lexical evidence/);
    assert.doesNotMatch(String(fallback), /构建前清除旧文件|旧产物会重复运行/);
  }));

test('静默混合召回排除已注入的尾注条目，精确名称保留关键词结果', () =>
  isolated(async () => {
    const saved = saveEntry({
      name: '清除构建缓存',
      summary: '构建缓存',
      body: '重新编译前删除旧输出。',
      type: 'fact',
    });
    assert.ok(saved.ok);
    let calls = 0;
    const provider = async () => {
      calls++;
      return [saved.id];
    };
    const query = 'why are deleted tests still executing';
    assert.equal(await buildHybridTurnRecallSection(query), '');
    const result = await withMemorySemanticSearch(provider, () => buildHybridTurnRecallSection(query));
    assert.match(result, /keyword and semantic matching/);
    assert.match(result, /重新编译前删除旧输出/);
    assert.equal(
      await withMemorySemanticSearch(provider, () =>
        buildHybridTurnRecallSection(query, { excludeIds: new Set([saved.id]) }),
      ),
      '',
    );
    assert.match(
      await withMemorySemanticSearch(provider, () => buildHybridTurnRecallSection('清除构建缓存')),
      /keyword match/,
    );
    assert.equal(calls, 1);
  }));

test('混合检索丢弃语料外 ID，推理超时也能返回原排名', async () => {
  const documents = [{ id: 'local', text: 'test fixture' }];
  assert.deepEqual(
    await withMemorySemanticSearch(
      async () => ['outside'],
      () => hybridMemoryIds(['local'], documents, 'a memory query', 3),
    ),
    ['local'],
  );
  assert.deepEqual(
    await withMemorySemanticSearch(
      () => new Promise(() => {}),
      () => hybridMemoryIds(['local'], documents, 'a memory query', 3, 5),
    ),
    ['local'],
  );
});

test('混合检索合并双路重复命中，保留词面同分优先级', async () => {
  const documents = ['keyword', 'vector', 'shared'].map((id) => ({ id, text: id }));
  assert.deepEqual(
    await withMemorySemanticSearch(
      async () => ['vector', 'shared', 'shared'],
      () => hybridMemoryIds(['keyword', 'shared'], documents, 'a memory query', 3),
    ),
    ['shared', 'keyword', 'vector'],
  );
});
