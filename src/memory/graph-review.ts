import { contentHash } from '../changeset/hash.js';
import { appendAudit } from './audit.js';
import { loadScopeGraph, orphanEdgeReport, resolveOrphanEdge, type ResolveOrphanInput } from './graph.js';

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
  return { ...report, edges };
}

export function applyReviewedOrphan(edgeId: string, token: string) {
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
