import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { reviewSnapshot } from '../../src/host/review-snapshot.js';
import { runReview } from '../../src/host/review.js';

test('changed or missing preview fingerprint blocks review and returns a new preview', async (t) => {
  const { root, git, write } = fixture(t);
  const signal = new AbortController().signal;
  write('a.ts', 'first');
  git('add', '.');
  const preview = await runReview(root, 'staged', 'preview', 'zh-CN', signal);
  write('a.ts', 'second');
  git('add', '.');
  for (const fingerprint of [preview.fingerprint, undefined]) {
    const result = await runReview(root, 'staged', 'start', 'zh-CN', signal, fingerprint);
    assert.equal(result.ok, false);
    assert.ok('previewChanged' in result && result.previewChanged);
    assert.match(result.diff, /second/);
  }
});

function fixture(t: import('node:test').TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  const write = (path: string, value: string) => writeFileSync(join(root, path), value);
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  const commit = () =>
    git(
      '-c',
      'user.name=Review',
      '-c',
      'user.email=test@example.org',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-qm',
      'base',
    );
  return { root, git, write, commit };
}

test('all changes uses sparse index blobs for absent paths but reports ordinary deletions', async (t) => {
  const { root, git, write, commit } = fixture(t);
  for (const dir of ['inside', 'outside']) mkdirSync(join(root, dir));
  write('inside/file.ts', 'visible\n');
  write('outside/dep.ts', 'dependency\n');
  git('add', '.');
  commit();
  git('sparse-checkout', 'set', '--cone', 'inside');
  assert.equal(existsSync(join(root, 'outside/dep.ts')), false);
  const clean = await reviewSnapshot(root, 'all');
  assert.deepEqual(clean.files, []);
  assert.match(await clean.tool('read_file', { path: 'outside/dep.ts' }), /dependency/);
  git('update-index', '--cacheinfo', '100644', git('rev-parse', ':inside/file.ts').toString().trim(), 'outside/dep.ts');
  git('update-index', '--skip-worktree', 'outside/dep.ts');
  rmSync(join(root, 'inside/file.ts'));
  const changed = await reviewSnapshot(root, 'all');
  assert.deepEqual(changed.files, ['inside/file.ts', 'outside/dep.ts']);
  assert.match(changed.diff, /deleted file mode/);
  assert.match(await changed.tool('read_file', { path: 'outside/dep.ts' }), /visible/);
});

test('staged line ending changes have a compact summary even when working tree differs', async (t) => {
  const { root, git, write, commit } = fixture(t);
  write('script.sh', '#!/bin/sh\necho ok\n');
  git('add', '.');
  commit();
  write('script.sh', '#!/bin/sh\r\necho ok\r\n');
  git('add', 'script.sh');
  write('script.sh', 'local\n');
  const staged = await reviewSnapshot(root, 'staged');
  assert.deepEqual(staged.files, ['script.sh']);
  assert.match(staged.diff, /Line endings: LF -> CRLF/);
  assert.doesNotMatch(staged.diff, /local|echo ok/);
});

test('review pins index blobs including dependencies, refuses non-snapshot tools and never runs filters', async (t) => {
  const { root, git, write, commit } = fixture(t);
  write('main.ts', 'old\n');
  write('dep.ts', 'old dep\n');
  write('.gitignore', 'ignored\n');
  git('add', '.');
  commit();
  write('main.ts', 'staged\n');
  git('add', 'main.ts');
  write('main.ts', 'local\n');
  write('dep.ts', 'local dep\n');
  write('new.ts', 'local new\n');
  write('ignored', 'ignored');
  write('.gitattributes', '*.ts filter=probe diff=probe\n');
  git('config', 'filter.probe.clean', 'echo clean > marker; cat');
  git('config', 'diff.probe.textconv', 'echo textconv > marker');
  git('config', 'diff.external', 'echo external > marker');
  const staged = await reviewSnapshot(root, 'staged');
  assert.deepEqual(staged.files, ['main.ts']);
  assert.match(staged.diff, /\+staged/);
  assert.doesNotMatch(staged.diff, /local/);
  assert.match(await staged.tool('read_file', { path: 'dep.ts' }), /old dep/);
  assert.equal(await staged.tool('search_text', { query: 'local' }), '');
  assert.doesNotMatch(await staged.tool('list_files', {}), /new.ts/);
  for (const name of ['run_command', 'edit_file', 'defer_execute', 'constructor'])
    await assert.rejects(staged.tool(name, {}));
  for (const path of ['../dep.ts', '.git/config', 'new.ts']) await assert.rejects(staged.tool('read_file', { path }));
  const all = await reviewSnapshot(root, 'all');
  assert.deepEqual(all.files, ['.gitattributes', 'dep.ts', 'main.ts', 'new.ts']);
  assert.match(all.diff, /\+local dep/);
  assert.doesNotMatch(all.diff, /staged/);
  assert.equal(existsSync(join(root, 'marker')), false);
  write('main.ts', 'later');
  assert.match(await all.tool('read_file', { path: 'main.ts' }), /local/);
  assert.equal((await reviewSnapshot(root, 'staged')).fingerprint, staged.fingerprint);
  git('update-index', '--add', '--cacheinfo', '100644', git('rev-parse', ':main.ts').toString().trim(), 'link/x.ts');
  mkdirSync(join(root, 'target'));
  symlinkSync(join(root, 'target'), join(root, 'link'), 'junction');
  await assert.rejects(reviewSnapshot(root, 'all'), /symlink/);
});

test('intent-to-add stays out of the staged snapshot without hiding actual empty files', async (t) => {
  const { root, git, write } = fixture(t);
  write('intent.ts', 'not staged');
  write('empty.ts', '');
  git('add', '-N', 'intent.ts');
  git('add', 'empty.ts');
  const staged = await reviewSnapshot(root, 'staged');
  assert.deepEqual(staged.files, ['empty.ts']);
  await assert.rejects(staged.tool('read_file', { path: 'intent.ts' }));
  assert.deepEqual((await reviewSnapshot(root, 'all')).files, ['empty.ts', 'intent.ts']);
});

test('unchanged gitlinks are opaque; a changed gitlink HEAD is rejected', async (t) => {
  const { root, git, write, commit } = fixture(t);
  git('init', '-q', 'sub');
  const subCommit = () =>
    git(
      '-C',
      'sub',
      '-c',
      'user.name=Review',
      '-c',
      'user.email=test@example.org',
      '-c',
      'commit.gpgSign=false',
      'commit',
      '-qam',
      'sub',
    );
  write('sub/code.ts', 'before');
  git('-C', 'sub', 'add', 'code.ts');
  subCommit();
  git('update-index', '--add', '--cacheinfo', '160000', git('-C', 'sub', 'rev-parse', 'HEAD').toString().trim(), 'sub');
  commit();
  write('main.ts', 'change');
  const snapshot = await reviewSnapshot(root, 'all');
  assert.deepEqual(snapshot.files, ['main.ts']);
  await assert.rejects(snapshot.tool('read_file', { path: 'sub/code.ts' }));
  write('sub/code.ts', 'next');
  subCommit();
  await assert.rejects(reviewSnapshot(root, 'all'), /submodule/);
});

test('tracked links are checked by target bytes without following them', async (t) => {
  const { root, git, write, commit } = fixture(t);
  const link = join(root, 'link');
  const native = process.platform !== 'win32';
  git('config', 'core.symlinks', String(native));
  if (native) symlinkSync('missing', link);
  else write('link', 'missing');
  git('add', 'link');
  if (!native) git('update-index', '--cacheinfo', '120000', git('rev-parse', ':link').toString().trim(), 'link');
  commit();
  write('main.ts', 'change');
  const snapshot = await reviewSnapshot(root, 'all');
  assert.deepEqual(snapshot.files, ['main.ts']);
  await assert.rejects(snapshot.tool('read_file', { path: 'link' }));
  rmSync(link);
  if (native) symlinkSync('other', link);
  else write('link', 'other');
  await assert.rejects(reviewSnapshot(root, 'all'), /symlink/);
});

test('completed report survives a failed freshness check and remains stale', async (t) => {
  const { root, git, write } = fixture(t);
  const signal = new AbortController().signal;
  write('a.ts', 'first');
  git('add', '.');
  const preview = await runReview(root, 'staged', 'preview', 'zh-CN', signal);
  const findings = [{ path: 'a.ts', side: 'new', line: 1, priority: 2, title: 'issue', body: 'example' }];
  const report = await runReview(root, 'staged', 'start', 'zh-CN', signal, preview.fingerprint, async () => {
    write('.git/index', 'invalid fixture index');
    return { content: JSON.stringify({ findings }), toolCalls: [] };
  });
  assert.ok(report.ok && 'stale' in report && report.stale);
  assert.deepEqual(report.findings, findings);
  assert.equal(report.diff, preview.diff);
});

test('all changes keeps untracked nested repositories separate from ordinary files', async (t) => {
  const { root, git, write } = fixture(t);
  git('init', '-q', 'nested');
  write('nested/private.ts', 'nested content');
  mkdirSync(join(root, 'ordinary'));
  write('ordinary/main.ts', 'parent content');
  assert.match(git('ls-files', '--others', '--exclude-standard').toString(), /^nested\/$/m);
  const snapshot = await reviewSnapshot(root, 'all');
  assert.deepEqual(snapshot.files, ['ordinary/main.ts']);
  await assert.rejects(snapshot.tool('read_file', { path: 'nested/private.ts' }));
  assert.deepEqual((await reviewSnapshot(join(root, 'nested'), 'all')).files, ['private.ts']);
});

test('core.filemode=false keeps the index mode while preserving staged chmod changes', async (t) => {
  const { root, git, write, commit } = fixture(t);
  git('config', 'core.filemode', 'false');
  write('script', 'run\n');
  git('add', '--chmod=+x', 'script');
  commit();
  assert.deepEqual((await reviewSnapshot(root, 'all')).files, []);
  git('update-index', '--chmod=-x', 'script');
  const changed = await reviewSnapshot(root, 'all');
  assert.deepEqual(changed.files, ['script']);
  assert.match(changed.diff, /old mode 100755\nnew mode 100644/);
});

test('joint review isolates staged versions, same-name files, confirmation and cycle ownership', async (t) => {
  const first = fixture(t),
    second = fixture(t);
  const roots = [first.root, second.root];
  const signal = new AbortController().signal;
  for (const [i, repo] of [first, second].entries()) {
    repo.write('same.ts', `staged${i}`);
    repo.git('add', 'same.ts');
    repo.write('same.ts', `local${i}`);
  }
  const view = await reviewSnapshot(roots, 'staged');
  assert.deepEqual(view.files, ['@1/same.ts', '@2/same.ts']);
  assert.doesNotMatch(view.diff, /local/);
  assert.match(await view.tool('read_file', { path: '@2/same.ts' }), /staged1/);
  await assert.rejects(view.tool('read_file', { path: 'same.ts' }));
  const all = await reviewSnapshot(roots, 'all');
  assert.match(all.diff, /local0/);
  assert.match(all.diff, /local1/);
  const findings = [{ path: '@2/same.ts', side: 'new', line: 1, priority: 1, title: 'issue', body: 'example' }];
  const report = await runReview(roots, 'staged', 'start', 'en-US', signal, view.fingerprint, async () => ({
    content: JSON.stringify({ findings }),
    toolCalls: [],
  }));
  assert.ok('reviewId' in report);
  assert.deepEqual(report.findings, findings);
  const single = await reviewSnapshot(first.root, 'staged');
  const never = async (): Promise<never> => {
    throw new Error('unexpected model call');
  };
  await assert.rejects(
    runReview(first.root, 'staged', 'start', 'en-US', signal, single.fingerprint, never, {
      previousId: report.reviewId,
      ignored: [],
    }),
    /full review/,
  );
  second.git('add', 'same.ts');
  const blocked = await runReview(roots, 'staged', 'start', 'en-US', signal, view.fingerprint, never);
  assert.equal(blocked.ok, false);
});
