/**
 * P4：存量孤岛边的收编（只读报表 + 逐条确认）。
 *
 * 为什么需要这一层：写入侧修复（规则 ⑦a/⑦b + 实体消解）只对新写入生效。存量 161 条
 * 孤岛边两端是当年自由起名的裸名词，名字消解对它们无能为力（实测重放只并掉 3 个实体）。
 * 唯一的办法是把它们摆出来、给确定性判定、由人逐条确认——自动猜锚点等于往记忆里
 * 灌错误，而记忆的错误比碎片更难发现。
 *
 * 这里断言四件事：
 * 1. 报表是**纯读**（图文件字节不变）；
 * 2. 判定口径保守（多词名绝不判 drop）；
 * 3. 候选锚点排序确定且可解释；
 * 4. 收编只在用户显式给参数时才动库，拒绝路径清晰。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addTriple,
  ensurePrimaryPerson,
  ensureProjectRoot,
  isGenericEntityName,
  loadScopeGraph,
  orphanEdgeReport,
  PROJECT_ROOT_ID,
  resolveOrphanEdge,
  upsertEntity,
} from '../../src/memory/graph.js';
import { applyReviewedOrphan, orphanReviewReport } from '../../src/memory/graph-review.js';

function isolated(fn: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'mocode-orphan-'));
    const homeDir = join(root, 'home');
    const projDir = join(root, 'proj');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    const home = process.env.HOME;
    const up = process.env.USERPROFILE;
    const cwd = process.cwd();
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.chdir(projDir);
    try {
      await fn();
    } finally {
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      if (up === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = up;
      process.chdir(cwd);
      rmSync(root, { recursive: true, force: true });
    }
  };
}

const projectGraphPath = (): string => join(process.cwd(), '.mocode', 'memory-graph.json');

/**
 * 造一条"规范化之前落盘"的历史记录。
 *
 * 为什么不能直接用 addTriple 造:`canonicalKey` 会把 `hub-` 归一到 `hub`，于是
 * 新写入根本产生不出这种写法——而 P4 要处理的恰恰就是历史库里的这类残留。
 * 所以只能绕开写入路径直接改文件，模拟真实存量形态。
 */
function legacyEntity(id: string, name: string): Record<string, unknown> {
  return {
    id,
    name,
    aliases: [],
    summary: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    scope: 'project',
  };
}

function legacyEdge(id: string, src: string, dst: string, relation: string, fact = ''): Record<string, unknown> {
  return {
    id,
    src,
    dst,
    relation,
    fact,
    validAt: '2026-01-01T00:00:00.000Z',
    invalidAt: null,
    sourceEntry: null,
    scope: 'project',
  };
}

function appendLegacyProjectGraph(records: Record<string, unknown>[]): void {
  const p = projectGraphPath();
  const g = JSON.parse(readFileSync(p, 'utf8')) as { entities: unknown[]; edges: unknown[] };
  for (const r of records) {
    if ('relation' in r) g.edges.push(r);
    else g.entities.push(r);
  }
  writeFileSync(p, JSON.stringify(g, null, 2), 'utf8');
}

/** 造一根主干：project-root --uses--> hub --uses--> leaf（hub 度数 2、project-root 度数 1）。 */
function seedSpine(): void {
  ensurePrimaryPerson('万');
  ensureProjectRoot();
  addTriple({ src: PROJECT_ROOT_ID, relation: 'uses', dst: 'hub', scope: 'project' });
  addTriple({ src: 'hub', relation: 'uses', dst: 'leaf', scope: 'project' });
  addTriple({ src: 'leaf', relation: 'reads', dst: 'hub-config', scope: 'project' });
}

test(
  '桌面图谱复核只接受当前建议，复核后已连接的边不会被失效',
  isolated(() => {
    seedSpine();
    const first = addTriple({ src: 'instructions', relation: 'related_to', dst: 'state', scope: 'project' });
    const second = addTriple({ src: 'questions', relation: 'related_to', dst: 'notes', scope: 'project' });
    assert.ok(first.ok && second.ok);
    const edges = orphanReviewReport().edges;
    const changed = edges.find((edge) => edge.edgeId === first.edgeId);
    const approved = edges.find((edge) => edge.edgeId === second.edgeId);
    assert.ok(changed?.token && approved?.token);
    addTriple({ src: 'instructions', relation: 'uses', dst: 'other-entity', scope: 'project' });
    assert.equal(applyReviewedOrphan(changed.edgeId, changed.token).ok, false);
    assert.equal(applyReviewedOrphan(approved.edgeId, approved.token).ok, true);
    assert.equal(applyReviewedOrphan(approved.edgeId, approved.token).ok, false);
    const graph = loadScopeGraph('project');
    assert.equal(graph.edges.find((edge) => edge.id === first.edgeId)?.invalidAt, null);
    assert.ok(graph.edges.find((edge) => edge.id === second.edgeId)?.invalidAt);
  }),
);

test('isGenericEntityName: 只有单个通用词才算,多词一律不算', () => {
  for (const name of ['instructions', 'State', 'questions', 'readme', 'tools', 'notes']) {
    assert.equal(isGenericEntityName(name), true, `${name} 应判为通用裸名词`);
  }
  // 多词一律不算：这些都是真实模块名，判成通用会导致 drop 掉有效事实。
  for (const name of ['mocode-tools', 'banner-lines', 'notes-md', 'skill-description', 'src/config/index.ts']) {
    assert.equal(isGenericEntityName(name), false, `${name} 不该被判为通用裸名词`);
  }
  assert.equal(isGenericEntityName('person-primary'), false);
  assert.equal(isGenericEntityName(''), false);
});

test(
  'orphanEdgeReport 是纯读:调用前后图文件字节完全相同',
  isolated(() => {
    seedSpine();
    addTriple({ src: 'alpha', relation: 'related_to', dst: 'beta', scope: 'project' });
    const before = readFileSync(projectGraphPath());
    const report = orphanEdgeReport();
    const after = readFileSync(projectGraphPath());
    assert.deepEqual(after, before, '跑报表不得写盘(用户可能只是看一眼)');
    assert.ok(report.total >= 1, '应至少识别出 alpha-beta 这条孤岛边');
  }),
);

test(
  '判定口径:两端通用裸名词 → drop;一端像枢纽碎片 → merge;其余 → review',
  isolated(() => {
    seedSpine();
    // drop 案例：两端都是通用裸名词。
    addTriple({ src: 'instructions', relation: 'related_to', dst: 'state', scope: 'project' });
    // merge 案例：一端是 `hub` 的规范键变体（hub 必须是度数 ≥3 的枢纽）。
    addTriple({ src: 'hub', relation: 'uses', dst: 'hub-extra', scope: 'project' });
    addTriple({ src: 'hub-extra', relation: 'reads', dst: 'hub_extra_config', scope: 'project' });
    addTriple({ src: 'hub_variant', relation: 'related_to', dst: 'unrelated-thing', scope: 'project' });
    // review 案例：两个不相干的具名实体，没有候选。
    addTriple({ src: 'zeta-module', relation: 'related_to', dst: 'omega-module', scope: 'project' });

    const report = orphanEdgeReport(50);
    const find = (a: string, b: string) =>
      report.edges.find((e) => (e.src.name === a && e.dst.name === b) || (e.src.name === b && e.dst.name === a));

    const dropEdge = find('instructions', 'state');
    assert.ok(dropEdge, '应列出 instructions-state');
    assert.equal(dropEdge!.verdict, 'drop');
    assert.match(dropEdge!.reason, /通用裸名词/);

    const reviewEdge = find('zeta-module', 'omega-module');
    assert.ok(reviewEdge);
    assert.notEqual(reviewEdge!.verdict, 'drop', '具名实体不得被判 drop');
    assert.equal(reviewEdge!.verdict, 'review');
    assert.equal(reviewEdge!.candidates.length, 0, '不相干实体不应硬凑候选');
  }),
);

test(
  '候选锚点:规范键相同得最高分并给出可读理由',
  isolated(() => {
    seedSpine();
    // `hub` 的度数 3（project-root / leaf / extra），够格当枢纽。
    addTriple({ src: 'hub', relation: 'uses', dst: 'extra', scope: 'project' });
    // `hub-` 现在**不可能**通过 upsert 变成独立实体——canonicalKey 会把它归一到 hub。
    // 但存量库里就存在这种写法（规范化之前落盘的），所以按真实历史形态直接写文件再造。
    appendLegacyProjectGraph([
      legacyEntity('hub-', 'hub-'),
      legacyEntity('something-else', 'something-else'),
      legacyEdge('legacy-1', 'hub-', 'something-else', 'related_to'),
    ]);

    const report = orphanEdgeReport(50);
    const edge = report.edges.find((e) => e.edgeId === 'legacy-1');
    assert.ok(edge, '应列出历史数据的 hub- / something-else');
    assert.ok(edge!.candidates.length > 0, '应有候选锚点');
    const top = edge!.candidates[0]!;
    assert.equal(top.name, 'hub');
    assert.equal(top.reason, 'same-name');
    assert.equal(top.score, 10);
    assert.equal(edge!.verdict, 'merge', '同规范键的高分候选应给出 merge 建议');
  }),
);

test(
  '候选锚点排序确定:同分按度数、再按 id,两次调用结果一致',
  isolated(() => {
    seedSpine();
    addTriple({ src: 'a-one', relation: 'related_to', dst: 'b-two', scope: 'project' });
    const first = JSON.stringify(orphanEdgeReport(50));
    const second = JSON.stringify(orphanEdgeReport(50));
    assert.equal(first, second, '报表必须确定性（同一张图给出同样建议）');
  }),
);

test(
  '更具体的端点 → anchor(不 merge):mocode_router 挂到 mocode 下,身份不被抹掉',
  isolated(() => {
    seedSpine();
    // hub 度数 3 才够格当锚点（project-root / leaf / hub-config / extra）。
    addTriple({ src: 'hub', relation: 'uses', dst: 'extra', scope: 'project' });
    // 真实库形态：某子系统比项目根更具体，token 是 hub 的超集。
    addTriple({ src: 'hub_router', relation: 'depends_on', dst: 'some-env-var', scope: 'project' });

    const report = orphanEdgeReport(50);
    const edge = report.edges.find(
      (e) =>
        (e.src.name === 'hub_router' && e.dst.name === 'some-env-var') ||
        (e.dst.name === 'hub_router' && e.src.name === 'some-env-var'),
    )!;
    assert.ok(edge, '应列出 hub_router 的孤岛边');
    assert.equal(edge.verdict, 'anchor', '更具体的一端应给 anchor(合开会抹掉 router 这个身份)');
    const top = edge.candidates[0]!;
    assert.equal(top.name, 'hub');
    assert.equal(top.kind, 'anchor');
    assert.match(top.reason, /name-contains/);
    assert.equal(top.endSide, 'src', '应指出是 src 那端(更具体的 hub_router)匹配上');

    // 按建议收编：只加 part_of，不动实体本身。
    const hub = loadScopeGraph('project').entities.find((e) => e.name === 'hub')!;
    const r = resolveOrphanEdge({ edgeId: edge.edgeId, verdict: 'anchor', target: hub.id });
    assert.equal(r.ok, true, `anchor 应成功: ${r.ok ? '' : r.reason}`);

    const g = loadScopeGraph('project');
    const router = g.entities.find((e) => e.name === 'hub_router')!;
    assert.equal(router.mergedInto, undefined, 'anchor 不得合并实体（身份必须保留）');
    assert.ok(
      g.edges.some((e) => !e.invalidAt && e.src === router.id && e.relation === 'part_of' && e.dst === hub.id),
      '应新增 hub_router --part_of--> hub',
    );
    // 收编后 hub_router 度数变 2，不再是孤岛端点。
    const again = orphanEdgeReport(50);
    assert.ok(!again.edges.some((e) => e.edgeId === edge.edgeId), 'anchor 后不再是孤岛边');
  }),
);

test(
  '路径实体不参与锚点评分（曾把 src/notify/index.ts 误建议并入 src/config/index.ts）',
  isolated(() => {
    seedSpine();
    addTriple({ src: 'notify-subsystem', relation: 'implemented_in', dst: 'src/notify/index.ts', scope: 'project' });
    addTriple({ src: 'config-subsystem', relation: 'implemented_in', dst: 'src/config/index.ts', scope: 'project' });

    const report = orphanEdgeReport(50);
    const edge = report.edges.find((e) => e.dst.name === 'src/notify/index.ts')!;
    assert.ok(edge);
    // 路径实体自身不产生候选；只剩与 notify-subsystem 名称相关的可能。
    assert.ok(
      !edge.candidates.some((c) => c.name === 'src/config/index.ts'),
      '两条无关路径不得互相成为候选锚点（共享 src/index/ts 是巧合）',
    );
    assert.notEqual(edge.verdict, 'merge');
  }),
);

test(
  'resolveOrphanEdge drop:边时序失效但不删除,端点实体保留',
  isolated(() => {
    seedSpine();
    addTriple({ src: 'instructions', relation: 'related_to', dst: 'state', scope: 'project' });
    const report = orphanEdgeReport(50);
    const target = report.edges.find(
      (e) =>
        (e.src.name === 'instructions' && e.dst.name === 'state') ||
        (e.src.name === 'state' && e.dst.name === 'instructions'),
    )!;
    const r = resolveOrphanEdge({ edgeId: target.edgeId, verdict: 'drop' });
    assert.equal(r.ok, true);

    const g = loadScopeGraph('project');
    const edge = g.edges.find((e) => e.id === target.edgeId)!;
    assert.ok(edge, '边必须还在（时序失效，不删）');
    assert.ok(edge.invalidAt, 'invalidAt 必须被设置');
    assert.equal(edge.invalidReason, 'orphan-drop');
    assert.ok(
      g.entities.some((e) => e.id === target.src.id) && g.entities.some((e) => e.id === target.dst.id),
      '端点实体保留（是否清理交给容量保护）',
    );
  }),
);

test(
  'resolveOrphanEdge merge:把碎片端并入枢纽,孤岛边随之挂到主干',
  isolated(() => {
    seedSpine();
    addTriple({ src: 'hub', relation: 'uses', dst: 'extra', scope: 'project' });
    const frag = upsertEntity('hub-fragment', { scope: 'project' });
    addTriple({ src: 'hub-fragment', relation: 'related_to', dst: 'isolated-leaf', scope: 'project' });

    const report = orphanEdgeReport(50);
    const edge = report.edges.find(
      (e) =>
        (e.src.id === frag.id && e.dst.name === 'isolated-leaf') ||
        (e.dst.id === frag.id && e.src.name === 'isolated-leaf'),
    )!;
    assert.ok(edge, '应列出 hub-fragment 的孤岛边');

    const hub = loadScopeGraph('project').entities.find((e) => e.name === 'hub')!;
    const r = resolveOrphanEdge({
      edgeId: edge.edgeId,
      verdict: 'merge',
      mergeEnd: frag.id,
      target: hub.id,
    });
    assert.equal(r.ok, true, `merge 应成功: ${r.ok ? '' : r.reason}`);

    const g = loadScopeGraph('project');
    const moved = g.edges.find((e) => e.id === edge.edgeId)!;
    assert.ok(!moved.invalidAt, '边应仍然 active');
    assert.equal(moved.src, hub.id, '端点应改写到枢纽上');
    assert.equal(moved.dst, edge.dst.id === frag.id ? hub.id : edge.dst.id);
    assert.ok(g.entities.find((e) => e.id === frag.id)?.mergedInto === hub.id, '碎片实体应标记 mergedInto');

    // 收编之后，这条边不该再出现在孤岛报表里。
    const again = orphanEdgeReport(50);
    assert.ok(!again.edges.some((e) => e.edgeId === edge.edgeId), '收编后不再是孤岛边');
  }),
);

test(
  'resolveOrphanEdge 拒绝路径:缺参数 / 端点不属于该边 / 实体不存在',
  isolated(() => {
    seedSpine();
    addTriple({ src: 'p-one', relation: 'related_to', dst: 'q-two', scope: 'project' });
    const edge = orphanEdgeReport(50).edges.find(
      (e) => (e.src.name === 'p-one' && e.dst.name === 'q-two') || (e.src.name === 'q-two' && e.dst.name === 'p-one'),
    )!;

    assert.equal(resolveOrphanEdge({ edgeId: '', verdict: 'drop' }).ok, false, '空 edgeId 应被拒');
    assert.equal(
      resolveOrphanEdge({ edgeId: edge.edgeId, verdict: 'merge' }).ok,
      false,
      'merge 缺 mergeEnd/target 应被拒',
    );
    const outsider = upsertEntity('not-an-endpoint', { scope: 'project' });
    const hub = loadScopeGraph('project').entities.find((e) => e.name === 'hub')!;
    const wrongEnd = resolveOrphanEdge({
      edgeId: edge.edgeId,
      verdict: 'merge',
      mergeEnd: outsider.id,
      target: hub.id,
    });
    assert.equal(wrongEnd.ok, false);
    assert.match(wrongEnd.ok ? '' : wrongEnd.reason, /不是边/);

    const missing = resolveOrphanEdge({ edgeId: 'edge-does-not-exist', verdict: 'drop' });
    assert.equal(missing.ok, false);
    assert.match(missing.ok ? '' : missing.reason, /not-found/);
  }),
);

test(
  'verdictCounts 是全量计数:limit 截断列表但不影响"有多少条待收编"',
  isolated(() => {
    seedSpine();
    addTriple({ src: 'hub', relation: 'uses', dst: 'extra', scope: 'project' });
    // 两条 anchor 型孤岛边（更具体的端点挂在 hub 下）。
    addTriple({ src: 'hub_router', relation: 'depends_on', dst: 'env-a', scope: 'project' });
    addTriple({ src: 'hub_cli', relation: 'depends_on', dst: 'env-b', scope: 'project' });

    const full = orphanEdgeReport(50);
    const cut = orphanEdgeReport(1);
    assert.equal(cut.edges.length, 1, 'limit=1 只列一条');
    assert.equal(cut.truncated, true);
    // 关键：计数必须与全量一致，否则表头会显示 "anchor 0" 而实际有可收编的边。
    assert.deepEqual(cut.verdictCounts, full.verdictCounts, 'limit 不得影响判定计数');
    assert.equal(cut.verdictCounts.anchor, 2);
  }),
);

test(
  '没有孤岛边时报表为空(而非报错)',
  isolated(() => {
    ensurePrimaryPerson('万');
    ensureProjectRoot();
    addTriple({ src: PROJECT_ROOT_ID, relation: 'uses', dst: 'a', scope: 'project' });
    addTriple({ src: 'a', relation: 'uses', dst: 'b', scope: 'project' });
    // 三点的链：两端度数都是 1，但中间那条边连的是度数 2 的 a —— 所以孤岛边为 0。
    const r = orphanEdgeReport();
    assert.equal(r.total, 0);
    assert.deepEqual(r.edges, []);
  }),
);
