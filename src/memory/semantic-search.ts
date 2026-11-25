import { AsyncLocalStorage } from 'node:async_hooks';
import type { HostMemorySemanticQuery, MemorySemanticDocument } from '@mocode/protocol/host';

type SemanticSearch = (request: HostMemorySemanticQuery) => Promise<string[]>;
const providers = new AsyncLocalStorage<SemanticSearch>();
export const MEMORY_SEMANTIC_QUERY_MS = 1800;
export const MEMORY_SEMANTIC_TURN_MS = 700;

export function withMemorySemanticSearch<T>(provider: SemanticSearch, run: () => T): T {
  return providers.run(provider, run);
}

export function hasMemorySemanticSearch(): boolean {
  return providers.getStore() !== undefined;
}

/** 路径、ID 和明确命名稳定走原排名，短确认句也不做语义扩展。 */
export function canSearchSemantically(query: string, exact = false): boolean {
  const text = query.trim();
  return (
    !exact &&
    hasMemorySemanticSearch() &&
    text.length >= 4 &&
    !(/^\S+$/.test(text) && (/[\\/]/.test(text) || /\.[\da-z]{1,12}$/i.test(text)))
  );
}

/** 只保留本次语料中存在的语义 ID。关键词优先打破同分，双路命中按倒数排名加权。 */
export async function hybridMemoryIds(
  lexical: string[],
  documents: MemorySemanticDocument[],
  query: string,
  limit: number,
  budgetMs = MEMORY_SEMANTIC_QUERY_MS,
): Promise<string[]> {
  const provider = providers.getStore();
  if (!provider || !documents.length) return lexical.slice(0, limit);
  const candidates = documents.slice(0, 1600);
  const eligible = new Set(candidates.map(({ id }) => id));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const semantic = await Promise.race([
      provider({ query: query.slice(0, 600), documents: candidates, budgetMs }),
      new Promise<string[]>((resolve) => {
        timer = setTimeout(() => resolve([]), budgetMs);
      }),
    ]);
    const vector = [...new Set(semantic.filter((id) => eligible.has(id)))];
    if (!vector.length) return lexical.slice(0, limit);
    const scores = new Map<string, number>();
    for (const ranking of [lexical, vector]) {
      [...new Set(ranking)].forEach((id, index) => scores.set(id, (scores.get(id) ?? 0) + 1 / (21 + index)));
    }
    return [...scores]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([id]) => id);
  } catch {
    return lexical.slice(0, limit);
  } finally {
    clearTimeout(timer);
  }
}

export function entrySemanticDocuments(
  entries: readonly {
    id: string;
    name: string;
    summary: string;
    trigger?: string;
    action?: string;
    body?: string;
  }[],
): MemorySemanticDocument[] {
  return entries.map(({ id, name, summary, trigger, action, body }) => ({
    id,
    text: [name, summary, trigger, action, body?.slice(0, 700)].filter(Boolean).join('\n'),
  }));
}
