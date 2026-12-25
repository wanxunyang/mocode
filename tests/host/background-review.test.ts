import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  createReviewManager,
  reviewOwner,
  withReviewOwner,
  type ReviewEvent,
} from '../../src/host/background-review.js';
import { runReview } from '../../src/host/review.js';

test('background review isolates owners, reuses jobs, verifies freshness, budgets and cancellation', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'background-review-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace });
  git('init', '-q');
  const stage = (text: string) => {
    writeFileSync(join(workspace, 'a.ts'), text);
    git('add', 'a.ts');
  };
  stage('a');
  const owner = { workspace, sessionId: 'a', turnId: 't1' };
  let requests = 0;
  const manager = createReviewManager((roots, scope, action, lang, signal, fingerprint, _, followUp) =>
    runReview(
      roots,
      scope,
      action,
      lang,
      signal,
      fingerprint,
      async () => {
        assert.deepEqual(reviewOwner(), owner);
        requests++;
        return {
          toolCalls: [],
          content: JSON.stringify(
            followUp
              ? {
                  findings: [],
                  checks: [{ index: 0, status: 'unresolved', evidence: 'still failing' }],
                }
              : { findings: [{ line: 1, side: 'new', path: 'a.ts', priority: 1, title: 'issue', body: 'details' }] },
          ),
        };
      },
      followUp,
    ),
  );
  const events: ReviewEvent[] = [];
  manager.subscribe((e) => events.push(e));
  const end = () =>
    new Promise<ReviewEvent>((resolve) => {
      const off = manager.subscribe((event) => {
        if (event.status !== 'running') {
          off();
          resolve(event);
        }
      });
    });
  const call = async (action: string, data = {}) => JSON.parse(await manager.execute({ action, ...data }));
  assert.equal((await call('list_repos')).ok, false);
  await withReviewOwner(owner, async () => {
    const repos = [(await call('list_repos')).repositories[0].id];
    const preview = () => call('preview', { repos, scope: 'staged' });
    const first = await preview();
    assert.equal((await call('start', { fingerprint: 'bad' })).ok, false);
    const complete = end();
    const { taskId } = await call('start', first);
    assert.ok(taskId);
    assert.equal(requests, 0);
    assert.ok((await call('start', first)).reused);
    assert.equal((await complete).status, 'completed');
    assert.equal((await call('result', { taskId })).freshness, 'current');
    await withReviewOwner({ ...owner, sessionId: 'b' }, async () => {
      assert.equal((await call('result', { taskId })).ok, false);
    });
    stage('b');
    assert.equal((await call('result', { taskId })).freshness, 'stale');
    const second = await preview();
    assert.equal((await call('start', second)).ok, false);
    const finish2 = end();
    const next = await call('follow_up', { ...second, taskId });
    assert.equal(next.round, 2);
    assert.equal((await finish2).status, 'completed');
    stage('c');
    const finish3 = end();
    const final = await call('follow_up', { ...(await preview()), taskId: next.taskId });
    assert.equal(final.round, 3);
    assert.equal((await finish3).status, 'completed');
    stage('d');
    assert.equal((await call('start', await preview())).ok, false);
    assert.equal(requests, 3);
    await withReviewOwner({ ...owner, turnId: 't2' }, async () => {
      const job = await call('start', await preview());
      assert.equal((await call('cancel', { taskId: job.taskId })).status, 'cancelled');
      assert.equal(events.at(-1)?.status, 'cancelled');
    });
    await withReviewOwner({ ...owner, turnId: 't3' }, async () => {
      const old = await preview();
      stage('e');
      const changed = end();
      await call('start', old);
      assert.equal((await changed).status, 'needs_confirmation');
      assert.equal(requests, 3);
    });
  });
});

test('failed follow-up keeps the successful parent but consumes an attempt', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'review-retry-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: workspace });
  const owner = { workspace, turnId: 'retry', sessionId: 'session' };
  const manager = createReviewManager((roots, scope, action, lang, signal, fingerprint, _, followUp) =>
    runReview(
      roots,
      scope,
      action,
      lang,
      signal,
      fingerprint,
      async () => ({
        toolCalls: [],
        content: JSON.stringify({ findings: [], checks: [] }),
      }),
      followUp,
    ),
  );
  await withReviewOwner(owner, async () => {
    const call = async (action: string, data = {}) => JSON.parse(await manager.execute({ action, ...data }));
    const repos = [(await call('list_repos')).repositories[0].id];
    const preview = () => call('preview', { scope: 'all', repos });
    const attempt = async (action: string, data: object) => {
      const done = new Promise<ReviewEvent>((resolve) => {
        const off = manager.subscribe((e) => {
          if (e.status !== 'running') {
            off();
            resolve(e);
          }
        });
      });
      assert.ok((await call(action, data)).taskId);
      assert.equal(manager.release(owner), false);
      return done;
    };
    const file = join(workspace, 'file.ts');
    writeFileSync(file, 'a');
    const parent = await attempt('start', await preview());
    assert.equal(parent.status, 'completed');
    writeFileSync(file, 'b');
    const outdated = await preview();
    writeFileSync(file, 'c');
    const failed = await attempt('follow_up', { ...outdated, taskId: parent.taskId });
    assert.equal(failed.status, 'needs_confirmation');
    const current = await preview();
    assert.equal((await call('start', current)).ok, false);
    const retry = await attempt('follow_up', { ...current, taskId: parent.taskId });
    assert.equal(retry.round, 2);
    assert.equal(retry.status, 'completed');
    writeFileSync(file, 'd');
    assert.match((await call('start', await preview())).message, /limit/);
    assert.ok(manager.release(owner));
  });
});

test('suspended owner retains early changes until explicit release', async () => {
  const { captureReviewChanges, reviewBaseline } = await import('../../src/changeset/review-baseline.js');
  const manager = createReviewManager();
  const owner = { workspace: process.cwd(), sessionId: 'baseline', turnId: 'first' };
  const change = (absolutePath: string) => ({ absolutePath, before: null, after: Buffer.from('x') });
  captureReviewChanges(owner, [change('A')]);
  for (let i = 0; i < 17; i++) {
    const other = { ...owner, turnId: String(i) };
    captureReviewChanges(other, [change('other')]);
  }
  captureReviewChanges(owner, [change('B')]);
  assert.deepEqual(
    reviewBaseline(owner).map(([path]) => path),
    ['A', 'B'],
  );
  manager.release(owner);
  assert.throws(() => reviewBaseline(owner), /unavailable/);
  for (let i = 0; i < 17; i++) manager.release({ ...owner, turnId: String(i) });
});
