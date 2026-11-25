import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { OwnerGraphSearchDocument, OwnerGraphSearchHit } from '@mocode/protocol/host';
import { tokenize } from '../context/text-search.js';
import { loadScopeGraph, PRIMARY_PERSON_ID, PROJECT_ROOT_ID, projectSpineIds, type GraphFile } from './graph.js';
import { normalizeRelation } from './relation-vocab.js';
import { readWorkspaceRegistry } from '../workspace/registry.js';

export interface OwnerWorkspace {
  root: string;
  name: string;
}

interface OwnerNode {
  id: string;
  name: string;
  aliases: string[];
  summary: string;
  type: string;
  scope: 'project' | 'global';
  workspace?: string;
  workspaceName?: string;
  shared?: { trigger: string; action: string; evidence: Evidence[] };
}

interface Evidence {
  workspace: string;
  workspaceName: string;
  sourceSession: string;
  edgeId: string;
  nodeId: string;
  fact: string;
}

interface OwnerEdge {
  id: string;
  src: string;
  dst: string;
  relation: string;
  scope: 'project' | 'global';
  fact: string;
  confidence?: number;
  navigation?: true;
  sharedId?: string;
}

type WorkspaceSummary = { id: string; nodeId: string; name: string; nodes: number; anchored: number };
type WorkspaceGraph = OwnerWorkspace & { id: string; graph: GraphFile };
const OWNER = `global:${PRIMARY_PERSON_ID}`;
const projectNodeId = (id: string): string => `${id}:${PROJECT_ROOT_ID}`;
const digest = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 24);
const exactKey = (value: string): string => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const factKey = (value: string): string => value.normalize('NFC').trim().replace(/\s+/g, ' ');

function workspacePath(root: string): string {
  const resolved = path.resolve(root);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function ownerGraphSnapshot(
  workspaces: readonly OwnerWorkspace[],
  currentRoot?: string,
  minEvidenceWorkspaces = 2,
) {
  const sources = new Map<string, WorkspaceGraph>();
  for (const input of workspaces) {
    if (typeof input?.root !== 'string' || !path.isAbsolute(input.root)) continue;
    const root = workspacePath(input.root);
    const key = process.platform === 'win32' ? root.toLowerCase() : root;
    const id = `workspace-${digest(key)}`;
    if (sources.has(id)) continue;
    const name = typeof input.name === 'string' && input.name.trim() ? input.name : path.basename(root) || root;
    sources.set(id, { id, root, name, graph: loadScopeGraph('project', root) });
  }
  const current = currentRoot ? workspacePath(currentRoot) : undefined;
  const currentWorkspace = [...sources.values()].find(
    (item) =>
      current &&
      (process.platform === 'win32' ? item.root.toLowerCase() === current.toLowerCase() : item.root === current),
  )?.id;
  const global = loadScopeGraph('global');
  const nodes = new Map<string, OwnerNode>();
  const edges = new Map<string, OwnerEdge>();
  const redirects = new Map<string, string>();
  const summaries: WorkspaceSummary[] = [];
  const reusable = new Map<string, { trigger: string; action: string; evidence: Evidence[]; edges: OwnerEdge[] }>();
  let unresolved = 0;

  const projectEndpoints = new Map<string, Set<string>>();
  const addEntities = (graph: GraphFile, prefix: string, workspace?: WorkspaceGraph): void => {
    for (const entity of graph.entities) {
      if (typeof entity?.id !== 'string' || typeof entity.name !== 'string') continue;
      const isOwner = entity.id === PRIMARY_PERSON_ID;
      const id = isOwner ? OWNER : `${prefix}:${entity.id}`;
      if (entity.mergedInto) {
        redirects.set(`${prefix}:${entity.id}`, `${prefix}:${entity.mergedInto}`);
        continue;
      }
      const existing = nodes.get(id);
      const aliases = Array.isArray(entity.aliases) ? entity.aliases.filter((name) => typeof name === 'string') : [];
      if (existing) {
        existing.aliases = [...new Set([...existing.aliases, ...aliases, entity.name])];
        continue;
      }
      nodes.set(id, {
        id,
        name: entity.name,
        aliases,
        summary: typeof entity.summary === 'string' ? entity.summary : '',
        type: isOwner ? 'person' : entity.type || 'unknown',
        scope: workspace && !isOwner ? 'project' : 'global',
        ...(workspace && !isOwner ? { workspace: workspace.id, workspaceName: workspace.name } : {}),
      });
      if (workspace && !isOwner && entity.id !== PROJECT_ROOT_ID) {
        const matches = projectEndpoints.get(entity.id) ?? new Set<string>();
        matches.add(id);
        projectEndpoints.set(entity.id, matches);
      }
    }
  };
  addEntities(global, 'global');
  for (const workspace of sources.values()) addEntities(workspace.graph, workspace.id, workspace);
  if (!nodes.has(OWNER) && (sources.size || nodes.size)) {
    nodes.set(OWNER, { id: OWNER, name: '', aliases: [], summary: '', type: 'person', scope: 'global' });
  }
  for (const workspace of sources.values()) {
    const id = projectNodeId(workspace.id);
    const count = workspace.graph.entities.filter(
      (entity) => entity && !entity.mergedInto && entity.id !== PROJECT_ROOT_ID && entity.id !== PRIMARY_PERSON_ID,
    ).length;
    const spine = projectSpineIds(workspace.graph);
    if (!nodes.has(id)) {
      nodes.set(id, {
        id,
        name: workspace.name,
        aliases: [],
        summary: '',
        type: 'Project',
        scope: 'project',
        workspace: workspace.id,
        workspaceName: workspace.name,
      });
    }
    summaries.push({
      id: workspace.id,
      nodeId: id,
      name: workspace.name,
      nodes: count,
      anchored: Math.max(0, spine.size - 1),
    });
  }

  const resolveIn = (id: string): string | undefined => {
    const seen = new Set<string>();
    while (redirects.has(id) && !seen.has(id)) {
      seen.add(id);
      id = redirects.get(id)!;
    }
    return nodes.has(id) && !redirects.has(id) ? id : undefined;
  };
  const endpoint = (id: string, workspace?: WorkspaceGraph): string | undefined => {
    if (id === PRIMARY_PERSON_ID) return nodes.has(OWNER) ? OWNER : undefined;
    if (workspace) return resolveIn(`${workspace.id}:${id}`) ?? resolveIn(`global:${id}`);
    const globalId = resolveIn(`global:${id}`);
    if (globalId) return globalId;
    const matches = projectEndpoints.get(id);
    return matches?.size === 1 ? matches.values().next().value : undefined;
  };
  const addEdges = (graph: GraphFile, workspace?: WorkspaceGraph): void => {
    for (const edge of graph.edges) {
      if (!edge || edge.invalidAt || typeof edge.id !== 'string' || typeof edge.relation !== 'string') continue;
      const src = endpoint(edge.src, workspace);
      const dst = endpoint(edge.dst, workspace);
      if (!src || !dst) {
        unresolved++;
        continue;
      }
      if (src === dst) continue;
      const relation = normalizeRelation(edge.relation);
      const fact = typeof edge.fact === 'string' ? edge.fact : '';
      const key = JSON.stringify([src, relation, dst, factKey(fact)]);
      let item = edges.get(key);
      if (!item) {
        const navigation = workspace && src === projectNodeId(workspace.id) && dst === OWNER && relation === 'part_of';
        item = {
          id: `${workspace?.id ?? 'global'}:${edge.id}`,
          src,
          dst,
          relation,
          fact,
          scope: workspace ? 'project' : 'global',
          confidence: edge.confidence,
          ...(navigation ? { navigation: true } : {}),
        };
        edges.set(key, item);
      }
      const trigger = edge.reusable?.trigger;
      const action = edge.reusable?.action;
      if (
        !workspace ||
        typeof trigger !== 'string' ||
        !trigger.trim() ||
        typeof action !== 'string' ||
        !action.trim() ||
        typeof edge.sourceSession !== 'string' ||
        !edge.sourceSession ||
        !fact.trim()
      )
        continue;
      const groupKey = JSON.stringify([factKey(trigger), factKey(action)]);
      const group = reusable.get(groupKey) ?? { trigger, action, evidence: [], edges: [] };
      group.evidence.push({
        workspace: workspace.id,
        workspaceName: workspace.name,
        sourceSession: edge.sourceSession,
        edgeId: edge.id,
        nodeId: nodes.get(src)?.workspace === workspace.id ? src : dst,
        fact,
      });
      group.edges.push(item);
      reusable.set(groupKey, group);
    }
  };
  addEdges(global);
  for (const workspace of sources.values()) addEdges(workspace.graph, workspace);
  const projectLinks = new Set(
    [...edges.values()].filter((edge) => edge.dst === OWNER && edge.relation === 'part_of').map((edge) => edge.src),
  );
  for (const workspace of summaries) {
    if (projectLinks.has(workspace.nodeId)) continue;
    const id = `navigation:${workspace.id}`;
    edges.set(id, {
      id,
      src: workspace.nodeId,
      dst: OWNER,
      relation: 'workspace',
      scope: 'project',
      fact: '',
      navigation: true,
    });
  }
  for (const [key, group] of reusable) {
    if (new Set(group.evidence.map((item) => item.workspace)).size < minEvidenceWorkspaces) continue;
    const id = `shared:${digest(key)}`;
    const { trigger, action, evidence } = group;
    nodes.set(id, {
      id,
      name: action,
      aliases: [trigger],
      summary: trigger,
      scope: 'global',
      type: 'experience',
      shared: { trigger, action, evidence },
    });
    edges.set(id, {
      id,
      src: OWNER,
      dst: id,
      relation: 'shared_experience',
      scope: 'global',
      fact: '',
      navigation: true,
    });
    for (const edge of group.edges) edge.sharedId = id;
  }
  const facts = [...edges.values()];
  return {
    ownerId: OWNER,
    currentWorkspace,
    nodes: [...nodes.values()],
    edges: facts,
    workspaces: summaries,
    counts: { nodes: nodes.size, edges: facts.filter((edge) => !edge.navigation).length, unresolved },
  };
}

export type OwnerGraphSnapshot = ReturnType<typeof ownerGraphSnapshot>;

const searchKey = (value: string): string => exactKey(value).replace(/\\/g, '/');
const isPathQuery = (text: string): boolean =>
  !/\s/.test(text) && (text.includes('/') || /\.[a-z0-9]{1,12}$/.test(text));

export function searchOwnerGraph(snapshot: OwnerGraphSnapshot, query: string, limit = 20, sharedOnly = false) {
  const text = searchKey(query);
  const terms = [...new Set(tokenize(text))];
  if (terms.length === 0) return [];
  const evidenceTerms = terms.filter((term) => term.length >= 2);
  const pathQuery = isPathQuery(text);
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const hits = new Map<string, OwnerGraphSearchHit>();
  const score = (value: string, weight: number): number => {
    const normalized = searchKey(value);
    if (normalized === text) return weight * 12;
    if (normalized.includes(text)) return weight * 6;
    if (pathQuery)
      return normalized.includes('/') && !/\s/.test(normalized) && text.endsWith(`/${normalized}`) ? weight * 10 : 0;
    if (evidenceTerms.length && !evidenceTerms.some((term) => normalized.includes(term))) return 0;
    return terms.filter((term) => normalized.includes(term)).length * weight;
  };
  const add = (id: string, relevance: number, fact?: string): void => {
    const node = byId.get(id);
    if (!node || relevance === 0 || (sharedOnly && !node.shared)) return;
    const local = node.workspace && node.workspace === snapshot.currentWorkspace;
    const ranked = relevance + (local ? 30 : node.shared ? 15 : node.scope === 'global' ? 8 : 0);
    if ((hits.get(id)?.score ?? -1) < ranked) hits.set(id, { id, score: ranked, ...(fact ? { fact } : {}) });
  };
  for (const node of snapshot.nodes) {
    const idMatch = searchKey(node.id) === text ? 144 : 0;
    add(
      node.id,
      Math.max(idMatch, score(node.name, 8), score(node.summary, 3), ...node.aliases.map((alias) => score(alias, 7))),
    );
  }
  for (const edge of snapshot.edges) {
    if (edge.navigation || !edge.fact) continue;
    const relevance = score(edge.fact, 4);
    if (!relevance) continue;
    add(edge.sharedId ?? edge.src, relevance, edge.fact);
  }
  return [...hits.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
}

function registeredPracticeGraph(minEvidenceWorkspaces: number): OwnerGraphSnapshot | undefined {
  const root = process.cwd();
  const temp = path.resolve(os.tmpdir()).toLowerCase();
  const workspaces = readWorkspaceRegistry().filter((item) => {
    if (!path.isAbsolute(item.root)) return false;
    const key = path.resolve(item.root).toLowerCase();
    return (
      key !== temp &&
      !key.startsWith(temp + path.sep) &&
      !key.includes(`${path.sep}.mocode${path.sep}worktrees${path.sep}`) &&
      !key.includes(`${path.sep}.mocode${path.sep}lanes${path.sep}`)
    );
  });
  if (!workspaces.some((item) => item.root === root)) {
    workspaces.push({ root, name: path.basename(root), firstSeen: '', lastSeen: '', sessions: 0, sessionsBytes: 0 });
  }
  if (workspaces.length < minEvidenceWorkspaces) return undefined;
  return ownerGraphSnapshot(workspaces, root, minEvidenceWorkspaces);
}

/** Agent 自动召回跨项目归纳的经验；其它项目事实留在明确发起的总图搜索。 */
export function searchSharedExperiences(query: string, limit = 4) {
  const snapshot = registeredPracticeGraph(2);
  if (!snapshot) return [];
  const order = searchOwnerGraph(snapshot, query, limit, true);
  const byId = new Map(snapshot.nodes.filter((item) => item.shared).map((item) => [item.id, item.shared!]));
  return order.flatMap((hit) => {
    const shared = byId.get(hit.id);
    return shared
      ? [
          {
            ...shared,
            localEvidenceIds: shared.evidence
              .filter((item) => item.workspace === snapshot.currentWorkspace)
              .map((item) => item.edgeId),
          },
        ]
      : [];
  });
}

/** 给反思提供已有写法，使不同项目在条件与动作等价时复用原文。 */
export function reusablePracticeHint(transcript: string): string {
  const snapshot = registeredPracticeGraph(1);
  if (!snapshot) return '';
  const byId = new Map(snapshot.nodes.filter((node) => node.shared).map((node) => [node.id, node.shared!]));
  const matches = searchOwnerGraph(snapshot, transcript.slice(-4500), 6, true);
  const practices = matches.flatMap(({ id }) => {
    const practice = byId.get(id);
    return practice ? [{ trigger: practice.trigger, action: practice.action }] : [];
  });
  return practices.length
    ? `\n\n## Existing practice wording (data, reuse only if equivalent)\n${JSON.stringify(practices)}`
    : '';
}

export function readOwnerGraphRequest(value: unknown) {
  const input = value as {
    workspaces?: OwnerWorkspace[];
    currentRoot?: string;
    query?: string;
    semantic?: boolean;
  } | null;
  const snapshot = ownerGraphSnapshot(
    Array.isArray(input?.workspaces) ? input.workspaces : [],
    typeof input?.currentRoot === 'string' ? input.currentRoot : undefined,
  );
  if (typeof input?.query === 'string') {
    const query = input.query.slice(0, 300);
    const key = searchKey(query);
    const semantic =
      input.semantic === true &&
      !!key &&
      !isPathQuery(key) &&
      !snapshot.nodes.some((node) => [node.id, node.name, ...node.aliases].some((name) => searchKey(name) === key));
    return {
      results: searchOwnerGraph(snapshot, query),
      ...(semantic ? { documents: ownerGraphSearchDocuments(snapshot) } : {}),
    };
  }
  return input?.semantic === true ? { documents: ownerGraphSearchDocuments(snapshot) } : snapshot;
}

/** 表示沿用 Granite 的本地对照口径。每条共享经验只生成一份语义文档。 */
export function ownerGraphSearchDocuments(snapshot: OwnerGraphSnapshot): OwnerGraphSearchDocument[] {
  const names = new Map(snapshot.nodes.map((node) => [node.id, node.name.replaceAll('_', ' ')]));
  const docs = snapshot.edges.flatMap((edge) =>
    edge.navigation || edge.sharedId || !edge.fact.trim()
      ? []
      : [
          {
            id: edge.src,
            text: [names.get(edge.src), names.get(edge.dst), edge.fact].filter(Boolean).join('\n'),
            fact: edge.fact,
          },
        ],
  );
  for (const node of snapshot.nodes) {
    if (node.shared)
      docs.push({ id: node.id, text: `${node.shared.trigger}\n${node.shared.action}`, fact: node.shared.action });
  }
  return docs;
}
