import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { runReview } from './review.js';
import { retainReview } from './review-cycle.js';
import { releaseReviewBaseline } from '../changeset/review-baseline.js';
import { discoverReviewRepos } from './review-repos.js';
import { reviewSnapshot } from './review-snapshot.js';

export type ReviewOwner = { sessionId: string; turnId: string; workspace: string };
export type ReviewEvent = {
  owner: ReviewOwner;
  taskId: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'needs_confirmation';
  round: number;
  scope: string;
  repos: string[];
  summary: string;
  report?: Record<string, unknown>;
};
const owners = new AsyncLocalStorage<ReviewOwner>();
export const reviewOwner = () => owners.getStore();
export function withReviewOwner<T>(owner: ReviewOwner, fn: () => T): T {
  return owners.run({ ...owner }, fn);
}

type Listener = (event: ReviewEvent) => void;
type Scope = 'all' | 'staged' | 'task';
type Selection = { scope: Scope; ids: string[]; names: string[]; roots: string[] };
type Preview = Selection & { fingerprint: string; count: number };
type Job = Preview & { event: ReviewEvent; abort: AbortController; parentId?: string };
type Cycle = { preview?: Preview; lastAttempt?: Job; lastCompleted?: Job; attempts: number; stopped?: boolean };
const ownerKey = (owner: ReviewOwner) => JSON.stringify([owner.workspace, owner.sessionId, owner.turnId]);
const invalid = (message: string) => JSON.stringify({ ok: false, message });
const sameSelection = (a: Selection, b: Selection) =>
  a.scope === b.scope && JSON.stringify(a.roots) === JSON.stringify(b.roots);

// One manager per host. Only retain metadata and immutable reports, not snapshot readers or model history.
export function createReviewManager(run: typeof runReview = runReview) {
  const listeners = new Set<Listener>();
  const jobs = new Map<string, Job>();
  const cycles = new Map<string, Cycle>();
  function subscribe(cb: Listener) {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  }
  function emit(job: Job, status: ReviewEvent['status'], summary: string, report?: Record<string, unknown>) {
    if (job.event.status !== 'running') return;
    job.event = { ...job.event, status, summary, ...(report ? { report } : {}) };
    const cycle = cycles.get(ownerKey(job.event.owner));
    if (cycle && status === 'completed') {
      retainReview(cycle.lastCompleted?.event.report?.reviewId, false);
      retainReview(report?.reviewId, true);
      cycle.lastCompleted = job;
    }
    for (const cb of listeners) {
      try {
        cb(structuredClone(job.event));
      } catch {
        /* UI delivery cannot change a completed job. */
      }
    }
    trimJobs();
  }
  function trimJobs() {
    if (jobs.size > 64)
      for (const [key, saved] of jobs) {
        if (jobs.size <= 64) break;
        if (saved.event.status === 'running') continue;
        if (cycles.get(ownerKey(saved.event.owner))?.lastCompleted === saved) continue;
        jobs.delete(key);
      }
  }
  function cancel(job: Job) {
    if (job.event.status !== 'running') return;
    job.abort.abort();
    emit(job, 'cancelled', 'Review cancelled');
  }
  function stop(owner: ReviewOwner) {
    const cycle = cycles.get(ownerKey(owner));
    if (!cycle) return;
    cycle.stopped = true;
    cycle.preview = undefined;
    if (cycle.lastAttempt) cancel(cycle.lastAttempt);
  }
  function info(job: Job) {
    const { taskId, status, summary, round, repos, scope } = job.event;
    return { ok: true, taskId, status, summary, round, repos, scope, repoIds: job.ids, files: job.count };
  }
  async function launch(job: Job, language: string, followUp?: { previousId: string; ignored: number[] }) {
    try {
      job.abort.signal.throwIfAborted();
      // Check the selected IDs still refer to discovered roots before entering the model path.
      const repos = await discoverReviewRepos(job.event.owner.workspace);
      job.abort.signal.throwIfAborted();
      if (!job.roots.every((root, i) => repos.some((r) => r.id === job.ids[i] && r.root === root))) {
        return emit(job, 'needs_confirmation', 'Repository selection changed; preview again.');
      }
      const result = await run(
        job.roots,
        job.scope,
        'start',
        language,
        job.abort.signal,
        job.fingerprint,
        undefined,
        followUp,
      );
      if (job.abort.signal.aborted) return;
      if ('previewChanged' in result && result.previewChanged) return emit(job, 'needs_confirmation', result.message);
      if (!('findings' in result)) return emit(job, 'failed', 'Missing review report');
      const counts = [0, 0, 0, 0];
      for (const issue of result.findings) if (issue.status !== 'ignored') counts[issue.priority]++;
      const summary = counts.map((n, p) => `P${p}: ${n}`).join(', ') + (result.stale ? '; stale snapshot' : '');
      emit(job, 'completed', summary, result);
    } catch (error) {
      if (!job.abort.signal.aborted) emit(job, 'failed', error instanceof Error ? error.message : 'Review failed');
    }
  }
  async function execute(input: Record<string, unknown>): Promise<string> {
    const owner = reviewOwner();
    if (!owner?.sessionId || !owner.workspace || !owner.turnId) return invalid('No active review owner');
    const key = ownerKey(owner);
    const { action, scope, repos, taskId, fingerprint } = input;
    try {
      if (action === 'list_repos') {
        const repositories = (await discoverReviewRepos(owner.workspace)).map(({ id, name }) => ({ id, name }));
        return JSON.stringify({ ok: true, repositories });
      }
      const previous = typeof taskId === 'string' ? jobs.get(taskId) : undefined;
      if (action === 'status' || action === 'cancel' || action === 'result' || action === 'follow_up') {
        if (
          !previous ||
          previous.event.owner.sessionId !== owner.sessionId ||
          previous.event.owner.workspace !== owner.workspace
        ) {
          return invalid('Unknown review task');
        }
        if (action === 'cancel') cancel(previous);
        if (action !== 'follow_up') {
          const report = previous.event.report;
          if (action !== 'result' || !report) return JSON.stringify(info(previous));
          let freshness = 'unknown';
          try {
            const current = await withReviewOwner(previous.event.owner, () =>
              reviewSnapshot(previous.roots, previous.scope),
            );
            freshness = current.fingerprint === previous.fingerprint ? 'current' : 'stale';
          } catch {
            /* Keep completed findings, but never assert a fresh snapshot. */
          }
          const { diff: _diff, ...details } = report;
          return JSON.stringify({
            ...details,
            ...info(previous),
            freshness,
            stale: freshness !== 'current',
            files: report.files,
          });
        }
      }
      if (action !== 'preview' && action !== 'start' && action !== 'follow_up') return invalid('Invalid review action');
      const cycle = cycles.get(key) ?? ({ attempts: 0 } as Cycle);
      cycles.set(key, cycle);
      if (cycle.stopped) return invalid('Review cycle closed');
      if (action === 'preview') {
        if (scope !== 'staged' && scope !== 'all' && scope !== 'task') return invalid('Specify staged, all or task');
        if (!Array.isArray(repos) || !repos.length || repos.length > 20 || new Set(repos).size !== repos.length)
          return invalid('Select 1–20 distinct repository IDs');
        const discovered = await discoverReviewRepos(owner.workspace);
        const selected = discovered.filter((r) => repos.includes(r.id));
        if (selected.length !== repos.length) return invalid('Unknown repository ID');
        const selection = {
          ids: selected.map((r) => r.id),
          roots: selected.map((r) => r.root),
          names: selected.map((r) => r.name),
        };
        const snapshot = await reviewSnapshot(selection.roots, scope);
        if (cycle.stopped) return invalid('Review cycle closed');
        cycle.preview = { ...selection, scope, fingerprint: snapshot.fingerprint, count: snapshot.files.length };
        return JSON.stringify({
          ok: true,
          scope,
          repos: selection.ids,
          names: selection.names,
          files: snapshot.files,
          fingerprint: snapshot.fingerprint,
        });
      }
      const preview = cycle.preview;
      if (
        !preview ||
        !fingerprint ||
        fingerprint !== preview.fingerprint ||
        (scope !== undefined && scope !== preview.scope) ||
        (repos !== undefined &&
          (!Array.isArray(repos) ||
            repos.length !== preview.ids.length ||
            !preview.ids.every((id) => repos.includes(id))))
      ) {
        return invalid('Preview this repository selection and confirm its fingerprint first');
      }
      const last = cycle.lastCompleted;
      const running = cycle.lastAttempt?.event.status === 'running' ? cycle.lastAttempt : undefined;
      const reusable = running ?? last;
      if (reusable && sameSelection(reusable, preview) && reusable.fingerprint === fingerprint) {
        return JSON.stringify({ ...info(reusable), reused: true });
      }
      if (running) return invalid('A review is already running for this turn');
      if (cycle.attempts >= 3) return invalid('Review limit reached (3 per user task)');
      let followUp: { previousId: string; ignored: number[] } | undefined;
      if (action === 'follow_up') {
        const report = previous?.event.report;
        if (
          !previous ||
          previous !== last ||
          !sameSelection(previous, preview) ||
          !report ||
          typeof report.reviewId !== 'string' ||
          !Array.isArray(report.findings)
        ) {
          return invalid('Follow up the latest completed review with the same scope and repositories');
        }
        const ignored = input.ignored ?? [];
        const findings = report.findings;
        if (!Array.isArray(ignored) || ignored.some((i) => !Number.isSafeInteger(i) || i < 0 || i >= findings.length))
          return invalid('Invalid ignored indexes');
        const skip = new Set<number>(ignored);
        findings.forEach((f, i) => {
          if (f.status === 'ignored') skip.add(i);
        });
        if (previous.event.round >= 2 && !findings.some((f, i) => f.priority <= 1 && !skip.has(i)))
          return invalid('Round 3 requires an open P0/P1');
        followUp = { previousId: report.reviewId, ignored: [...skip] };
      } else if (last?.event.status === 'completed')
        return invalid('Use follow_up; a new start cannot reset this review cycle');
      else if (!preview.count) return invalid('No changes to review');
      const id = randomUUID();
      const job: Job = {
        ...preview,
        abort: new AbortController(),
        event: {
          owner: { ...owner },
          taskId: id,
          round: followUp && previous ? previous.event.round + 1 : 1,
          scope: preview.scope,
          repos: preview.names,
          status: 'running',
          summary: 'Review running',
        },
      };
      cycle.attempts++;
      cycle.lastAttempt = job;
      jobs.set(id, job);
      emit(job, 'running', job.event.summary);
      const language = input.language === 'en-US' ? 'en-US' : 'zh-CN';
      setImmediate(() => void launch(job, language, followUp));
      return JSON.stringify(info(job));
    } catch (error) {
      return invalid(error instanceof Error ? error.message : 'Review request failed');
    }
  }
  function release(owner: ReviewOwner) {
    const key = ownerKey(owner);
    const cycle = cycles.get(key);
    if (cycle?.lastAttempt?.event.status === 'running') return false;
    if (cycle) cycle.stopped = true;
    retainReview(cycle?.lastCompleted?.event.report?.reviewId, false);
    cycles.delete(key);
    trimJobs();
    releaseReviewBaseline(owner);
    return true;
  }
  return { execute, subscribe, stop, release };
}

const manager = createReviewManager();
export const executeBackgroundReview = manager.execute;
export const subscribeReviews = manager.subscribe;
export const cancelOwnerReviews = manager.stop;
export const releaseOwnerReviews = manager.release;
