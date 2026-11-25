import type { Tool } from '../types.js';
import {
  addTriple,
  graphStats,
  neighborsOf,
  orphanEdgeReport,
  parseAsOf,
  pathBetween,
  resolveOrphanEdge,
  type EdgeProvenance,
  type OrphanEdgeReport,
} from '../../memory/graph.js';
import { formatRecallStats } from '../../memory/recall-stats.js';

// ---------- memory_graph ----------
// 知识图谱维护工具:邻居遍历(1-3 跳,可 relation 过滤)、两点最短路径、手工加三元组、看图统计。
// 关键词搜索已并入 memory_search(条目 + 图谱事实一次返回),本工具不再提供 search。
// 底层 memory-graph.json(Graphiti 式时序边:新事实取代旧边时旧边置 invalidAt,不删)。
// neighbors/path/stats 只读;add 写。

function fmtEdges(
  edges: { src: string; dst: string; relation: string; fact: string; invalidAt: string | null }[],
): string {
  if (edges.length === 0) return '(无边)';
  return edges.map((e) => `${e.src} --[${e.relation}]--> ${e.dst}${e.fact ? ` (${e.fact})` : ''}`).join('\n');
}

function fmtEntities(entities: { id: string; name: string; summary: string; scope: string }[]): string {
  if (entities.length === 0) return '(无实体)';
  return entities.map((e) => `- ${e.id}: ${e.name}${e.summary ? ` — ${e.summary}` : ''} [${e.scope}]`).join('\n');
}

/**
 * 一条孤岛边的可读块。
 *
 * 为什么把 verdict 放在第一行:`drop` / `merge` / `anchor` / `review` 要求四种完全不同的
 * 动作,混在一段长文本里人只会看候选锚点然后随手挑一个——而"挑错锚点"正是这里唯一
 * 不可逆的错误(合并会抹掉更具体那一端的身份)。
 */
function fmtOrphanEdge(r: OrphanEdgeReport): string {
  const head = `${r.edgeId} [${r.scope}] ${r.src.name} --${r.relation}--> ${r.dst.name}`;
  const factLine = r.fact ? `\n  事实:${r.fact}` : '';
  const cands =
    r.candidates.length === 0
      ? '\n  候选:(无)'
      : `\n  候选:${r.candidates
          // 必须带 id:resolve_orphan 的 target 要的是**实体 id**,不是名字。
          // 只显示名字时(`uia_service` vs id `uia-service`)照着抄会报"target 不存在"。
          .map((c) => `${c.name}[${c.id}](度${c.degree},分${c.score},${c.reason}→${c.kind}@${c.endSide})`)
          .join(' | ')}`;
  return `${head}${factLine}\n  判定:${r.verdict} — ${r.reason}${cands}\n  端点 id: src=${r.src.id} dst=${r.dst.id}`;
}

export const memoryGraphTool: Tool = {
  name: 'memory_graph',
  risk: 'confirm',
  description:
    'Maintain/explore the knowledge-graph memory layer (entities + temporal triples). Keyword search lives in memory_search. ' +
    'action=neighbors: BFS 1-3 hops around an entity (optional relation filter to follow one edge type); ' +
    'action=path: shortest path between two entities (bidirectional BFS, max 6 hops); ' +
    'action=add: add a triple (src --relation--> dst); existing edges with same src/relation/dst are temporally invalidated, not deleted; ' +
    'action=stats: graph size overview; ' +
    'action=orphans: READ-ONLY listing of disconnected edges (both ends degree 1) with a deterministic verdict (drop/merge/anchor/review) and up to 3 candidate anchor entities each — the graph fragments because past reflections invented bare names for both ends; ' +
    'action=resolve_orphan: act on ONE orphan edge the USER has approved (verdict=drop invalidates it; verdict=merge folds mergeEnd into target; verdict=anchor adds endId --part_of--> target). Never call this on your own judgement.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['neighbors', 'path', 'add', 'stats', 'orphans', 'resolve_orphan'],
        description: 'What to do',
      },
      limit: { type: 'integer', description: 'orphans: max edges to list, default 40, cap 200' },
      edgeId: { type: 'string', description: 'resolve_orphan: edge id from the orphans listing' },
      verdict: {
        type: 'string',
        enum: ['drop', 'merge', 'anchor'],
        description:
          'resolve_orphan: drop = invalidate this edge (both ends were generic bare nouns); merge = fold one end into an existing hub (SAME entity, two spellings); anchor = connect the more specific end to a hub with part_of (never merge — that would erase its identity)',
      },
      mergeEnd: {
        type: 'string',
        description: 'resolve_orphan+merge: entity id being folded away (must be an endpoint of edgeId)',
      },
      target: {
        type: 'string',
        description: 'resolve_orphan+merge/anchor: entity id of the hub to merge into / attach to',
      },
      endSide: {
        type: 'string',
        enum: ['src', 'dst'],
        description:
          'resolve_orphan+anchor: which endpoint to attach to target; omit to let the scorer pick the more specific end',
      },
      query: { type: 'string', description: 'neighbors: entity name or id; path: start entity' },
      depth: { type: 'integer', description: 'neighbors: hops, 1-3, default 1' },
      asOf: {
        type: 'string',
        description:
          'neighbors/path: answer "what did I believe at THAT moment" instead of now. ISO timestamp or YYYY-MM-DD (local midnight). Edges are time-sliced by validAt/invalidAt: an edge counts iff validAt <= asOf < invalidAt. Use it when the current answer contradicts an older decision and you need to know which belief was held then. Omit for the current view.',
      },
      src: { type: 'string', description: 'add: source entity name' },
      relation: {
        type: 'string',
        description:
          'add: relation in snake_case, e.g. depends_on / decided_by. neighbors: optional edge-type filter to follow only that relation',
      },
      dst: { type: 'string', description: 'add: target entity name; path: end entity' },
      fact: { type: 'string', description: 'add: optional one-line statement for the edge' },
      scope: {
        type: 'string',
        enum: ['project', 'global'],
        description: 'add: which graph file to write, default project',
      },
      prov: {
        type: 'string',
        enum: ['user_said', 'user_confirmed', 'tool_observed', 'reflection'],
        description:
          'add: provenance for belief grading. Global profile facts the user stated directly → user_said (internalized); reflection-only guesses → reflection (0.4, not internalized until confirmed).',
      },
    },
    required: ['action'],
  },
  async execute(args) {
    const action = String(args.action ?? '').trim();

    if (action === 'stats') {
      const s = graphStats();
      const pct = (n: number, total: number) => (total === 0 ? '—' : `${Math.round((n / total) * 100)}%`);
      const pv = s.vocab.project;
      const gv = s.vocab.global;
      const prov = Object.entries(s.provDistribution)
        .sort((a, b) => b[1] - a[1])
        .map(([k, n]) => `${k} ${n}`)
        .join(', ');
      return [
        `实体 ${s.entities} 条边(active ${s.edgesActive} / 已失效 ${s.edgesInvalid}),已分型实体 ${s.typedEntities}`,
        `project: ${s.byScope.project.entities} 实体, ${s.byScope.project.edges} 边`,
        `项目主干: ${s.projectSpine.anchored}/${s.projectSpine.entities} 个项目实体`,
        `global:  ${s.byScope.global.entities} 实体, ${s.byScope.global.edges} 边`,
        `关系词表命中: project ${pv.inVocab}/${pv.total}(${pct(pv.inVocab, pv.total)}) | global ${gv.inVocab}/${gv.total}(${pct(gv.inVocab, gv.total)})`,
        `溯源分布: ${prov || '(无)'}`,
        `跨 scope 关系使用(观察用,非错误): project 用画像关系 ${s.crossScopeRelationUse.projectUsesProfileRel} 条 | global 用项目关系 ${s.crossScopeRelationUse.globalUsesProjectRel} 条`,
        `global 图指向本仓库源码路径的边: ${s.globalRepoPathEdges}(守卫生效后应为 0)`,
        `结构: 连通块 ${s.structure.components} · 最大块 ${s.structure.largestComponent}(${pct(s.structure.largestComponent, s.entities)}) · 孤立点 ${s.structure.isolatedEntities} · 纯孤岛边 ${s.structure.orphanEdges} · 跨 scope 同 id 副本 ${s.duplicateIds}`,
        formatRecallStats(),
      ].join('\n');
    }

    if (action === 'neighbors') {
      const query = String(args.query ?? '').trim();
      if (!query) return '错误:neighbors 需要 query(实体名或 id)。';
      const depth = typeof args.depth === 'number' ? args.depth : 1;
      const rel = typeof args.relation === 'string' ? args.relation.trim() : '';
      const asOf = parseAsOf(args.asOf);
      if (!asOf.ok) return `错误:${asOf.reason}`;
      const r = neighborsOf(query, depth, rel || undefined, asOf.ms);
      if (!r.center) return `(图中没有实体 "${query}")`;
      const relNote = rel ? `,仅 ${rel} 边` : '';
      const atNote = asOf.ms != null ? `,asOf ${new Date(asOf.ms).toISOString()}` : '';
      const lines = [
        `## ${r.center.name} (${r.center.id})${r.center.summary ? ` — ${r.center.summary}` : ''}`,
        r.entities.length > 0 ? `\n## 邻居实体\n${fmtEntities(r.entities)}` : '',
        `\n## 边(${r.edges.length}${relNote}${atNote}${r.truncated ? ',已截断' : ''})\n${fmtEdges(r.edges)}`,
        // 「那一刻没有边」与「实体不存在」是两种完全不同的答案,不说清楚会被误读成后者。
        asOf.ms != null && r.edges.length === 0 ? '\n(该时刻没有成立的边——实体在,但那时还没有这条关系)' : '',
      ].filter(Boolean);
      return lines.join('\n');
    }

    if (action === 'path') {
      const from = String(args.query ?? '').trim();
      const to = String(args.dst ?? '').trim();
      if (!from || !to) return '错误:path 需要 query(起点实体)和 dst(终点实体)。';
      const asOf = parseAsOf(args.asOf);
      if (!asOf.ok) return `错误:${asOf.reason}`;
      const r = pathBetween(from, to, asOf.ms);
      const scope = asOf.ms != null ? `该时刻(${new Date(asOf.ms).toISOString()})` : '现在';
      if (!r) return `(无 ${scope} 成立的路径:${from} ⇸ ${to},或端点实体不存在)`;
      const chain = r.path.map((e) => e.name).join(' → ');
      const lines = [
        `## ${r.from.name} ⇢ ${r.to.name}(${r.edges.length} 跳${asOf.ms != null ? `,asOf ${new Date(asOf.ms).toISOString()}` : ''})`,
        `路径:${chain}`,
        `\n## 边\n${fmtEdges(r.edges)}`,
      ];
      return lines.join('\n');
    }

    if (action === 'add') {
      const src = String(args.src ?? '').trim();
      const relation = String(args.relation ?? '').trim();
      const dst = String(args.dst ?? '').trim();
      if (!src || !relation || !dst) return '错误:add 需要 src、relation、dst。';
      const prov = (['user_said', 'user_confirmed', 'tool_observed', 'reflection'] as const).find(
        (p) => args.prov === p,
      ) as EdgeProvenance | undefined;
      const r = addTriple({
        src,
        relation,
        dst,
        fact: typeof args.fact === 'string' ? args.fact : undefined,
        scope: args.scope === 'global' ? 'global' : 'project',
        prov,
      });
      if (!r.ok) return `错误:三元组未写入 (${r.reason})。`;
      if (r.duplicate) return `已存在相同三元组 (${r.edgeId}),幂等跳过。`;
      const sup = r.superseded > 0 ? `;旧边已时序失效(${r.superseded} 条)` : '';
      return `已写入三元组 ${src} --[${relation.toLowerCase().replace(/\s+/g, '_')}]--> ${dst} [${r.edgeId}]${sup}。`;
    }

    if (action === 'orphans') {
      // 纯读:这个动作不能有任何写盘副作用(用户可能只是看一眼)。
      const limit = typeof args.limit === 'number' ? args.limit : 40;
      const r = orphanEdgeReport(limit);
      if (r.total === 0) return '没有孤岛边(两端 active 度数都为 1 的边为 0):图谱没有碎片。';
      // 用报表自带的全量计数,不要在这里数 r.edges——edges 已被 limit 截断,
      // limit=3 时会显示 "anchor 0" 而全库实际有 9 条,比不显示更误导。
      const byVerdict = r.verdictCounts;
      const header =
        `## 孤岛边 ${r.total} 条` +
        (r.truncated ? `(本次列出 ${r.edges.length} 条,可调大 limit)` : '') +
        `\n建议:drop ${byVerdict.drop} · merge ${byVerdict.merge} · anchor ${byVerdict.anchor} · review ${byVerdict.review}`;
      const legend =
        '\n判定含义: drop = 两端都是通用裸名词,建议失效该边; merge = 某端是已有枢纽的同义写法,建议并成一个实体;' +
        '\n          anchor = 某端比枢纽更具体(如 mocode_router 之于 mocode),加 part_of 挂主干而**不能合并**(合并会抹掉身份); review = 需人工判断。' +
        '\n确认后用 memory_graph action=resolve_orphan 执行(一次一条)。';
      return [header, legend, '', ...r.edges.map(fmtOrphanEdge)].join('\n');
    }

    if (action === 'resolve_orphan') {
      const edgeId = String(args.edgeId ?? '').trim();
      const verdict =
        args.verdict === 'drop' || args.verdict === 'merge' || args.verdict === 'anchor' ? args.verdict : null;
      if (!edgeId) return '错误:resolve_orphan 需要 edgeId(先跑 action=orphans 取 id)。';
      if (!verdict) return '错误:resolve_orphan 需要 verdict=drop|merge|anchor。';
      const r = resolveOrphanEdge({
        edgeId,
        verdict,
        mergeEnd: typeof args.mergeEnd === 'string' ? args.mergeEnd : undefined,
        target: typeof args.target === 'string' ? args.target : undefined,
        endSide: args.endSide === 'src' || args.endSide === 'dst' ? args.endSide : undefined,
      });
      if (!r.ok) return `错误:${r.reason}`;
      return `已处理:${r.detail}`;
    }

    return `错误:未知 action "${action}",可用 neighbors/path/add/stats/orphans/resolve_orphan(关键词搜索请用 memory_search)。`;
  },
};
