import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withReviewOwner, type ReviewEvent } from '../../src/host/background-review.js';
import {
  clearReviewNotices,
  enqueueReviewNotice,
  hasReviewNotice,
  reviewReminder,
  reviewToolDenied,
} from '../../src/agent/review-notices.js';
import { withToolReviewScope } from '../../src/tools/review-scope.js';

const owner = { sessionId: 'one', turnId: 'original', workspace: process.cwd() };
const event: ReviewEvent = {
  owner,
  taskId: 'one',
  status: 'completed',
  round: 1,
  scope: 'staged',
  repos: ['repo'],
  summary: 'P0: 1, P1: 0, P2: 0, P3: 0',
};

test('only the originating main turn consumes a notice, and final review enforces read-only', () => {
  withReviewOwner(owner, () => {
    enqueueReviewNotice({ ...event, status: 'cancelled' });
    assert.equal(hasReviewNotice(owner), false);
    for (const round of [1, 2, 3]) {
      const current = { ...event, round, taskId: `review-${round}` };
      enqueueReviewNotice(current);
      withToolReviewScope('sub-agent', () => assert.equal(reviewReminder(), ''));
      withReviewOwner({ ...owner, sessionId: 'other' }, () => assert.equal(reviewReminder(), ''));
      assert.equal(hasReviewNotice(owner), true);
      assert.equal(reviewToolDenied('write_file', {}), false);
      assert.match(reviewReminder(), /Background review event/);
      enqueueReviewNotice(current);
      assert.equal(hasReviewNotice(owner), false);
      assert.doesNotMatch(reviewReminder(), /Background review event/);
      assert.equal(reviewToolDenied('edit_file', {}), round === 3);
    }
    for (const tool of ['run_command', 'write_file', 'sub-agent', 'computer', 'dev_server', 'mcp']) {
      assert.ok(reviewToolDenied(tool, {}));
      assert.ok(reviewToolDenied('defer_execute', { tool }));
    }
    assert.equal(reviewToolDenied('defer_execute', { tool: 'code_review', arguments: { action: 'result' } }), false);
    assert.equal(reviewToolDenied('read_file', {}), false);
    withReviewOwner({ ...owner, turnId: 'next' }, () => assert.equal(reviewToolDenied('edit_file', {}), false));
    clearReviewNotices(owner);
  });
});
