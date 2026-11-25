import type { OwnerGraphSearchHit } from '@mocode/protocol/host';

/** 词面与余弦分数的量纲无关，按各自排名做倒数融合。分数相同保留词面结果的优先级。 */
export function fuseEmbeddingRanks(
  lexical: readonly OwnerGraphSearchHit[], semantic: readonly OwnerGraphSearchHit[], limit = 20,
): OwnerGraphSearchHit[] {
  if (!semantic.length) return lexical.slice(0, limit);
  const combined = new Map<string, OwnerGraphSearchHit>();
  for (const ranking of [lexical, semantic]) {
    const seen = new Set<string>();
    for (const [index, hit] of ranking.entries()) {
      if (seen.has(hit.id)) continue;
      seen.add(hit.id);
      const current = combined.get(hit.id);
      const fact = current?.fact ?? hit.fact;
      combined.set(hit.id, { id: hit.id, score: (current?.score ?? 0) + 1 / (21 + index), ...(fact ? { fact } : {}) });
    }
  }
  return [...combined.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}
