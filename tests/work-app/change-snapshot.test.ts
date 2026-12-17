import test from 'node:test';
import { roundDiff } from '../../src/host/round-diff.js';
import assert from 'node:assert/strict';
import {
  changeFilesFrom,
  completedChangeSnapshot,
  updateChangeSnapshot,
} from '../../packages/work-app/src/change-snapshot.js';

test('两处插入仅显示三个新增行，历史 HEAD 统计不能覆盖本轮结果', () => {
  const a = Array.from({ length: 300 }, (_, i) => String(i));
  const b = a.slice();
  b.splice(260, 0, 'z');
  b.splice(30, 0, 'x', 'y');
  const diff = roundDiff('a.ts', a.join('\n'), b.join('\n'));
  assert.ok(diff);
  assert.equal(diff.match(/^@@ /gm)?.length, 2);
  assert.doesNotMatch(diff, /100/);
  const snapshot = completedChangeSnapshot({
    changeSnapshotId: 'id',
    editedFiles: ['a.ts'],
    editedFileDiffs: [{ path: 'a.ts', diff }],
  });
  assert.ok(snapshot);
  updateChangeSnapshot([snapshot], 'id', changeFilesFrom([{ path: 'a.ts', added: 233, removed: 230 }]));
  assert.deepEqual(snapshot.files, [{ path: 'a.ts', added: 3, removed: 0, untracked: false, diff }]);
});

test('本轮 diff 和统计在后续过滤时保留，截断不显示不完整的行数', () => {
  const snapshot = completedChangeSnapshot({
    changeSnapshotId: 'round-1',
    editedFiles: ['src\\a.ts', 'b.ts'],
    editedFileDiffs: [
      { path: 'src/a.ts', diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new' },
      { path: 'b.ts', diff: 'truncated-diff', truncated: true },
      { path: '', diff: 'bad' },
      'nope',
    ],
  });
  assert.ok(snapshot);
  assert.deepEqual(snapshot.files, [
    {
      path: 'src/a.ts',
      added: 1,
      removed: 1,
      untracked: false,
      diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new',
    },
    { path: 'b.ts', added: 0, removed: 0, untracked: false, diff: 'truncated-diff', diffTruncated: true },
  ]);

  // run_changed_files 只带行数：整体替换行数，但要从原快照带回这一轮的 diff。
  updateChangeSnapshot(
    [snapshot],
    'round-1',
    changeFilesFrom([
      { path: 'src/a.ts', added: 1, removed: 1, untracked: false },
      { path: 'b.ts', added: 2, removed: 0, untracked: false },
    ]),
  );
  assert.deepEqual(snapshot.files, [
    {
      path: 'src/a.ts',
      added: 1,
      removed: 1,
      untracked: false,
      diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new',
    },
    { path: 'b.ts', added: 0, removed: 0, untracked: false, diff: 'truncated-diff', diffTruncated: true },
  ]);
});

test('没有显式编辑时不产出改动卡；老 payload 没有 diff 字段也能正常出快照', () => {
  assert.equal(completedChangeSnapshot({ changeSnapshotId: 'x', editedFiles: [] }), undefined);
  const legacy = completedChangeSnapshot({ changeSnapshotId: 'x', editedFiles: ['a.ts'] });
  assert.deepEqual(legacy?.files, [{ path: 'a.ts', added: 0, removed: 0, untracked: false }]);
});
