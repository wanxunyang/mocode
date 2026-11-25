import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { downloadEmbeddingAssets } from '../../packages/work-app/src/embedding/assets.js';
import type { EmbeddingModel } from '../../packages/work-app/src/embedding/models.js';
import { fuseEmbeddingRanks } from '../../packages/work-app/src/embedding/ranking.js';

test('图谱模型拒收校验失败的文件，镜像成功后重试复用已校验资产', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mocode-embedding-test-'));
  const good = Buffer.from('good');
  const model: EmbeddingModel = {
    id: 'fixture',
    name: 'Fixture',
    repo: 'test/fixture',
    revision: 'abc',
    dimension: 1,
    threshold: 0,
    queryPrefix: '',
    padId: 0,
    assets: [
      {
        name: 'model.onnx',
        source: 'model.onnx',
        bytes: good.length,
        sha256: createHash('sha256').update(good).digest('hex'),
      },
    ],
  };
  const signal = new AbortController().signal;
  const target = path.join(directory, 'model.onnx');
  const hosts: string[] = [];
  try {
    await assert.rejects(
      downloadEmbeddingAssets(
        model,
        directory,
        signal,
        () => {},
        async () => new Response('oops'),
      ),
      /checksum mismatch/,
    );
    assert.deepEqual(await readdir(directory), []);
    const cancelled = new AbortController();
    let attempts = 0;
    await assert.rejects(
      downloadEmbeddingAssets(
        model,
        directory,
        cancelled.signal,
        () => {
          if (attempts === 2) cancelled.abort(new Error('cancelled'));
        },
        async () => {
          attempts++;
          return new Response(attempts === 1 ? 'oops' : good);
        },
      ),
      { message: 'cancelled' },
    );
    assert.deepEqual(await readdir(directory), []);
    await downloadEmbeddingAssets(
      model,
      directory,
      signal,
      () => {},
      async (url) => {
        const host = new URL(url).hostname;
        hosts.push(host);
        return new Response(host === 'huggingface.co' ? 'oops' : good);
      },
    );
    assert.deepEqual(hosts, ['huggingface.co', 'hf-mirror.com']);
    assert.deepEqual(await readFile(target), good);
    await downloadEmbeddingAssets(
      model,
      directory,
      signal,
      () => {},
      async () => assert.fail('valid assets must be reused'),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('图谱混合排名合并同一节点，两路同位置时保留词面优先级', () => {
  const hits = fuseEmbeddingRanks(
    [
      { id: 'keyword', score: 45 },
      { id: 'shared', score: 20, fact: 'keyword evidence' },
    ],
    [
      { id: 'vector', score: 0.9 },
      { id: 'shared', score: 0.88, fact: 'vector evidence' },
      { id: 'shared', score: 0.81 },
    ],
  );
  assert.deepEqual(
    hits.map(({ id }) => id),
    ['shared', 'keyword', 'vector'],
  );
  assert.equal(hits[0]?.fact, 'keyword evidence');
});
