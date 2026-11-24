import { TextSearchIndex, type TextSearchOptions } from '../context/text-search.js';
import { MEMORY_SEARCH_MIN_EVIDENCE } from '../tools/constants.js';

interface MemorySearchDocument {
  id: string;
  name: string;
  summary: string;
  body?: string;
}

/** 主动搜索、静默召回与评测共享字段权重和生产相关性判据。 */
export function buildMemorySearchIndex(entries: readonly MemorySearchDocument[], options?: TextSearchOptions) {
  return new TextSearchIndex(
    entries.map(({ id, name, summary, body }) => ({
      id,
      fields: [
        { text: name, weight: 10 },
        { text: id, weight: 8 },
        { text: summary, weight: 5 },
        { text: body ?? '', weight: 1 },
      ],
    })),
    options ?? {
      minEvidenceMatched: MEMORY_SEARCH_MIN_EVIDENCE,
      minEvidenceCoverage: 0.24,
      requireAsciiEvidence: true,
    },
  );
}
