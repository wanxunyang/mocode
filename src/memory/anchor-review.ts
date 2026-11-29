import path from 'node:path';
import { contentHash } from '../changeset/hash.js';
import { anchorLabel, buildAnchor, evaluateAnchor, evaluateAnchors } from './anchor.js';
import { collectRelocationProposals } from './anchor-relocate.js';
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
  const evaluations = (entry.anchors ?? []).map((anchor) => evaluateAnchor(anchor));
  const movable = evaluations.filter(
    ({ anchor, status }) => status === 'missing' && (anchor.kind ?? 'file') === 'file' && !path.isAbsolute(anchor.path),
  );
  const proposals =
    entry.scope === 'project' && movable.length
      ? collectRelocationProposals(undefined, [{ ...entry, anchors: movable.map(({ anchor }) => anchor) }]).proposals
      : [];
  return evaluations.map(({ anchor, status, detail }, index) => {
    const proposed = proposals.find((proposal) => proposal.from === anchor.path && proposal.symbol === anchor.symbol);
    const relocates =
      proposed &&
      !evaluations.some(
        ({ anchor: other }) =>
          (other.kind ?? 'file') === 'file' && other.path === proposed.to && other.symbol === anchor.symbol,
      );
    const built = relocates
      ? buildAnchor({ ...anchor, path: proposed.to })
      : status === 'stale'
        ? buildAnchor(anchor)
        : undefined;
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
    return {
      index,
      anchor,
      status,
      detail,
      replacement,
      token,
      movedTo: relocates && replacement ? replacement.path : undefined,
    };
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
    anchors: inspectAnchors(entry).map(({ anchor, status, detail, token, movedTo }) => ({
      label: anchorLabel(anchor),
      path: anchor.path,
      kind: anchor.kind ?? 'file',
      status,
      detail,
      token,
      movedTo,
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
  const reason = selected.movedTo ? 'user confirmed anchor relocation' : 'user confirmed anchor content';
  const result = replaceAnchors(id, anchors, reason, scope);
  if (result.ok) appendAudit({ at: new Date().toISOString(), action: 'write', detail: reason, ids: [id], scope });
  return result;
}

// ── 终端侧编排层(R2.8)────────────────────────────────────────────────────
//
// 上面三个函数是执行面(唯一调用方原本是 Electron 的 host command)。终端的
// `/memory anchor review` 需要三件执行面不提供的东西:**可打印的 1-based 序号**
// (用户照着列表敲数字,而不是抄 UUID)、**令牌前缀**(完整令牌 64 位字符没法
// 让人肉眼对照)、以及**按锚点序号刷新**(让人手抄 token 是把内部约定外泄)。
// 这里只做列表/详情的整形与序号→令牌的转换,判定与落库仍走上面的函数,
// 避免出现第二套哈希口径。

function shortToken(token: string): string {
  return token.slice(0, 8);
}

/** 待复核队列:只列 active 且有失效锚点的条目,序号从 1 连续。 */
export function listReviewQueue(): Array<{
  index: number;
  id: string;
  scope: MemoryScope;
  name: string;
  changed: number;
  missing: number;
}> {
  return listAnchorIssues().map((issue, i) => ({ index: i + 1, ...issue }));
}

/**
 * 单条复核详情。锚点数组顺序即 `inspectAnchors` 的顺序,因此下标就是
 * `/memory show` 里看到的序号 —— 复用 `inspectAnchorIssue` 而不是重算
 * replacement/token,是因为那套哈希刻意绑定「核对那一刻的条目与文件版本」,
 * 另写一份就会在「详情展示」与「确认写入」之间出现两个不同的判据。
 */
export function inspectReviewItem(
  id: string,
  scope: MemoryScope,
):
  | {
      id: string;
      scope: MemoryScope;
      name: string;
      summary: string;
      anchors: Array<{
        index: number;
        label: string;
        status: string;
        detail?: string;
        token: string;
        tokenShort: string;
        movedTo?: string;
        refreshable: boolean;
      }>;
    }
  | undefined {
  const issue = inspectAnchorIssue(id, scope);
  if (!issue) return undefined;
  return {
    id: issue.id,
    scope: issue.scope,
    name: issue.name,
    summary: issue.summary,
    anchors: issue.anchors.map((anchor, index) => {
      // 没有 token 就没有 replacement:`unknown`(URL/超大文件)与
      // 「文件已删且没有可定位的搬家目标」都落在这一类,它们不是可刷新项。
      const refreshable = !!anchor.token && (anchor.status === 'stale' || anchor.status === 'missing');
      return {
        index,
        label: anchor.label,
        status: anchor.status,
        ...(anchor.detail ? { detail: anchor.detail } : {}),
        token: anchor.token ?? '',
        tokenShort: anchor.token ? shortToken(anchor.token) : '',
        ...(anchor.movedTo ? { movedTo: anchor.movedTo } : {}),
        refreshable,
      };
    }),
  };
}

/**
 * 按锚点序号刷新。
 *
 * `expectedToken` 是「用户看到详情时」那次渲染给出的令牌。终端把确认拆成两条命令
 * (先 `/memory anchor review 3` 看,再 `… 3 2` 写),两次之间文件完全可能被改过;
 * 若这里当场重算令牌再写入,就等于**用旧判断确认了新内容**——那正是 contentHash
 * 令牌要防的事。所以带上它、且与此刻重算的不一致时返回 `review-changed`,让用户
 * 重新看一遍。省略它只在调用方确实刚刚同步渲染过同一份内容时才是正确的。
 *
 * `not-found` / `review-changed` / `blocked` 都原样透传:
 *  - `review-changed` 不能自动重试(见上);
 *  - `blocked` 是 `/memory pause` 或 `MEMORY_ENABLED=false`,用户需要知道没写成。
 */
export function applyReviewPick(
  id: string,
  scope: MemoryScope,
  anchorIndex: number,
  expectedToken?: string,
):
  | { ok: true; id: string; label: string; movedTo?: string }
  | { ok: false; reason: 'not-found' | 'review-changed' | 'not-refreshable' | 'blocked' } {
  const entry = activeEntry(id, scope);
  if (!entry) return { ok: false, reason: 'not-found' };
  const selected = inspectAnchors(entry).find((item) => item.index === anchorIndex);
  if (!selected?.replacement || !selected.token) return { ok: false, reason: 'not-refreshable' };
  if (expectedToken !== undefined && selected.token !== expectedToken) return { ok: false, reason: 'review-changed' };
  const result = refreshReviewedAnchor(id, scope, selected.token);
  if (!result.ok) {
    if ('blocked' in result) return { ok: false, reason: 'blocked' };
    if ('notFound' in result) return { ok: false, reason: 'not-found' };
    return { ok: false, reason: 'review-changed' };
  }
  return {
    ok: true,
    id,
    label: anchorLabel(selected.anchor),
    ...(selected.movedTo ? { movedTo: selected.movedTo } : {}),
  };
}
