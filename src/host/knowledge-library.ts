import { isMemoryEnabled } from '../config/index.js';
import { edgeActiveAt, loadScopeGraph } from '../memory/graph.js';
import { loadAll } from '../memory/store.js';

function projectEntries() {
  return loadAll().filter((e) => e.scope === 'project' && e.status === 'active');
}

function provenance(e: ReturnType<typeof loadAll>[number]) {
  return {
    ...(e.source?.session ? { fromSession: e.source.session } : {}),
    ...(e.source?.file ? { seededFrom: e.source.file } : {}),
  };
}

export async function readNote(id: string): Promise<{
  body: string;
  fromSession?: string;
  seededFrom?: string;
  missing?: boolean;
}> {
  const note = isMemoryEnabled() && projectEntries().find((e) => e.id === id);
  if (!note) return { body: '', missing: true };
  return { body: note.body || note.summary, ...provenance(note) };
}

function episodeTitle(body: string): string {
  const requests = body.split(/^## 请求[^\n]*$/m)[1]?.split(/^## /m)[0] ?? '';
  return requests.match(/^[-*] +(.+)$/m)?.[1]?.trim() ?? '';
}

function snippet(text: string, q: string): string | undefined {
  const at = text.toLowerCase().indexOf(q);
  if (at < 0) return;
  const start = Math.max(0, at - 55);
  const end = at + Math.min(q.length, 160) + 80;
  return `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

// 避免把 ID、文件路径、整条陈述当作主题。短英文名必须命中词边界。
const readable = (name: string) =>
  name.length >= 2 && name.length <= 40 && !/[\/\\。；\n]|^session |^m-[a-f0-9]{8}/i.test(name);
function mentions(text: string, term: string) {
  let at = text.indexOf(term);
  while (at !== -1) {
    if (
      !(/[a-z0-9]/.test(term[0]) && /[a-z0-9]/.test(text[at - 1] ?? '')) &&
      !(/[a-z0-9]/.test(term[term.length - 1]) && /[a-z0-9]/.test(text[at + term.length] ?? ''))
    )
      return true;
    at = text.indexOf(term, at + 1);
  }
  return false;
}

export async function readLibrary(query = ''): Promise<{
  entries: Record<string, unknown>[];
  facts: Record<string, unknown>[];
}> {
  const entries: Record<string, unknown>[] = [];
  const facts: Record<string, unknown>[] = [];
  if (!isMemoryEnabled()) return { entries, facts };
  const now = Date.now();
  const q = query.trim().toLowerCase();
  const notes = projectEntries().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  const notesById = new Map(notes.map((e) => [e.id, e]));
  const graph = loadScopeGraph('project');
  const entities = new Map(graph.entities.filter((e) => !e.mergedInto).map((e) => [e.id, e]));
  const linked = new Map<string, Set<string>>();
  const names = new Map<string, string | null>();
  for (const entity of entities.values()) {
    for (const alias of [entity.name, ...(entity.aliases ?? [])]) {
      const term = alias.trim().toLowerCase();
      if (!readable(term)) continue;
      names.set(term, names.has(term) && names.get(term) !== entity.id ? null : entity.id);
    }
  }
  for (const edge of graph.edges) {
    if (edge.cold || !edgeActiveAt(edge, now)) continue;
    const src = entities.get(edge.src);
    const dst = entities.get(edge.dst);
    if (!src || !dst) continue;
    const note = edge.sourceEntry ? notesById.get(edge.sourceEntry) : undefined;
    if (edge.sourceEntry && !note) continue;
    if (note) {
      const ids = linked.get(note.id) ?? new Set<string>();
      ids.add(src.id).add(dst.id);
      linked.set(note.id, ids);
    }
    if (!q) continue;
    const text = edge.fact || `${src.name} → ${edge.relation.replaceAll('_', ' ')} → ${dst.name}`;
    if (
      ![text, src.name, dst.name, ...(src.aliases ?? []), ...(dst.aliases ?? [])].some((s) =>
        s.toLowerCase().includes(q),
      )
    )
      continue;
    const session = edge.sourceSession || note?.source?.session;
    facts.push({ text, updatedAt: edge.validAt, ...(session ? { fromSession: session } : {}) });
  }

  const labels = [...names].sort(([a], [b]) => b.length - a.length);
  for (const e of notes) {
    const body = e.body ?? '';
    const title = e.type === 'episode' ? episodeTitle(body) : '';
    const summary = title || e.summary;
    const text = `${title || e.name}\n${summary}`.toLowerCase();
    const ids = linked.get(e.id);
    const topics = new Set<string>();
    const addTopic = (id: string) => {
      const label = entities.get(id)?.name;
      if (label && readable(label) && label !== e.name && names.get(label.toLowerCase()) === id) topics.add(label);
    };
    for (const [term, id] of labels) if (id && ids?.has(id) && mentions(text, term)) addTopic(id);
    ids?.forEach(addTopic);
    for (const [term, id] of labels) if (id && mentions(text, term)) addTopic(id);
    const heading = summary.match(/^(?:【([^】]+)】|([^：:\n]+)[：:])/u);
    const explicit = (heading?.[1] || heading?.[2] || '').trim();
    const [topic = readable(explicit) && explicit.length <= 16 ? explicit : '未归类', ...related] = topics;
    const hit = q
      ? (snippet(body, q) ?? snippet(e.summary, q) ?? snippet(e.name, q) ?? snippet([topic, ...related].join(' · '), q))
      : undefined;
    if (q && !hit) continue;
    entries.push({
      id: e.id,
      name: title || e.name,
      summary,
      type: e.type,
      scope: e.scope,
      status: e.status,
      updatedAt: e.updatedAt,
      topic,
      related,
      ...provenance(e),
      ...(hit ? { snippet: hit } : {}),
    });
  }
  return { entries, facts };
}
