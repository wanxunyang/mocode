import type { PreparedFileChange } from './types.js';

export type ReviewOwnerKey = { sessionId: string; turnId: string; workspace: string };
type Version = { before: Buffer | null; after: Buffer | null };
type Baseline = { changes: Map<string, Version>; size: number; broken: boolean };
const baselines = new Map<string, Baseline>();
const key = (owner: ReviewOwnerKey) => JSON.stringify([owner.workspace, owner.sessionId, owner.turnId]);
const same = (a: Buffer | null, b: Buffer | null) => a === b || (!!a && !!b && a.equals(b));

// Only successful ChangeSet writes count. Never infer ownership from a Git diff or mtime.
export function captureReviewChanges(
  owner: ReviewOwnerKey,
  changes: readonly Pick<PreparedFileChange, 'absolutePath' | 'before' | 'after'>[],
) {
  const id = key(owner);
  const state = baselines.get(id) ?? { changes: new Map<string, Version>(), size: 0, broken: false };
  // A suspended owner can resume after arbitrarily many other turns. Only retire at owner teardown.
  baselines.set(id, state);
  for (const change of changes) {
    const path = change.absolutePath;
    const prior = state.changes.get(path);
    const before = prior ? prior.before : change.before;
    const after = change.after;
    state.size += (after?.length ?? 0) - (prior?.after?.length ?? 0) + (prior ? 0 : (before?.length ?? 0));
    if (state.broken || (prior && !same(prior.after, change.before)) || state.size > 12 * 1024 * 1024) {
      state.broken = true;
      state.changes.clear();
      return;
    }
    state.changes.set(path, { before: before && Buffer.from(before), after: after && Buffer.from(after) });
  }
}

export function reviewBaseline(owner: ReviewOwnerKey) {
  const state = baselines.get(key(owner));
  if (!state || state.broken) throw new Error('Task ChangeSet baseline unavailable or not isolated');
  return [...state.changes].filter(([, change]) => !same(change.before, change.after));
}

export function releaseReviewBaseline(owner: ReviewOwnerKey) {
  baselines.delete(key(owner));
}
