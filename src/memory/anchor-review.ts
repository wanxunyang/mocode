import { contentHash } from '../changeset/hash.js';
import { anchorLabel, buildAnchor, evaluateAnchor, evaluateAnchors } from './anchor.js';
import { appendAudit } from './audit.js';
import { loadAll, replaceAnchors, type MemoryEntry, type MemoryScope } from './store.js';

export function listAnchorIssues() {
  const entries = loadAll().filter((entry) => entry.status === 'active' && entry.anchors?.length);
  return entries.flatMap(({ id, scope, name, anchors }) => {
    const state = evaluateAnchors(anchors);
    return state.stale ? [{ id, scope, name, changed: state.changed.length, missing: state.missing.length }] : [];
  });
}

function activeEntry(id: string, scope: MemoryScope): MemoryEntry | undefined {
  return loadAll().find((entry) => entry.id === id && entry.scope === scope && entry.status === 'active');
}

function inspectAnchors(entry: MemoryEntry) {
  return (entry.anchors ?? []).map((anchor, index) => {
    const { status, detail } = evaluateAnchor(anchor);
    const built = status === 'stale' ? buildAnchor(anchor) : undefined;
    const replacement = built?.ok ? built.anchor : undefined;
    // 确认绑定到当时展示的记忆和文件版本，避免核对期间的改动被当成已确认。
    const token =
      replacement &&
      contentHash(
        JSON.stringify([
          process.cwd(),
          entry.scope,
          entry.id,
          entry.name,
          entry.summary,
          entry.body,
          index,
          anchor,
          replacement,
        ]),
      );
    return { index, anchor, status, detail, replacement, token };
  });
}

export function inspectAnchorIssue(id: string, scope: MemoryScope) {
  const entry = activeEntry(id, scope);
  if (!entry) return undefined;
  return {
    id,
    scope,
    name: entry.name,
    summary: entry.summary,
    body: entry.body,
    anchors: inspectAnchors(entry).map(({ anchor, status, detail, token }) => ({
      label: anchorLabel(anchor),
      path: anchor.path,
      kind: anchor.kind ?? 'file',
      status,
      detail,
      token,
    })),
  };
}

export function refreshReviewedAnchor(id: string, scope: MemoryScope, token: string) {
  const entry = activeEntry(id, scope);
  if (!entry) return { ok: false as const, reason: 'not-found' as const };
  const selected = inspectAnchors(entry).find((item) => item.token === token);
  if (!selected?.replacement || !entry.anchors) return { ok: false as const, reason: 'review-changed' as const };
  const anchors = [...entry.anchors];
  anchors[selected.index] = selected.replacement;
  const reason = 'user confirmed anchor content';
  const result = replaceAnchors(id, anchors, reason, scope);
  if (result.ok) appendAudit({ at: new Date().toISOString(), action: 'write', detail: reason, ids: [id], scope });
  return result;
}
