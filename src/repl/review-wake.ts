import { randomUUID } from 'node:crypto';
import { clearReviewNotices, enqueueReviewNotice, hasReviewNotice } from '../agent/review-notices.js';
import {
  cancelOwnerReviews,
  releaseOwnerReviews,
  subscribeReviews,
  type ReviewOwner,
} from '../host/background-review.js';

/** The editor asks for external turns only while empty. A wake is never a chat message. */
export function reviewWakes(session: () => string | undefined) {
  const owners = new Map<string, ReviewOwner>();
  const running = new Set<string>();
  const suspended = new Set<string>();
  const matches = (owner: ReviewOwner) => owner.workspace === process.cwd() && owner.sessionId === session();
  function discard(owner: ReviewOwner) {
    owners.delete(owner.turnId);
    running.delete(owner.turnId);
    suspended.delete(owner.turnId);
    cancelOwnerReviews(owner);
    releaseOwnerReviews(owner);
    clearReviewNotices(owner);
  }
  const unsubscribe = subscribeReviews((event) => {
    const owner = owners.get(event.owner.turnId);
    if (!owner) return;
    if (event.status === 'running') running.add(owner.turnId);
    else {
      running.delete(owner.turnId);
      if (event.status !== 'cancelled') enqueueReviewNotice(event);
      else if (suspended.has(owner.turnId) && !hasReviewNotice(owner)) discard(owner);
    }
  });
  return {
    begin(): ReviewOwner {
      const owner = { workspace: process.cwd(), sessionId: session()!, turnId: randomUUID() };
      owners.set(owner.turnId, owner);
      return owner;
    },
    finish(owner: ReviewOwner, interrupted: boolean) {
      if (interrupted) discard(owner);
      else if (!running.has(owner.turnId) && !hasReviewNotice(owner)) discard(owner);
      else suspended.add(owner.turnId);
    },
    pending() {
      for (const owner of owners.values()) if (!matches(owner)) discard(owner);
      return owners.size > 0;
    },
    next() {
      for (const owner of owners.values())
        if (matches(owner) && hasReviewNotice(owner)) {
          suspended.delete(owner.turnId);
          return owner;
        }
      return undefined;
    },
    close() {
      unsubscribe();
      for (const owner of owners.values()) discard(owner);
    },
  };
}
