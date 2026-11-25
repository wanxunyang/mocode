import { contentHash } from '../changeset/hash.js';
import { appendAudit } from './audit.js';
import {
  attachVerifiedProjectFiles,
  loadScopeGraph,
  orphanEdgeReport,
  projectSpineIds,
  resolveOrphanEdge,
  verifiedProjectFile,
  PRIMARY_PERSON_ID,
  PROJECT_ROOT_ID,
  type GraphFile,
  type ResolveOrphanInput,
} from './graph.js';
const VERIFIED_COMPONENTS = 'component-verified';

export function projectDetachedComponents(graph: GraphFile, spine = projectSpineIds(graph)) {
  const entities = new Map(
    graph.entities
      .filter((entity) => !entity.mergedInto && entity.id !== PROJECT_ROOT_ID && entity.id !== PRIMARY_PERSON_ID)
      .map((entity) => [entity.id, entity]),
  );
  const links = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    if (edge.invalidAt || !entities.has(edge.src) || !entities.has(edge.dst)) continue;
    for (const [a, b] of [
      [edge.src, edge.dst],
      [edge.dst, edge.src],
    ] as const) {
      const neighbors = links.get(a) ?? new Set<string>();
      neighbors.add(b);
      links.set(a, neighbors);
    }
  }
  const examined = new Set<string>();
  const components = [];
  for (const seed of [...entities.keys()].sort()) {
    if (spine.has(seed) || examined.has(seed)) continue;
    const group = new Set([seed]);
    for (const id of group) {
      examined.add(id);
      for (const neighbor of links.get(id) ?? []) if (!spine.has(neighbor)) group.add(neighbor);
    }
    components.push([...group].sort().map((id) => entities.get(id)!));
  }
  return components;
}

/** 以有效边为单位保留整个组件，只有可核验的文件归属提供直接挂接操作。 */
function projectComponentReview(graph: GraphFile) {
  const proposals = projectDetachedComponents(graph).map((component) => {
    const members = component.map(({ id, name }) => ({ id, name }));
    const ids = members.map(({ id }) => id);
    const group = new Set(ids);
    const evidence = members.flatMap((entity) => {
      const file = verifiedProjectFile(entity.name);
      return file ? [{ id: entity.id, file }] : [];
    });
    const supportingEdges = graph.edges.filter((edge) => !edge.invalidAt && group.has(edge.src) && group.has(edge.dst));
    const id = `component-${contentHash(JSON.stringify(ids))}`;
    const first = evidence[0];
    return {
      id,
      members,
      evidence,
      facts: supportingEdges.map((edge) => edge.fact).filter(Boolean),
      token: first ? contentHash(JSON.stringify([process.cwd(), members, supportingEdges, first])) : undefined,
    };
  });
  return proposals.sort((a, b) => Number(!!b.token) - Number(!!a.token) || b.members.length - a.members.length);
}

function verifiedBatch(components: ReturnType<typeof projectComponentReview>) {
  const actions = components.filter((item) => item.token);
  return actions.length > 1
    ? {
        id: VERIFIED_COMPONENTS,
        count: actions.length,
        token: contentHash(JSON.stringify(actions.map(({ id, token }) => [id, token]))),
      }
    : undefined;
}

export function orphanReviewReport() {
  const report = orphanEdgeReport(200);
  const graphs = { project: loadScopeGraph('project'), global: loadScopeGraph('global') };
  const edges = report.edges.map((edge) => {
    const { edgeId, verdict, scope, candidates } = edge;
    const graph = graphs[scope];
    const otherGraph = graphs[scope === 'project' ? 'global' : 'project'];
    let action: ResolveOrphanInput | undefined;
    const candidate = candidates[0];
    // 在同一图域内处置，避免同名的跨域枢纽被误当成同一个实体。
    if (verdict === 'drop') action = { edgeId, verdict };
    if (
      (verdict === 'merge' || verdict === 'anchor') &&
      candidate?.kind === verdict &&
      graph.entities.some(
        (entity) => entity.id === candidate.id && entity.name === candidate.name && !entity.mergedInto,
      )
    ) {
      action = {
        edgeId,
        verdict,
        target: candidate.id,
        endSide: candidate.endSide,
        ...(verdict === 'merge' ? { mergeEnd: edge[candidate.endSide].id } : {}),
      };
    }
    if (otherGraph.edges.some((item) => item.id === edgeId)) action = undefined;
    const token = action && contentHash(JSON.stringify([process.cwd(), edge, action]));
    return { ...edge, token, action };
  });
  const components = projectComponentReview(graphs.project);
  return { ...report, edges, components, verifiedBatch: verifiedBatch(components) };
}

export function applyReviewedOrphan(edgeId: string, token: string) {
  if (edgeId.startsWith('component-')) {
    const components = projectComponentReview(loadScopeGraph('project'));
    const selected =
      edgeId === VERIFIED_COMPONENTS && verifiedBatch(components)?.token === token
        ? components.filter((item) => item.token)
        : components.filter((item) => item.id === edgeId && item.token === token);
    const files = selected.flatMap((item) => item.evidence.slice(0, 1));
    if (!files.length) return { ok: false as const, reason: '图谱建议已变更，请重新复核。' };
    const result = attachVerifiedProjectFiles(files);
    if (!result.ok) return result;
    if (result.edgeIds.length)
      appendAudit({
        at: new Date().toISOString(),
        action: 'write',
        detail: `user confirmed ${result.edgeIds.length} component anchors`,
        ids: result.edgeIds,
        scope: 'project',
      });
    return { ok: true as const, detail: `${result.edgeIds.length} → ${PROJECT_ROOT_ID}` };
  }
  const edge = orphanReviewReport().edges.find((item) => item.edgeId === edgeId && item.token === token);
  if (!edge?.action) return { ok: false as const, reason: '图谱建议已变更，请重新复核。' };
  const result = resolveOrphanEdge(edge.action);
  if (result.ok)
    appendAudit({
      at: new Date().toISOString(),
      action: 'write',
      detail: `user confirmed orphan ${result.verdict}`,
      ids: [edgeId],
      scope: edge.scope,
    });
  return result;
}
