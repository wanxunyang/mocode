import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureReviewChanges } from '../../src/changeset/review-baseline.js';
import { taskSnapshot } from '../../src/host/review-snapshot.js';
import { discoverReviewRepos } from '../../src/host/review-repos.js';

test('review repo discovery and task isolation handle nested repositories and same-file edits', async (t) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'task-review-')));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const child = join(workspace, 'pkg');
  for (const root of [workspace, child]) execFileSync('git', ['init', '-q', root]);
  const repos = await discoverReviewRepos(workspace);
  assert.deepEqual(
    repos.map((repo) => repo.root),
    [workspace, child],
  );
  const owner = { workspace, sessionId: 'session', turnId: 'user' };
  const file = join(child, 'file.ts');
  const capture = (before: string, after: string) => {
    writeFileSync(file, after);
    captureReviewChanges(owner, [{ absolutePath: file, before: Buffer.from(before), after: Buffer.from(after) }]);
  };
  writeFileSync(join(child, 'unrelated.ts'), 'not in scope');
  capture('user', 'first');
  capture('first', 'second');
  const result = await taskSnapshot([workspace, child], owner);
  assert.deepEqual(result.files, ['@2/file.ts']);
  assert.match(result.diff, /-user\n\+second/);
  await assert.rejects(result.tool('read_file', { path: '@2/unrelated.ts' }), /not in review snapshot/);
  await assert.rejects(taskSnapshot([workspace], owner), /No verified/);
  await assert.rejects(taskSnapshot([child], { ...owner, turnId: 'unrelated' }), /baseline/);
  writeFileSync(file, 'external');
  await assert.rejects(taskSnapshot([child], owner), /version changed/);
  capture('external', 'third');
  await assert.rejects(taskSnapshot([child], owner), /not isolated/);
});
