import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { readContext, searchSessions } from '../../src/host/knowledge-sessions.js';
import { renderCompactedSegment } from '../../src/session/compact-archive.js';

test('knowledge search pages live messages and compressed archives without restoring or exposing system/tool data', async () => {
  const before = process.cwd();
  const tmp = mkdtempSync(path.join(tmpdir(), 'knowledge-read-'));
  try {
    process.chdir(tmp);
    const root = path.join('.mocode', 'sessions');
    mkdirSync(path.join(root, 'live', 'compacted'), { recursive: true });
    mkdirSync(path.join(root, 'archive'));
    const segment = renderCompactedSegment(1, [{ role: 'user', content: 'needle archive' }]).markdown;
    writeFileSync(
      path.join(root, 'archive', 'old.json.gz'),
      gzipSync(JSON.stringify({ id: 'old', history: [], compactedAssets: { 'compacted/seg-001.md': segment } })),
    );
    writeFileSync(path.join(root, 'live', 'compacted', 'seg-001.md'), segment);
    const file = path.join(root, 'live', 'session.json');
    const history = [
      { role: 'system', content: 'hidden' },
      { role: 'tool', content: 'hidden' },
      { role: 'user', content: 'API_KEY=hidden' },
      { role: 'assistant', content: '<think>hidden</think>ok' },
      ...Array.from({ length: 24 }, (_, n) => ({
        role: 'assistant',
        content: `needle ${n}`,
        reasoning_content: 'hidden',
      })),
    ];
    writeFileSync(file, JSON.stringify({ id: 'live', history }));
    const first = await searchSessions('NEEDLE');
    assert.equal(first.hits.length, 20);
    assert.ok(first.next);
    const second = await searchSessions('needle', first.next);
    assert.equal(second.hits.length, 6);
    assert.equal(second.next, undefined);
    assert.equal((await searchSessions('hidden')).hits.length, 0);
    const hit = first.hits.find((item) => item.text === 'needle 4')!;
    const around = await readContext('live', hit.ref, 1);
    assert.equal(around.messages[1].matched, true);
    assert.deepEqual(
      around.messages.map((line) => line.text),
      ['needle 3', 'needle 4', 'needle 5'],
    );
    assert.ok(around.more);
    assert.equal((await readContext('old')).messages[0].text, 'needle archive');
    assert.equal(existsSync(path.join(root, 'old')), false);
    assert.ok((await readContext('../live')).missing);
    history[8].content = 'changed';
    writeFileSync(file, JSON.stringify({ id: 'live', history }));
    assert.ok((await readContext('live', hit.ref)).missing);
  } finally {
    process.chdir(before);
    rmSync(tmp, { recursive: true, force: true });
  }
});
