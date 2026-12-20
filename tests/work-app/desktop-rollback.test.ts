import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RollbackStore } from '../../src/rollback/store.js';
import { rollbackFromTranscript } from '../../packages/work-app/src/truncate-session.js';

test('压缩覆盖目标时从日志重建前文，不带入后续摘要', () => {
  const record = {
    history: [
      { role: 'system', content: 'system' },
      { role: 'system', content: '# 会话摘要' },
      { role: 'user', content: 'C' },
    ],
    queryHistory: ['A', 'B', 'C'],
  };
  const result = rollbackFromTranscript(record, 1, { noHistory: 'missing', compacted: 'compact' }, [
    { kind: 'user', text: 'A' },
    { kind: 'text', text: '答' },
    { kind: 'user', text: 'B' },
    { kind: 'user', text: 'C' },
  ]);
  assert.ok(result.ok);
  assert.deepEqual(
    record.history.map((m) => m.content),
    ['system', 'A', '答'],
  );
  assert.deepEqual(record.queryHistory, ['A']);
});

for (const files of [false, true])
  test(`预览不改文件，撤回代码=${files}，保留后来手改内容`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'desktop-rollback-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const store = new RollbackStore(root, join(root, 'sessions'));
    const prompts = ['first', 'second'];
    store.beginTurn('first');
    store.beginTurn('second');
    for (const file of ['a', 'b']) {
      const full = join(root, file);
      writeFileSync(full, 'old');
      const capture = store.beginPathMutation(full);
      writeFileSync(full, 'new');
      store.endPathMutation(capture, 'changeset:test');
    }
    store.persistSnapshots('test');
    const preview = store.desktopRollback(prompts, 1);
    assert.equal(readFileSync(join(root, 'a'), 'utf8'), 'new');
    assert.equal(preview.paths.length, 2);
    writeFileSync(join(root, 'b'), 'manual');
    const next = new RollbackStore(root, join(root, 'sessions'));
    assert.ok(next.loadSnapshots('test'));
    const result = next.desktopRollback(prompts, 1, preview.token, files ? preview.paths : []);
    assert.deepEqual(result.skipped, ['b']);
    assert.equal(readFileSync(join(root, 'a'), 'utf8'), files ? 'old' : 'new');
    assert.equal(readFileSync(join(root, 'b'), 'utf8'), 'manual');
  });
