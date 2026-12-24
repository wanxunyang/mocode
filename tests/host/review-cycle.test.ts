import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runReview } from '../../src/host/review.js';
import { prepareFollowUp, rememberReview, type Finding, type FollowUp } from '../../src/host/review-cycle.js';
import type { ChatTransport } from '../../src/llm/index.js';

function finding(line: number, priority: number): Finding {
  return { path: 'a.ts', side: 'new', priority, line, title: `issue ${line}`, body: 'concrete evidence' };
}

test('review cycle verifies fixes, rescans untouched lines, carries ignores and ends after blockers', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'review-cycle-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  execFileSync('git', ['init', '-q'], { cwd: root });
  const signal = new AbortController().signal;
  const update = (lines: string) => {
    writeFileSync(join(root, 'a.ts'), lines);
    execFileSync('git', ['add', 'a.ts'], { cwd: root });
  };
  async function review(transport: ChatTransport, followUp?: FollowUp) {
    const preview = await runReview(root, 'staged', 'preview', 'en-US', signal);
    const result = await runReview(root, 'staged', 'start', 'en-US', signal, preview.fingerprint, transport, followUp);
    assert.ok('reviewId' in result);
    return result;
  }
  update('bad\nbroken\nignored\nmissed\n');
  const first = await review(async () => ({
    toolCalls: [],
    content: JSON.stringify({ findings: [finding(1, 1), finding(2, 1), finding(3, 2)] }),
  }));
  assert.equal(first.round, 1);
  update('good\nstill broken\nignored\nmissed\n');
  const second = await review(
    async (messages, _, __, tools, options) => {
      assert.equal(options?.jsonSchema?.name, 'code_review_follow_up');
      assert.equal(tools?.length, 3);
      assert.match(String(messages[1].content), /missed/);
      assert.match(String(messages[1].content), /still broken/);
      return {
        toolCalls: [],
        content: JSON.stringify({
          checks: [
            { index: 0, status: 'resolved', evidence: 'guard now present' },
            { index: 1, status: 'unresolved', evidence: 'caller still fails' },
          ],
          findings: [finding(4, 2), finding(3, 2)],
        }),
      };
    },
    { previousId: first.reviewId, ignored: [2] },
  );
  assert.equal(second.round, 2);
  assert.deepEqual(
    second.checks.map((c) => c.status),
    ['resolved', 'unresolved', 'ignored'],
  );
  assert.deepEqual(
    second.findings.map((f) => f.status),
    ['unresolved', 'ignored', 'new'],
  );
  assert.ok(second.findings[0].unlocated);
  const empty: ChatTransport = async () => {
    throw new Error('unexpected model request');
  };
  await assert.rejects(review(empty, { previousId: second.reviewId, ignored: [0, 1] }), /P0\/P1/);
  update('good\ngood\nignored\nmissed\n');
  const third = await review(
    async () => ({
      toolCalls: [],
      content: JSON.stringify({
        checks: [{ index: 0, status: 'resolved', evidence: 'caller now guarded' }],
        findings: [finding(1, 2)],
      }),
    }),
    { previousId: second.reviewId, ignored: [1] },
  );
  assert.equal(third.round, 3);
  assert.deepEqual(
    third.checks.map((c) => c.status),
    ['resolved', 'ignored', 'uncertain'],
  );
  assert.equal(third.findings.length, 2);
  await assert.rejects(review(empty, { previousId: third.reviewId, ignored: [] }), /full review/);
});

test('cycle rejects unrelated IDs and never interprets a missing check as resolved', () => {
  const patch = { files: ['a.ts'], diff: 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n' };
  const previousId = rememberReview({ ...patch, root: 'repo', scope: 'all', round: 1, findings: [finding(1, 1)] });
  const request = { previousId, ignored: [] };
  assert.throws(() => prepareFollowUp('other', 'all', request, patch, 'en-US'), /full review/);
  assert.throws(() => prepareFollowUp('repo', 'staged', request, patch, 'en-US'), /full review/);
  const cycle = prepareFollowUp('repo', 'all', request, patch, 'en-US');
  assert.equal(cycle.merge([], [], new Map()).findings[0].status, 'uncertain');
  const check = { index: 0, status: 'resolved', evidence: 'reason' };
  assert.throws(() => cycle.merge([check, check], [], new Map()), /Invalid review checks/);
  assert.throws(() => cycle.merge([{ ...check, evidence: ' ' }], [], new Map()), /Invalid review checks/);
});
