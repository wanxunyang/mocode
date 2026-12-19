// memory 知识图谱层(Tier-2):Graphiti 式时序三元组,纯 JSON 文件存储。
// 叶子模块:仅依赖 node 标准库 + tools/constants(常量叶子)+ store.ts 的类型,
// 与 store.ts 同风格:同步读写、整文件 tmp+rename 原子落盘、静默容错。
//
// 两文件(镜像 store.ts 的双 scope):
//   全局  ~/.mocode/memory-graph.json
//   项目  <cwd>/.mocode/memory-graph.json
// 文件形如 {"entities":[...],"edges":[...]}。scope 以所在文件为准(loadAllGraph 归一化)。
//
// 时序语义(抄 Graphiti/Zep 的核心思想,文件实现):边带 validAt/invalidAt。
// 新三元组与既有 active 边同(src,dst,relation)且 fact 不同 → 旧边 invalidAt=now(不删,可追溯);
// fact 相同 → 幂等跳过。查询默认只看 active(invalidAt==null)。

import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { MAX_GRAPH_EDGES, MAX_GRAPH_ENTITIES } from '../tools/constants.js';
import type { MemoryEntry, MemoryScope } from './store.js';
import { DECAY_DAYS, GC_DAYS } from '../tools/constants.js';
import { isSingleValueProfile, isKnownRelation, normalizeRelation } from './relation-vocab.js';
// R8.3/R8.5:写入总闸与条目库共用同一份状态(独立叶子模块,避免 graph → store 的运行时环)。
import { memoryWriteBlockReason } from './write-gate.js';
import { canSearchSemantically, hybridMemoryIds } from './semantic-search.js';

/** 边的溯源类型:谁让这条事实成立(可信度的来源先验)。 */
export type EdgeProvenance = 'user_said' | 'user_confirmed' | 'tool_observed' | 'reflection';

export interface GraphEntity {
  id: string;
  name: string;
  aliases: string[];
  summary: string;
  /**
   * 轻量实体类型(轻量本体,见 design-notes/memory/memory.md §3 D1):缺省 'unknown'。当前仅用于 person 合并守卫等
   * 安全用途,不做 domain/range 强校验;将来完整 ontology 再扩展(Person/Tool/Port…)。
   */
  type?: string;
  createdAt: string; // ISO
  updatedAt: string; // ISO
  scope: MemoryScope;
  /**
   * 墓碑标记:该实体已被 mergeEntities 并入 `mergedInto` 指向的实体。
   * 保留实体本身以维持可追溯与别名词命中,但查找时必须跟随到活实体
   * (见 resolveTombstone),否则写入会挂回墓碑、碎片反复重现。
   */
  mergedInto?: string;
}

export interface GraphEdge {
  id: string;
  src: string; // entity id
  dst: string; // entity id
  relation: string; // 小写归一化
  fact: string; // 可选一句话陈述
  validAt: string; // ISO
  invalidAt: string | null; // 被新边取代时置时间戳(时序失效,不删除)
  sourceEntry: string | null; // 源 memory 条目 id(可溯源)
  sourceSession?: string;
  reusable?: { trigger: string; action: string };
  scope: MemoryScope;
  /**
   * 溯源(M2 信念分级):用户亲述/用户确认 > 工具观测 > 反思推断。
   * 缺省=历史遗留边或工具直写;画像遗留边由 migrateLegacyProfileProvenance 一次性补 user_said。
   */
  prov?: EdgeProvenance;
  /** 初始置信 0..1(来源先验,如 reflection=0.4、user_said=0.9、user_confirmed=1)。 */
  confidence?: number;
  /** 环境证据计数;β 后验 (confirmed+1)/(confirmed+contradicted+2) 决定内化升级。 */
  evidence?: { confirmed: number; contradicted: number };
  /** 失效原因(单值换值 / 用户纠正 / 手动撤销),仅审计用。 */
  invalidReason?: string;
  lastUsedAt?: string;
  // 自动冷藏与事实撤销分开；只有前者允许自动恢复。
  cold?: 'source' | 'idle';
}

export interface GraphFile {
  entities: GraphEntity[];
  edges: GraphEdge[];
}

// ── R8.1/R9.2 导入 ────────────────────────────────────────────────────────
export interface GraphImportResult {
  addedEntities: number;
  addedEdges: number;
  /** 同 id 已存在而跳过的条数(实体+边)。 */
  skipped: number;
}

/**
 * 合并导入实体与边(R8.1 导出的还原端)。
 *
 * 与条目库的 `importEntries` 刻意不同:图里同 id 意味着**同一条事实**,而实体/边
 * 的时间语义(validAt/invalidAt)本身就承载了"何时成立/何时被取代"。按 id 直接跳过
 * 是最安全的选择——覆盖一条边会抹掉它的 invalidAt,等于把一段历史"复活"。
 * 新边仍可能因 (src,relation,dst) 与既有 active 边重复而出现两条,但那是既有
 * `addTriple` 的去重职责,不该在这里重实现一遍(重复导入两次的结果应是幂等的:
 * 第二次全部 skip)。
 */
export function importGraphPart(
  entities: readonly GraphEntity[],
  edges: readonly GraphEdge[],
): GraphImportResult | { blocked: 'paused' | 'disabled' } {
  const blocked = memoryWriteBlockReason();
  if (blocked) return { blocked };
  const result: GraphImportResult = { addedEntities: 0, addedEdges: 0, skipped: 0 };
  for (const scope of ['global', 'project'] as const) {
    const inScopeEnts = entities.filter((e) => (e.scope === 'global' ? 'global' : 'project') === scope);
    const inScopeEdges = edges.filter((e) => (e.scope === 'global' ? 'global' : 'project') === scope);
    if (inScopeEnts.length === 0 && inScopeEdges.length === 0) continue;
    const g = loadScopeGraph(scope);
    const entIds = new Set(g.entities.map((e) => e.id));
    const edgeIds = new Set(g.edges.map((e) => e.id));
    let dirty = false;
    for (const e of inScopeEnts) {
      if (entIds.has(e.id)) {
        result.skipped++;
        continue;
      }
      // scope 以文件为准,防止包里 scope 字段缺失/错标把实体挂到另一个库。
      g.entities.push({ ...e, scope });
      entIds.add(e.id);
      result.addedEntities++;
      dirty = true;
    }
    for (const e of inScopeEdges) {
      if (edgeIds.has(e.id)) {
        result.skipped++;
        continue;
      }
      g.edges.push({ ...e, scope, invalidAt: e.invalidAt ?? null });
      edgeIds.add(e.id);
      result.addedEdges++;
      dirty = true;
    }
    if (dirty) writeGraphForScope(scope, g);
  }
  return result;
}

// ── 路径 / 原子写(同 store.ts 风格)──────────────────────────────────────
function globalGraphPath(): string {
  return path.join(os.homedir(), '.mocode', 'memory-graph.json');
}
function projectGraphPath(): string {
  return path.join(process.cwd(), '.mocode', 'memory-graph.json');
}
function graphPathForScope(scope: MemoryScope): string {
  return scope === 'global' ? globalGraphPath() : projectGraphPath();
}
function ensureDir(p: string): void {
  const dir = path.dirname(p);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}
function writeGraphAtomic(p: string, g: GraphFile): void {
  const tmp = `${p}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(g, null, 2), 'utf8');
    renameSync(tmp, p);
  } finally {
    rmSync(tmp, { force: true });
  }
}
function readGraphFile(p: string): GraphFile {
  if (!existsSync(p)) return { entities: [], edges: [] };
  try {
    const raw = readFileSync(p, 'utf8');
    if (!raw.trim()) return { entities: [], edges: [] };
    const obj = JSON.parse(raw) as Partial<GraphFile> | null;
    return {
      entities: Array.isArray(obj?.entities)
        ? obj.entities
            .filter((entity) => typeof entity?.id === 'string' && typeof entity.name === 'string')
            .map((entity) => ({
              ...entity,
              aliases: Array.isArray(entity.aliases) ? entity.aliases.filter((alias) => typeof alias === 'string') : [],
              summary: typeof entity.summary === 'string' ? entity.summary : '',
            }))
        : [],
      edges: Array.isArray(obj?.edges)
        ? obj.edges.filter(
            (edge) =>
              typeof edge?.id === 'string' &&
              typeof edge.src === 'string' &&
              typeof edge.dst === 'string' &&
              typeof edge.relation === 'string',
          )
        : [],
    };
  } catch {
    return { entities: [], edges: [] }; // 损坏文件不连累全局
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

let entCounter = 0;
/** 实体名 → ASCII slug;纯 CJK 等空结果用 ent 前缀兜底(同 store.ts slugify 思路)。 */
function entitySlug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s) return s;
  entCounter++;
  return 'ent-' + Date.now().toString(36) + entCounter.toString(36);
}

let edgeCounter = 0;
function nextEdgeId(): string {
  edgeCounter++;
  return `edge-${Date.now().toString(36)}-${process.pid.toString(36)}-${edgeCounter.toString(36)}`;
}

/** 读两文件并按文件归一化 scope。 */
export function loadAllGraph(): GraphFile {
  const out: GraphFile = { entities: [], edges: [] };
  for (const scope of ['global', 'project'] as const) {
    const g = readGraphFile(graphPathForScope(scope));
    for (const e of g.entities) {
      e.scope = scope;
      out.entities.push(e);
    }
    for (const e of g.edges) {
      e.scope = scope;
      out.edges.push(e);
    }
  }
  return out;
}

function writeGraphForScope(scope: MemoryScope, g: GraphFile): void {
  // 纵深防御:即便某条迁移路径忘了在入口判闸,也不能落盘。改动只发生在内存副本上,
  // 下一次 loadScopeGraph 会重新读盘,因此 no-op 等价于「什么都没发生」。
  if (memoryWriteBlockReason()) return;
  const p = graphPathForScope(scope);
  ensureDir(p);
  writeGraphAtomic(p, { entities: g.entities, edges: g.edges });
}

/** 单 scope 的完整图(读文件,scope 归一化)。 */
export function loadScopeGraph(scope: MemoryScope, workspaceRoot?: string): GraphFile {
  const g = readGraphFile(
    scope === 'project' && workspaceRoot
      ? path.join(workspaceRoot, '.mocode', 'memory-graph.json')
      : graphPathForScope(scope),
  );
  for (const e of g.entities) e.scope = scope;
  for (const e of g.edges) e.scope = scope;
  return g;
}

// ── 实体 ─────────────────────────────────────────────────────────────────
const norm = (s: string): string => s.trim().toLowerCase();

/**
 * 规范键：丢掉一切分隔符与大小写差异后的形态。
 *
 * 为什么需要（真数据里的重复）：同一个概念常被模型写成不同拼法 —— 实测
 * `run-agent-core` vs `runagentcore`、`banner-lines` vs `bannerlines`、
 * `run_agent_core` vs `runAgentCore`。精确名匹配把它们判成两个实体，
 * 于是同一条事实分裂成两个孤点。规范键只做"分隔符无用"这一句断言：
 * 比它更激进的归一（去复数、缩写展开）会误并不同实体，不做。
 */
export function canonicalKey(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[\s_\-.]+/g, '');
}

/** token 集合（按分隔符与大小写驼峰切开），用于模糊相似度。 */
function nameTokens(s: string): Set<string> {
  const spaced = s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ');
  return new Set(spaced.split(/\s+/).filter(Boolean));
}

/** 字符级香农熵：短名/低信息名的模糊匹配不可信（同 Graphiti 的 entropy gate）。 */
function nameEntropy(s: string): number {
  const chars = [...s.replace(/\s+/g, '')];
  if (chars.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const c of chars) counts.set(c, (counts.get(c) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / chars.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * 模糊匹配门槛：token 集合的 Jaccard 相似度。
 *
 * 只对"信息量够"的名字生效（长度 ≥ 6 或 ≥ 2 个 token，且熵 ≥ 1.5）——否则
 * `state`/`notes` 这类短通用名会互相误并。相似度不到 0.9 一律不复用：宁可
 * 留两个点让人看见，也不能把两个不同实体合成一个（污染比碎片难修）。
 */
const FUZZY_JACCARD_THRESHOLD = 0.9;

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function fuzzyEligible(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  if (normalized.length < 6 && nameTokens(normalized).size < 2) return false;
  return nameEntropy(normalized) >= 1.5;
}

/**
 * 跟随 `mergedInto` 重定向到活实体。
 *
 * 为什么必须做:mergeEntities 保留 source 并标 `mergedInto`(可追溯),但 source 的
 * name/别名仍留在它自己的字段里。若查找直接返回 source,后续写入会挂到墓碑实体上,
 * 于是被并掉的碎片反复重现(实测:`万` 精确命中墓碑 ent-* 而非 person-primary)。
 * 环与目标缺失都原地返回,不丢数据。
 */
function resolveTombstone(g: GraphFile, e: GraphEntity): GraphEntity {
  let cur = e;
  const seen = new Set<string>([cur.id]);
  for (;;) {
    const target = (cur as GraphEntity & { mergedInto?: string }).mergedInto;
    if (!target) return cur;
    if (seen.has(target)) return cur; // 环保护
    const next = g.entities.find((x) => x.id === target);
    if (!next) return cur; // 目标缺失(手工编辑/半迁移):保持原样
    seen.add(target);
    cur = next;
  }
}

/**
 * 实体查找的三级阶梯：精确 → 规范键 → 模糊。
 *
 * 第 1 级（精确）保持原行为：id / name / alias 全等，覆盖绝大多数写入。
 * 第 2 级（规范键）只修"拼法漂移"：`run_agent_core` ≡ `runAgentCore`、
 *   `banner-lines` ≡ `bannerlines`。**只在唯一命中时复用**——两个不同实体撞到
 *   同一个规范键（如 `万` 与 `person-primary` 的旧碎片）时返回 undefined，
 *   留给 LLM 裁决，而不是随便挑一个合并。
 * 第 3 级（模糊）用 token Jaccard ≥ 0.9，且要求名字有足够信息量（长度/熵门槛）。
 *   同样只在唯一最佳命中时复用，否则不复用。
 *
 * 为什么不能更激进：误并把两个真实不同的实体合成一个，是比碎片更难修的错误——
 * 碎片看得见，错误合并看不见。所以每一级都要求"唯一"。
 */
function findEntityIn(g: GraphFile, name: string, opts: { fuzzy?: boolean } = {}): GraphEntity | undefined {
  const q = norm(name);
  if (!q) return undefined;

  const exact =
    g.entities.find((e) => e.id === q) ??
    g.entities.find((e) => norm(e.name) === q || e.aliases.some((a) => norm(a) === q));
  if (exact) return resolveTombstone(g, exact);

  if (isRepoSourcePath(name) || name.includes('/') || name.includes('\\')) {
    const fileKey = (value: string): string => value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const expected = fileKey(name);
    const hit = g.entities.find((e) =>
      [e.name, ...e.aliases].some((value) =>
        process.platform === 'win32' ? norm(fileKey(value)) === norm(expected) : fileKey(value) === expected,
      ),
    );
    return hit && resolveTombstone(g, hit);
  }
  const key = canonicalKey(name);
  if (!key) return undefined;
  const canonicalHits = g.entities.filter(
    (e) => canonicalKey(e.id) === key || canonicalKey(e.name) === key || e.aliases.some((a) => canonicalKey(a) === key),
  );
  if (canonicalHits.length === 1) return resolveTombstone(g, canonicalHits[0]!);
  if (canonicalHits.length > 1) return undefined; // 歧义：交给上层/LLM，不猜

  // 跨 scope 复用(upsertEntity)只要精确/规范键两级：模糊相似跨文件误并的代价更大。
  if (opts.fuzzy === false) return undefined;
  if (!fuzzyEligible(name)) return undefined;
  const tokens = nameTokens(q);
  let best: GraphEntity | undefined;
  let bestScore = 0;
  let tie = false;
  for (const e of g.entities) {
    const score = jaccard(tokens, nameTokens(e.name));
    if (score > bestScore) {
      best = e;
      bestScore = score;
      tie = false;
    } else if (score === bestScore && score > 0) {
      tie = true;
    }
  }
  if (!best || tie || bestScore < FUZZY_JACCARD_THRESHOLD) return undefined;
  return resolveTombstone(g, best);
}

/** 全局找实体(两 scope,project 优先——项目事实比全局更具体)。 */
export function findEntity(name: string): GraphEntity | undefined {
  const proj = findEntityIn(loadScopeGraph('project'), name);
  if (proj) return proj;
  return findEntityIn(loadScopeGraph('global'), name);
}

export interface UpsertEntityResult {
  id: string;
  created: boolean;
  rejected?: string;
  /** 命中另一个 scope 里已有的同一实体,直接复用它的 id(未在本地建副本)。 */
  reusedScope?: MemoryScope;
}

interface UpsertEntityOptions {
  summary?: string;
  alias?: string;
  scope?: MemoryScope;
  type?: string;
  /** 在本 scope 保有明确归属的实体，例如项目文件。 */
  allowCrossScopeDuplicate?: boolean;
}

/**
 * upsert 实体:按 name/alias/id 匹配,命中则合并 alias/summary;未命中建新。
 * scope 容量保护:超限先清孤儿实体(无任何 active 边相连);仍超 → 拒绝新实体。
 */
export function upsertEntity(name: string, opts: UpsertEntityOptions = {}): UpsertEntityResult {
  const blocked = memoryWriteBlockReason();
  if (blocked) return { id: '', created: false, rejected: `write-${blocked}` };
  const scope: MemoryScope = opts.scope === 'global' ? 'global' : 'project';
  const graph = loadScopeGraph(scope);
  const { dirty, ...result } = upsertEntityIn(graph, scope, name, opts);
  if (dirty) writeGraphForScope(scope, graph);
  return result;
}

function upsertEntityIn(
  g: GraphFile,
  scope: MemoryScope,
  name: string,
  opts: UpsertEntityOptions,
  reserved?: string,
): UpsertEntityResult & { dirty?: boolean } {
  const trimmed = name.trim();
  if (!trimmed) return { id: '', created: false, rejected: 'empty-name' };
  const nextType = opts.type?.trim() || undefined;
  const hit = findEntityIn(g, trimmed);
  if (hit) {
    let dirty = false;
    if (opts.alias && !hit.aliases.some((a) => norm(a) === norm(opts.alias!))) {
      hit.aliases.push(opts.alias.trim());
      dirty = true;
    }
    if (opts.summary && opts.summary.trim() && opts.summary.trim() !== hit.summary) {
      hit.summary = opts.summary.trim();
      dirty = true;
    }
    if (nextType && (hit.type ?? '') !== nextType) {
      hit.type = nextType;
      dirty = true;
    }
    if (dirty) {
      hit.updatedAt = nowIso();
    }
    return { id: hit.id, created: false, dirty };
  }
  // 新建:容量保护
  if (g.entities.length >= MAX_GRAPH_ENTITIES) {
    const linked = new Set<string>();
    for (const e of g.edges) {
      if (!e.invalidAt) {
        linked.add(e.src);
        linked.add(e.dst);
      }
    }
    const retained = new Set(g.edges.filter((e) => e.cold).flatMap((e) => [e.src, e.dst]));
    const hot = (e: GraphEntity) =>
      linked.has(e.id) || e.id === reserved || e.id === PROJECT_ROOT_ID || e.id === PRIMARY_PERSON_ID;
    g.entities = g.entities.filter((e) => hot(e) || retained.has(e.id));
    if (g.entities.filter(hot).length >= MAX_GRAPH_ENTITIES) {
      return { id: '', created: false, rejected: 'entity-cap' };
    }
  }
  const now = nowIso();
  const ent: GraphEntity = {
    id: entitySlug(trimmed),
    name: trimmed,
    aliases: opts.alias && norm(opts.alias) !== norm(trimmed) ? [opts.alias.trim()] : [],
    summary: opts.summary?.trim() ?? '',
    type: nextType,
    createdAt: now,
    updatedAt: now,
    scope,
  };
  // 跨 scope 复用:实体 id 由名字 slug 得来、与 scope 无关,所以同一个概念在两张图里
  // 会得到**同一个 id 却各存一份记录**(实测 6 个:`hangzhou`/`mocode`/`person-primary`…)。
  // 两份同 id 记录合并后会让渲染层按 id 建 Map 时互相覆盖(见 memory-graph.ts 的
  // normalizeGraphInput),而且同一个实体在两张图里各自长别名。
  // 这里只做一件事:另一 scope 已有同一概念时,不再建本地副本,直接复用那个 id。
  // 边本身就能跨 scope 指向它(host 快照按合并后的节点集过滤),语义没有变化。
  if (!opts.allowCrossScopeDuplicate && !isRepoSourcePath(trimmed)) {
    const otherScope: MemoryScope = scope === 'project' ? 'global' : 'project';
    const twin = findEntityIn(loadScopeGraph(otherScope), trimmed, { fuzzy: false });
    if (twin) return { id: twin.id, created: false, reusedScope: otherScope };
  }
  // slug 碰撞兜底(两个不同名字 slug 相同)
  while (g.entities.some((e) => e.id === ent.id)) ent.id += 'x';
  g.entities.push(ent);
  return { id: ent.id, created: true, dirty: true };
}

// ── 边(时序三元组)──────────────────────────────────────────────────────
export interface TripleInput {
  src: string;
  relation: string;
  dst: string;
  fact?: string;
  sourceEntry?: string | null;
  sourceSession?: string;
  reusable?: GraphEdge['reusable'];
  scope?: MemoryScope;
  /** 溯源(M2);画像边必带,缺省视为工具直写(无置信分级)。 */
  prov?: EdgeProvenance;
  /** 初始置信(来源先验,如反思画像 0.4、用户亲述 0.9)。 */
  confidence?: number;
}

export type AddTripleResult =
  | {
      ok: true;
      edgeId: string;
      superseded: number;
      duplicate?: boolean;
      /** 请求的是 global,但被确定性守卫改判到 project(见 isRepoSourcePath)。 */
      scopeEscalated?: boolean;
      /**
       * 两端是否都是本次新建的实体。
       *
       * 这是**碎片化指标**而不是错误:两端都新建的边不会接进任何既有主干,孤立在图上。
       * 实测旧数据里 72% 的边属于这一类,正是图谱碎成一堆点的直接原因。保留这类边
       * (它记的事实可能是真的),但把比例暴露出来,免得只靠肉眼从图上发现。
       */
      orphan?: boolean;
    }
  | { ok: false; reason: string };

/**
 * 目标是否为本仓库的源码相对路径(`src/...` / `tests/...`)。
 *
 * 作用域守卫的判定依据是**目标形态**,不是 src 身份——单机单用户下 global 承载
 * 跨项目通用知识(相机、数据集、外部服务),那些本来就该在 global;只有描述
 * 「本仓库哪个文件实现了什么」的边才属于 project 格。实测曾因此有 5 条源码结构边
 * 落进 global 图(2026-10-30 已迁回)。
 */
export function isRepoSourcePath(raw: string): boolean {
  const p = String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .toLowerCase();
  return /^(src|tests)\//.test(p);
}

/** 仅确认文件归属。事实中的调用关系仍由原始证据决定。 */
export function verifiedProjectFile(name: string, root = process.cwd()): string | undefined {
  const text = name.trim().replace(/\\/g, '/');
  const namedFile = /\.[a-z0-9]+$/i.test(text) || /^(README|LICENSE|Dockerfile|Makefile)$/i.test(text);
  if ((!text.includes('/') && !namedFile) || path.isAbsolute(text) || /^[a-z]+:/i.test(text)) return undefined;
  const relative = path.relative(root, path.resolve(root, text));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`)) return undefined;
  try {
    const target = realpathSync(path.resolve(root, relative));
    const actual = path.relative(realpathSync(root), target);
    if (actual === '..' || actual.startsWith(`..${path.sep}`) || path.isAbsolute(actual)) return undefined;
    if (statSync(target).isFile()) return actual.split(path.sep).join('/');
  } catch {
    return undefined;
  }
}

/**
 * 写一条三元组。src/dst 自动 upsert 为实体。
 * 冲突策略:
 *  - 画像单值关系(global,如 located_in/works_at):同 src+relation 的**所有** active 旧边
 *    一律 invalidAt=now——即便 dst 不同(换城市/换工作),不允许新旧值并存;
 *  - 其余关系:同(src,dst,relation)已有 active 边,fact 相同 → 幂等跳过(duplicate),
 *    fact 不同 → 旧边时序失效,新边入库。
 * 容量保护:边超限先清已失效边;仍超 → 拒绝。
 */
export function addTriple(input: TripleInput): AddTripleResult {
  const blocked = memoryWriteBlockReason();
  if (blocked) return { ok: false, reason: `write-${blocked}` };
  const src = input.src?.trim();
  const dst = input.dst?.trim();
  // 关系名在此处(唯一写入漏斗)归一到规范形,而不是依赖各调用方:
  // 曾经只有 reflect.ts 的三处抽取点调 normalizeRelation,memory_save.links 与
  // memory_graph add 走内联小写,导致 `cals`/`suports_override`/`prefer` 这类
  // 别名绕开归一直接落库(2026-10-30 实测)。
  const relation = normalizeRelation(input.relation ?? '');
  if (!src || !dst || !relation) return { ok: false, reason: 'missing src/relation/dst' };
  if (src.length > 80 || dst.length > 80 || relation.length > 60) {
    return { ok: false, reason: 'src/dst/relation too long' };
  }
  const requested: MemoryScope = input.scope === 'global' ? 'global' : 'project';
  // 作用域守卫(R0.6.2):目标是本仓库源码路径的边只可能是 project 知识。
  // 凭 dst 形态确定性改判,不信调用方——反思可能把源码结构事实误归画像轨。
  const scopeEscalated =
    requested === 'global' &&
    [src, dst].some((name) => isRepoSourcePath(name) || verifiedProjectFile(name) !== undefined);
  const scope: MemoryScope = scopeEscalated ? 'project' : requested;
  const g = loadScopeGraph(scope);
  const srcFile = scope === 'project' ? verifiedProjectFile(src) : undefined;
  const dstFile = scope === 'project' ? verifiedProjectFile(dst) : undefined;
  const s = upsertEntityIn(g, scope, srcFile ?? src, srcFile ? { type: 'File', allowCrossScopeDuplicate: true } : {});
  if (s.rejected) return { ok: false, reason: `src entity: ${s.rejected}` };
  const d = upsertEntityIn(
    g,
    scope,
    dstFile ?? dst,
    dstFile ? { type: 'File', allowCrossScopeDuplicate: true } : {},
    s.id,
  );
  if (d.rejected) return { ok: false, reason: `dst entity: ${d.rejected}` };
  // 两端均命中冷实体时不会走新建分支，恢复也必须遵守活跃容量。
  if (g.entities.length > MAX_GRAPH_ENTITIES) {
    const live = new Set(g.edges.filter((e) => !e.invalidAt).flatMap((e) => [e.src, e.dst]));
    live.add(s.id).add(d.id).add(PRIMARY_PERSON_ID).add(PROJECT_ROOT_ID);
    if (g.entities.filter((e) => live.has(e.id)).length > MAX_GRAPH_ENTITIES)
      return { ok: false, reason: 'entity-cap' };
  }
  // 碎片化信号：两端都是本次新建 → 这条边接不进任何既有主干。
  const orphan = s.created && d.created;

  const fact = (input.fact ?? '').trim();
  const trigger = typeof input.reusable?.trigger === 'string' ? input.reusable.trigger.trim() : '';
  const action = typeof input.reusable?.action === 'string' ? input.reusable.action.trim() : '';
  const reusable =
    scope === 'project' && input.sourceSession && trigger && action && trigger.length <= 300 && action.length <= 300
      ? { trigger, action }
      : undefined;
  const files = [...(srcFile ? [{ id: s.id, file: srcFile }] : []), ...(dstFile ? [{ id: d.id, file: dstFile }] : [])];
  const singleValue = scope === 'global' && isSingleValueProfile(relation);

  // 单值关系:先圈定同 src+relation 的全部 active 旧边(换 dst 也失效)。
  const sameKey: GraphEdge[] = [];
  for (const e of g.edges) {
    if (e.invalidAt || e.src !== s.id || e.relation !== relation) continue;
    if (singleValue || e.dst === d.id) sameKey.push(e);
  }
  // 完全等价(src+relation+dst 全等且 fact 相同/空)→ 幂等跳过。
  const exact = sameKey.find((e) => e.dst === d.id && (!fact || e.fact === fact));
  if (exact) {
    if (input.prov === 'user_confirmed' || (input.prov === 'user_said' && exact.prov !== 'user_confirmed')) {
      exact.prov = input.prov;
    }
    exact.lastUsedAt = nowIso();
    const enriched = !exact.reusable && reusable;
    if (enriched) {
      exact.reusable = reusable;
      exact.sourceSession = input.sourceSession;
    }
    if (files.length) attachProjectFiles(g, files);
    writeGraphForScope(scope, g);
    return {
      ok: true,
      edgeId: exact.id,
      superseded: 0,
      duplicate: true,
      ...(scopeEscalated ? { scopeEscalated } : {}),
    };
  }
  let superseded = 0;
  const ts = nowIso();
  for (const e of sameKey) {
    e.invalidAt = ts;
    e.invalidReason = singleValue ? 'single-value-replaced' : 'fact-changed';
    superseded++;
  }

  // 冷藏关系不占活跃配额，也不能被历史清理误删。
  if (g.edges.length >= MAX_GRAPH_EDGES) {
    g.edges = g.edges.filter((e) => !e.invalidAt || e.cold);
    if (g.edges.filter((e) => !e.invalidAt).length >= MAX_GRAPH_EDGES) {
      return { ok: false, reason: 'edge-cap' };
    }
  }
  const edge: GraphEdge = {
    id: nextEdgeId(),
    src: s.id,
    dst: d.id,
    relation,
    fact,
    validAt: ts,
    invalidAt: null,
    sourceEntry: input.sourceEntry ?? null,
    scope,
  };
  if (input.prov) edge.prov = input.prov;
  if (input.sourceSession) edge.sourceSession = input.sourceSession;
  if (reusable) edge.reusable = reusable;
  if (typeof input.confidence === 'number' && Number.isFinite(input.confidence)) {
    edge.confidence = Math.min(1, Math.max(0, input.confidence));
  }
  for (const old of g.edges) {
    if (!old.cold || old.src !== edge.src || old.dst !== edge.dst || old.relation !== relation) continue;
    if (!fact || fact === old.fact) {
      old.invalidAt = null;
      delete old.invalidReason;
      delete old.cold;
      old.lastUsedAt = ts;
      old.sourceEntry = input.sourceEntry ?? old.sourceEntry;
      if (input.prov) old.prov = input.prov;
      if (reusable) old.reusable = reusable;
      writeGraphForScope(scope, g);
      return { ok: true, edgeId: old.id, superseded };
    }
    delete old.cold;
    old.invalidReason = 'superseded';
  }
  g.edges.push(edge);
  const anchors = files.length ? attachProjectFiles(g, files) : undefined;
  writeGraphForScope(scope, g);
  return {
    ok: true,
    edgeId: edge.id,
    superseded,
    ...(scopeEscalated ? { scopeEscalated } : {}),
    ...(orphan && !anchors?.ok ? { orphan } : {}),
  };
}

// ── 信念修正:撤销 / 晋升 / 遗留迁移(M2/M3)────────────────────────────────
export type EdgeMutationResult = { ok: true } | { ok: false; reason: string };

/** 按时序失效一条边(不删除,可审计);edge id 或 (src,relation,dst 候选) 定位。 */
export function invalidateEdge(edgeId: string, reason: string = 'manual'): EdgeMutationResult {
  const blocked = memoryWriteBlockReason();
  if (blocked) return { ok: false, reason: `write-${blocked}` };
  const id = edgeId.trim();
  if (!id) return { ok: false, reason: 'missing edge id' };
  for (const scope of ['global', 'project'] as const) {
    const g = loadScopeGraph(scope);
    const e = g.edges.find((x) => x.id === id && (!x.invalidAt || x.cold));
    if (e) {
      delete e.cold;
      e.invalidAt ??= nowIso();
      e.invalidReason = reason;
      writeGraphForScope(scope, g);
      return { ok: true };
    }
  }
  return { ok: false, reason: 'not-found' };
}

/**
 * 用户确认一条画像边:补 prov=user_confirmed / confidence=1,立即获得 L2 内化资格。
 * 仅对 person-primary 出发的画像边生效(/profile confirm 的落地点)。
 */
export function promoteEdge(edgeId: string): EdgeMutationResult {
  const blocked = memoryWriteBlockReason();
  if (blocked) return { ok: false, reason: `write-${blocked}` };
  const id = edgeId.trim();
  if (!id) return { ok: false, reason: 'missing edge id' };
  const scope: MemoryScope = 'global';
  const g = loadScopeGraph(scope);
  const e = g.edges.find((x) => x.id === id);
  if (!e) return { ok: false, reason: 'not-found' };
  if (e.src !== PRIMARY_PERSON_ID) return { ok: false, reason: 'not-a-profile-edge' };
  e.prov = 'user_confirmed';
  e.confidence = 1;
  // 显式确认是用户主权动作,优先级高于自动行为证据:清零相悖计数(否则一条被强反证
  // 自动降级的边,用户 /memory confirm 翻案后仍会被 persona 的强反证否决挡在门外)。
  e.evidence = { confirmed: (e.evidence?.confirmed ?? 0) + 1, contradicted: 0 };
  if (e.invalidAt) {
    e.invalidAt = null; // 确认一条被误失效的边=复活
    e.invalidReason = undefined;
  }
  writeGraphForScope(scope, g);
  return { ok: true };
}

/**
 * R1.4 手动降级:把一条已内化的画像边退回 L1 候选。
 *
 * 与 `invalidateEdge` 的区别是**不失效**:边仍然 active,只是达不到内化门槛,于是从
 * About you 消失、留下来还能在 `/memory profile` 的候选段看到、也能被日后的行为证据
 * 重新抬回去。用户说「这条不对但别删」时,删掉(失效)反而是更重的动作。
 *
 * 实现只动三个字段:`prov → reflection`、`confidence → 0.4`、`evidence → 0`。
 * 必须同时归零 evidence——否则一条靠 3 次行为印证自动转正的边,单改 prov 后仍会被
 * `isInternalizedEdge` 的「≥3 confirm 且零反驳」通道判为内化,降级等于没发生。
 */
export function demoteProfileEdge(edgeId: string): EdgeMutationResult {
  const blocked = memoryWriteBlockReason();
  if (blocked) return { ok: false, reason: `write-${blocked}` };
  const id = edgeId.trim();
  if (!id) return { ok: false, reason: 'missing edge id' };
  const scope: MemoryScope = 'global';
  const g = loadScopeGraph(scope);
  const e = g.edges.find((x) => x.id === id);
  if (!e) return { ok: false, reason: 'not-found' };
  if (e.invalidAt) return { ok: false, reason: 'edge-invalid' };
  if (e.src !== PRIMARY_PERSON_ID) return { ok: false, reason: 'not-a-profile-edge' };
  e.prov = 'reflection';
  e.confidence = 0.4;
  e.evidence = { confirmed: 0, contradicted: 0 };
  writeGraphForScope(scope, g);
  return { ok: true };
}

/** 环境证据投票方向:本轮对话行为与该信念一致(confirm)或相悖(contradict)。 */
export type EdgeVote = 'confirm' | 'contradict';

export interface EdgeVoteResult {
  ok: boolean;
  reason?: string;
  confirmed?: number;
  contradicted?: number;
  /** 投票后的 β 后验 (confirmed+1)/(confirmed+contradicted+2)。 */
  posterior?: number;
}

/**
 * 环境证据累计(反思 evidence 桶的落地点):对一条 active 画像边加一张确认/反对票。
 * 与 promoteEdge 的本质区别——**不碰 prov/confidence**:这里只做可涨可跌、可逆的纯证据
 * 计数,能否内化交给 persona.isInternalizedEdge 按 β 后验统一判定。因此:
 *  - 反思候选可经多次行为印证自动转正(无需用户手敲 /memory confirm);
 *  - 已内化边被多轮行为矛盾后自动退回候选(不硬删,用户仍可 promoteEdge 翻案)。
 * 只对 person-primary 出发的 global 画像边开放;project triples 不参与画像分级。
 */
export function voteEdge(edgeId: string, vote: EdgeVote): EdgeVoteResult {
  const blocked = memoryWriteBlockReason();
  if (blocked) return { ok: false, reason: `write-${blocked}` };
  const id = edgeId.trim();
  if (!id) return { ok: false, reason: 'missing edge id' };
  if (vote !== 'confirm' && vote !== 'contradict') return { ok: false, reason: 'bad-vote' };
  const scope: MemoryScope = 'global';
  const g = loadScopeGraph(scope);
  const e = g.edges.find((x) => x.id === id);
  if (!e) return { ok: false, reason: 'not-found' };
  if (e.invalidAt) return { ok: false, reason: 'edge-invalid' };
  if (e.src !== PRIMARY_PERSON_ID) return { ok: false, reason: 'not-a-profile-edge' };
  const prev = e.evidence ?? { confirmed: 0, contradicted: 0 };
  const next =
    vote === 'confirm'
      ? { confirmed: prev.confirmed + 1, contradicted: prev.contradicted }
      : { confirmed: prev.confirmed, contradicted: prev.contradicted + 1 };
  e.evidence = next;
  writeGraphForScope(scope, g);
  return {
    ok: true,
    confirmed: next.confirmed,
    contradicted: next.contradicted,
    posterior: (next.confirmed + 1) / (next.confirmed + next.contradicted + 2),
  };
}

/**
 * 失效 person-primary 在某个画像关系上的 active 边(自然语言纠正的落地点:
 * "别再当我在 X 了" → invalidateProfileEdges('located_in'))。多值关系只按 dst 过滤。
 * 返回失效条数。
 */
export function invalidateProfileEdges(relation: string, dst?: string): number {
  // 返回条数的函数没有失败形状可报,只能返 0 —— 与「没有匹配的边」同形。
  // 可接受:这是后台纠正动作,用户不会盯着它的返回值;
  // 真正需要明确告知的写入口(saveEntry/updateEntry/addTriple)都带了 blocked 分支。
  if (memoryWriteBlockReason()) return 0;
  const rel = relation.trim().toLowerCase().replace(/\s+/g, '_');
  if (!rel) return 0;
  const scope: MemoryScope = 'global';
  const g = loadScopeGraph(scope);
  const dstWant = dst?.trim().toLowerCase();
  let n = 0;
  const ts = nowIso();
  for (const e of g.edges) {
    if (e.invalidAt || e.src !== PRIMARY_PERSON_ID || e.relation !== rel) continue;
    if (dstWant) {
      const target = g.entities.find((x) => x.id === e.dst);
      const names = [e.dst, target?.name ?? '', ...(target?.aliases ?? [])]
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length > 0);
      const hit = names.some((s) => s.includes(dstWant) || dstWant.includes(s));
      if (!hit) continue;
    }
    e.invalidAt = ts;
    e.invalidReason = 'user-correction';
    n++;
  }
  if (n > 0) writeGraphForScope(scope, g);
  return n;
}

// ── 查询 ────────────────────────────────────────────────────────────────
export interface GraphSearchResult {
  entities: GraphEntity[];
  edges: GraphEdge[]; // 命中实体相连的 active 边
}

/** 实体关键词搜索(多词子串,name/alias/id 加权),返回命中实体 + 相连 active 边。 */
export function searchGraph(query: string, limit: number = 8): GraphSearchResult {
  const g = loadAllGraph();
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const scored = g.entities
    .map((e) => {
      let sc = 0;
      const name = e.name.toLowerCase();
      const id = e.id.toLowerCase();
      const aliases = e.aliases.map((a) => a.toLowerCase());
      for (const t of terms) {
        if (id.includes(t)) sc += 8;
        if (name.includes(t)) sc += 10;
        if (aliases.some((a) => a.includes(t))) sc += 6;
        if (e.summary.toLowerCase().includes(t)) sc += 2;
      }
      return { e, sc };
    })
    .filter((x) => (terms.length === 0 ? true : x.sc > 0))
    .sort((a, b) => b.sc - a.sc)
    .slice(0, Math.max(1, Math.min(limit, 20)));
  const hitIds = new Set(scored.map((x) => x.e.id));
  const edges = g.edges.filter((e) => !e.invalidAt && (hitIds.has(e.src) || hitIds.has(e.dst)));
  if (terms.length) noteGraphUse(edges);
  return { entities: scored.map((x) => x.e), edges };
}

// ── 边(事实)级词面检索:供 memory_search 的图谱事实段 ─────────────────────
// searchGraph 是实体名/别名子串匹配,中文整句 fact 与多词 query 召回弱。这里用
// context/text-search 的 CJK 分词(unigram+bigram)对「端点实体名/别名 + relation +
// fact」做加权词面打分,再做一跳邻接扩展(命中实体相连的其它 active 边,降权补全)。

import { tokenize } from '../context/text-search.js';

export interface FactHit {
  edge: GraphEdge;
  srcEntity: GraphEntity | null;
  dstEntity: GraphEntity | null;
  score: number;
  /** true = 非直接命中,而是命中实体的一跳邻接边(降权补全上下文)。 */
  viaNeighbor: boolean;
}

export interface FactSearchOptions {
  scope?: MemoryScope | 'all';
  limit?: number;
  /** 一跳邻接扩展的最大边数(默认 4);0 关闭。 */
  neighbors?: number;
}

const FIELD_WEIGHTS = { name: 6, alias: 4, fact: 2, relation: 2 } as const;

/** 统计 query terms 在一段文本里的命中次数。 */
function termHits(terms: string[], text: string): number {
  if (!text) return 0;
  const lower = text.toLowerCase();
  let hits = 0;
  for (const t of terms) if (lower.includes(t)) hits++;
  return hits;
}

/**
 * 边级相关度检索。仅 active 边;按 scope 过滤。排序:score 降序、其次边 id(稳定)。
 * 要求至少一个 query term 直接命中才返回(邻接边依附于直接命中,不会凭空出现)。
 */
function prepareGraphFactSearch(query: string, opts: FactSearchOptions) {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0) return undefined;
  const exactQuery = query.trim().toLowerCase().replace(/\\/g, '/');
  const scope = opts.scope ?? 'all';
  const limit = Math.max(1, opts.limit ?? 8);
  const neighborCap = Math.max(0, opts.neighbors ?? 4);

  const g = loadAllGraph();
  const inScope = (s: MemoryScope) => scope === 'all' || s === scope;
  const global = new Map(g.entities.filter((e) => e.scope === 'global' && !e.mergedInto).map((e) => [e.id, e]));
  const project = new Map(g.entities.filter((e) => e.scope === 'project' && !e.mergedInto).map((e) => [e.id, e]));
  const entityOf = (id: string, scope: MemoryScope): GraphEntity | undefined =>
    scope === 'project' ? (project.get(id) ?? global.get(id)) : (global.get(id) ?? project.get(id));
  const activeEdges = g.edges.filter((e) => !e.invalidAt && inScope(e.scope));

  const scoreEdge = (e: GraphEdge): number => {
    const src = entityOf(e.src, e.scope);
    const dst = entityOf(e.dst, e.scope);
    let score = 0;
    for (const entity of [src, dst]) {
      if (!entity) continue;
      score += termHits(terms, entity.name) * FIELD_WEIGHTS.name;
      score += Math.max(0, ...entity.aliases.map((alias) => termHits(terms, alias) * FIELD_WEIGHTS.alias));
      if (
        [entity.name, entity.id, ...entity.aliases].some(
          (name) => name.trim().toLowerCase().replace(/\\/g, '/') === exactQuery,
        )
      )
        score += 30;
    }
    score += termHits(terms, e.relation) * FIELD_WEIGHTS.relation;
    score += termHits(terms, e.fact) * FIELD_WEIGHTS.fact;
    return score > 0 && e.scope === 'project' ? score + 2 : score;
  };

  const direct = activeEdges
    .map((edge) => ({ edge, score: scoreEdge(edge) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.edge.id.localeCompare(b.edge.id));

  const exact = [...global.values(), ...project.values()].some((entity) =>
    [entity.id, entity.name, ...entity.aliases].some(
      (name) => name.trim().toLowerCase().replace(/\\/g, '/') === exactQuery,
    ),
  );
  return { activeEdges, direct, entityOf, scoreEdge, limit, neighborCap, exact };
}

function finishGraphFactSearch(
  state: NonNullable<ReturnType<typeof prepareGraphFactSearch>>,
  ranking = state.direct,
): FactHit[] {
  const { activeEdges, entityOf, scoreEdge, limit, neighborCap } = state;
  const chosen: FactHit[] = [];
  const chosenIds = new Set<string>();
  const hitEndpoints = new Set<string>();
  for (const { edge, score } of ranking.slice(0, limit)) {
    chosen.push({
      edge,
      srcEntity: entityOf(edge.src, edge.scope) ?? null,
      dstEntity: entityOf(edge.dst, edge.scope) ?? null,
      score,
      viaNeighbor: false,
    });
    chosenIds.add(edge.id);
    hitEndpoints.add(edge.src);
    hitEndpoints.add(edge.dst);
  }

  // 一跳邻接:命中实体相连的其它 active 边,固定降权(0.45× 直接边的保底分),补足上下文。
  if (neighborCap > 0 && chosen.length > 0) {
    const directTop = ranking[0]?.score ?? 1;
    const neighborScore = Math.max(1, Math.round(directTop * 0.45));
    const extras = activeEdges
      .filter((e) => !chosenIds.has(e.id) && (hitEndpoints.has(e.src) || hitEndpoints.has(e.dst)))
      .sort(
        (a, b) => scoreEdge(b) - scoreEdge(a) || (b.confidence ?? 0) - (a.confidence ?? 0) || a.id.localeCompare(b.id),
      )
      .slice(0, neighborCap);
    for (const edge of extras) {
      chosen.push({
        edge,
        srcEntity: entityOf(edge.src, edge.scope) ?? null,
        dstEntity: entityOf(edge.dst, edge.scope) ?? null,
        score: neighborScore,
        viaNeighbor: true,
      });
    }
  }
  noteGraphUse(chosen.filter((hit) => !hit.viaNeighbor).map((hit) => hit.edge));
  return chosen;
}

export function searchGraphFacts(query: string, opts: FactSearchOptions = {}): FactHit[] {
  const state = prepareGraphFactSearch(query, opts);
  return state ? finishGraphFactSearch(state) : [];
}

export async function searchGraphFactsHybrid(query: string, opts: FactSearchOptions = {}): Promise<FactHit[]> {
  const state = prepareGraphFactSearch(query, opts);
  if (!state) return [];
  if (!canSearchSemantically(query, state.exact)) return finishGraphFactSearch(state);
  const key = (edge: GraphEdge) => `${edge.scope}:${edge.id}`;
  const documents = new Map(state.activeEdges.filter((edge) => edge.fact?.trim()).map((edge) => [key(edge), edge]));
  const ids = await hybridMemoryIds(
    state.direct.map(({ edge }) => key(edge)),
    [...documents].map(([id, edge]) => ({
      id,
      text: [
        state.entityOf(edge.src, edge.scope)?.name,
        edge.relation,
        state.entityOf(edge.dst, edge.scope)?.name,
        edge.fact.slice(0, 900),
      ]
        .filter(Boolean)
        .join('\n'),
    })),
    query,
    state.limit,
  );
  const byId = new Map(state.activeEdges.map((edge) => [key(edge), edge]));
  return finishGraphFactSearch(
    state,
    ids.flatMap((id) => {
      const edge = byId.get(id);
      return edge ? [{ edge, score: state.scoreEdge(edge) || 1 }] : [];
    }),
  );
}

export interface NeighborResult {
  center: GraphEntity | null;
  entities: GraphEntity[]; // 不含 center
  edges: GraphEdge[]; // BFS 覆盖的 active 边(depth=2 含二跳)
  truncated: boolean;
}

/**
 * R12.2 时间切片:`asOf` 时刻这条边是否成立。
 *
 * 语义完全由**已有字段**推出,不新增 schema:`validAt` 是「我开始这么认为」的时刻,
 * `invalidAt` 是「我改主意」的时刻。于是在时刻 T:
 *   validAt <= T < invalidAt(∞)
 * 这就是 R12 想要的双时间轴读侧——`knownAt`/`validFrom` 那套字段在当前写法下
 * 是 `validAt` 的冗余别名,改名要迁移全库边、双写要两处保持一致,收益只是名字更准,
 * 不值得。真正缺的那一半(「事实在现实中成立」与「我何时得知」分离)在单机单用户
 * 场景里没有观测来源:用户说「我上周就搬了」时,我们只知道说的时刻,
 * 编一个 validFrom 出来等于造假数据。
 *
 * 缺 `validAt` / 坏时间戳的历史边按「一直在」处理:`unknown` 不冤枉,
 * 与锚点 unknown 不算 stale 同一判据。
 */
export function edgeActiveAt(e: GraphEdge, atMs: number): boolean {
  const v = Date.parse(e.validAt);
  if (Number.isFinite(v) && atMs < v) return false;
  if (e.invalidAt) {
    const i = Date.parse(e.invalidAt);
    if (Number.isFinite(i) && atMs >= i) return false;
  }
  return true;
}

export type ParsedAsOf = { ok: true; ms: number | null } | { ok: false; reason: string };

/**
 * 解析 `asOf` 参数。空/未传 → `ms: null`(当前视图,行为与不带参数完全一致)。
 *
 * 只写日期时按**本地**零点解释:图里的时间戳是 UTC,但用户说「10 月 26 日那天」
 * 想的是自己的那一天;按 UTC 零点会把它变成北京时间 08:00,把当天早上发生的事
 * 判成「那时还没发生」。
 */
export function parseAsOf(raw: unknown): ParsedAsOf {
  if (raw === undefined || raw === null) return { ok: true, ms: null };
  const s = String(raw).trim();
  if (!s) return { ok: true, ms: null };
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-').map(Number);
    const t = new Date(y, m - 1, d).getTime();
    return Number.isFinite(t) ? { ok: true, ms: t } : { ok: false, reason: `无法解析 asOf "${s}"` };
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? { ok: true, ms: t } : { ok: false, reason: `无法解析 asOf "${s}"` };
}

/** active 边的无向邻接表(一次建表,O(V+E));可选 relation 过滤与时间切片。 */
type Adjacency = Map<string, GraphEdge[]>;
function buildAdjacency(g: GraphFile, relation?: string, atMs?: number | null): Adjacency {
  const adj: Adjacency = new Map();
  for (const e of g.edges) {
    // R12.2:给了 asOf 就按「那时成立」筛,否则按「现在成立」筛(旧行为)。
    if (atMs == null ? !!e.invalidAt : !edgeActiveAt(e, atMs)) continue;
    if (relation && e.relation !== relation) continue;
    const a = adj.get(e.src);
    if (a) a.push(e);
    else adj.set(e.src, [e]);
    const b = adj.get(e.dst);
    if (b) b.push(e);
    else adj.set(e.dst, [e]);
  }
  return adj;
}

/**
 * 邻居遍历:depth 1-3(BFS + 邻接表 O(V+E)),只看 active 边,边数封顶 40 防图爆炸。
 * relation 可选:只沿该类型的边走(深跳聚焦用,如沿 depends_on 链追踪)。
 */
export function neighborsOf(
  nameOrId: string,
  depth: number = 1,
  relation?: string,
  asOfMs?: number | null,
): NeighborResult {
  const g = loadAllGraph();
  const center = findEntityIn(g, nameOrId) ?? g.entities.find((e) => e.id === nameOrId);
  if (!center) return { center: null, entities: [], edges: [], truncated: false };
  const rel = relation?.trim().toLowerCase().replace(/\s+/g, '_') || undefined;
  const maxDepth = Math.max(1, Math.min(Math.floor(depth) || 1, 3));
  const MAX_EDGES_OUT = 40;
  const adj = buildAdjacency(g, rel, asOfMs);
  const visited = new Set<string>([center.id]);
  const seenEdges = new Set<string>();
  const outEdges: GraphEdge[] = [];
  let frontier = [center.id];
  let truncated = false;
  outer: for (let d = 0; d < maxDepth; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const e of adj.get(id) ?? []) {
        if (seenEdges.has(e.id)) continue;
        seenEdges.add(e.id);
        if (outEdges.length >= MAX_EDGES_OUT) {
          truncated = true;
          break outer; // 截断立即退出,不再空扫剩余边
        }
        outEdges.push(e);
        const other = e.src === id ? e.dst : e.src;
        if (!visited.has(other)) {
          visited.add(other);
          next.push(other);
        }
      }
    }
    frontier = next;
  }
  const entities = g.entities.filter((e) => visited.has(e.id) && e.id !== center.id);
  return { center, entities, edges: outEdges, truncated };
}

export interface PathResult {
  from: GraphEntity;
  to: GraphEntity;
  path: GraphEntity[]; // 含两端;单实体时长度为 1
  edges: GraphEdge[]; // 路径上的边,len = path.length - 1
}

const MAX_PATH_DEPTH = 6;

/**
 * 两实体间最短路径:active 边视为无向,双向 BFS(每次展开较小前沿),
 * 总跳数封顶 MAX_PATH_DEPTH 防图爆炸。不连通 / 未知端 → null。
 */
export function pathBetween(aNameOrId: string, bNameOrId: string, asOfMs?: number | null): PathResult | null {
  const g = loadAllGraph();
  const from = findEntityIn(g, aNameOrId) ?? g.entities.find((e) => e.id === aNameOrId);
  const to = findEntityIn(g, bNameOrId) ?? g.entities.find((e) => e.id === bNameOrId);
  if (!from || !to) return null;
  if (from.id === to.id) return { from, to, path: [from], edges: [] };

  interface Trace {
    prev: string | null;
    edge: GraphEdge | null;
  }
  const fwd = new Map<string, Trace>([[from.id, { prev: null, edge: null }]]);
  const bwd = new Map<string, Trace>([[to.id, { prev: null, edge: null }]]);
  let fFront = [from.id];
  let bFront = [to.id];
  const adj = buildAdjacency(g, undefined, asOfMs);
  let meet: string | null = null;

  for (let d = 0; d < MAX_PATH_DEPTH && !meet; d++) {
    const expandFwd = fFront.length <= bFront.length;
    const mine = expandFwd ? fwd : bwd;
    const theirs = expandFwd ? bwd : fwd;
    const frontier = expandFwd ? fFront : bFront;
    const next: string[] = [];
    for (const id of frontier) {
      for (const e of adj.get(id) ?? []) {
        const other = e.src === id ? e.dst : e.src;
        if (mine.has(other)) continue;
        mine.set(other, { prev: id, edge: e });
        next.push(other);
        if (theirs.has(other)) {
          meet = other;
          break;
        }
      }
      if (meet) break;
    }
    if (expandFwd) fFront = next;
    else bFront = next;
  }
  if (!meet) return null;

  // 重组:fwd 链 from→…→meet,再接 bwd 链 meet→…→to
  const rev: string[] = [];
  for (let cur: string | null = meet; cur; cur = fwd.get(cur)?.prev ?? null) rev.push(cur);
  rev.reverse(); // [from, ..., meet]
  const pathIds = [...rev];
  const pathEdges: GraphEdge[] = [];
  for (const id of rev.slice(1)) {
    const e = fwd.get(id)?.edge;
    if (e) pathEdges.push(e);
  }
  for (let cur: string | null = meet; ; ) {
    const t = bwd.get(cur);
    if (!t?.prev) break;
    if (t.edge) pathEdges.push(t.edge);
    pathIds.push(t.prev);
    cur = t.prev;
  }
  const byId = new Map<string, GraphEntity>();
  for (const e of g.entities) if (!byId.has(e.id)) byId.set(e.id, e);
  const path = pathIds.map((id) => byId.get(id)).filter((e): e is GraphEntity => !!e);
  return { from, to, path, edges: pathEdges };
}

/** 某 scope 内的关系词表命中情况。inVocab + outVocab = total。 */
export interface VocabStats {
  total: number;
  inVocab: number;
  outVocab: number;
}

export interface GraphStats {
  entities: number;
  edgesActive: number;
  edgesInvalid: number;
  byScope: { project: { entities: number; edges: number }; global: { entities: number; edges: number } };
  /**
   * global 图里指向本仓库源码路径的 active 边数。守卫(R0.6.2)生效后应恒为 0;
   * 非零意味着有绕开 addTriple 的写入路径或历史脏数据残留。
   */
  globalRepoPathEdges: number;
  /** 关系名落在该 scope 词表内的占比(R0.5.5)。词表外不是错误,但比例需被看见。 */
  vocab: { project: VocabStats; global: VocabStats };
  /** active 边的溯源分布(R0.5.5)。`none` = 引入 prov 之前的遗留边。 */
  provDistribution: Record<string, number>;
  /**
   * 跨 scope 关系项使用数(R0.5.5)——**中性观测,不是错误计数**。
   *
   * 统计 project 图里用了画像轨关系、或 global 图里用了项目轨关系的 active 边。
   * 曾叫 `scopeVocabMisuse`,实测后改名:单机单用户下 global 本就承载跨项目结构
   * 知识(`laya-play --runs_on--> rtx_5070_ti_laptop`、A7C2 手册 --documented_in--> html),
   * 「用了项目轨关系」完全不等于「放错格子」。同理 project 图里的 `works_at`
   * (wan --works_at--> hongxiong_ai)是合法的人物关系,不是污染。
   * 保留该指标只为观察双轨是否在向对方漂移,不作阈值告警。
   * 双词表共有的 `related_to` 不计入任一侧。
   */
  crossScopeRelationUse: { projectUsesProfileRel: number; globalUsesProjectRel: number };
  /** 已分型实体数 / 总实体数(R0.5.4 回填后应上升)。 */
  typedEntities: number;
  /**
   * 碎片化指标(见 design-notes:实体消解与主干)。
   *
   * `components` / `largestComponent` / `isolatedEntities` / `orphanEdges` 一起回答
   * 「这张图是连成一片，还是碎成一堆点」。为什么要把它们做成数字：孤立节点在渲染层
   * 是**刻意保留**的信号（"这条记忆还没连起来"），所以碎片化不能在展示层隐藏，
   * 只能在写入侧减少并在这里被看见。
   *
   * 口径：只看 active 边（invalidAt 的边不承载"现在成立"的结构）；实体含墓碑，但墓碑
   * 不计入连通块大小（它们已经从图上消失）。
   */
  structure: GraphStructureStats;
  /** 跨 scope 同 id 实体对数（同一个概念在两图各存一份；正常应为 0）。 */
  duplicateIds: number;
  projectSpine: { anchored: number; entities: number };
}

export interface GraphStructureStats {
  /** 连通块数量（含孤立点）。 */
  components: number;
  /** 最大连通块的实体数。 */
  largestComponent: number;
  /** 最大连通块占全部实体的比例（0-1）。 */
  largestComponentRatio: number;
  /** 没有任何 active 边的实体数。 */
  isolatedEntities: number;
  /** 两端都只被这一条 active 边连着的"纯孤岛边"数。 */
  orphanEdges: number;
}

export function graphStats(): GraphStats {
  const g = loadAllGraph();
  const active = g.edges.filter((e) => !e.invalidAt);
  const project = {
    entities: g.entities.filter((entity) => entity.scope === 'project' && entity.id !== PRIMARY_PERSON_ID),
    edges: active.filter((edge) => edge.scope === 'project'),
  };
  const count = (scope: MemoryScope) => ({
    entities: g.entities.filter((e) => e.scope === scope).length,
    edges: active.filter((e) => e.scope === scope).length,
  });
  // 注意:边上的 dst 是**实体 id**(如 `src-llm-reasoning-ts`),不是原始路径。
  // 必须解析回实体名(`src/llm/reasoning.ts`)再判定,否则该指标恒为 0(死指标)。
  const nameOf = new Map(g.entities.map((e) => [e.id, e.name]));

  const vocabOf = (scope: MemoryScope): VocabStats => {
    const edges = active.filter((e) => e.scope === scope);
    const inVocab = edges.filter((e) => isKnownRelation(e.relation, scope)).length;
    return { total: edges.length, inVocab, outVocab: edges.length - inVocab };
  };

  const provDistribution: Record<string, number> = {};
  for (const e of active) {
    const k = e.prov ?? 'none';
    provDistribution[k] = (provDistribution[k] ?? 0) + 1;
  }

  return {
    entities: g.entities.length,
    edgesActive: active.length,
    edgesInvalid: g.edges.length - active.length,
    byScope: { project: count('project'), global: count('global') },
    globalRepoPathEdges: active.filter((e) => e.scope === 'global' && isRepoSourcePath(nameOf.get(e.dst) ?? e.dst))
      .length,
    vocab: { project: vocabOf('project'), global: vocabOf('global') },
    provDistribution,
    crossScopeRelationUse: {
      // 用了 global 词表内、但 project 词表外的关系(中性观测,不代表写错)。
      projectUsesProfileRel: active.filter(
        (e) =>
          e.scope === 'project' && isKnownRelation(e.relation, 'global') && !isKnownRelation(e.relation, 'project'),
      ).length,
      globalUsesProjectRel: active.filter(
        (e) => e.scope === 'global' && isKnownRelation(e.relation, 'project') && !isKnownRelation(e.relation, 'global'),
      ).length,
    },
    typedEntities: g.entities.filter((e) => entityType(e) !== UNKNOWN_TYPE).length,
    structure: computeStructure(g, active),
    duplicateIds: countDuplicateIds(g),
    projectSpine: {
      anchored: Math.max(0, projectSpineIds(project).size - 1),
      entities: new Set(
        project.entities
          .filter((entity) => !entity.mergedInto && entity.id !== PROJECT_ROOT_ID)
          .map((entity) => entity.id),
      ).size,
    },
  };
}

/** 同一个 id 在两 scope 各存一份的个数（去重后消失的节点数）。 */
function countDuplicateIds(g: GraphFile): number {
  const seen = new Set<string>();
  let extra = 0;
  for (const e of g.entities) {
    if (seen.has(e.id)) extra++;
    else seen.add(e.id);
  }
  return extra;
}

/**
 * 连通块 / 孤立点 / 纯孤岛边统计。
 *
 * 为什么用 union-find 而不是 BFS：图规模上限 MAX_GRAPH_ENTITIES，两种都够快；union-find
 * 少一层队列与访问标记，且天然给出"块大小"分布。只看 active 边。
 */
function computeStructure(g: GraphFile, active: GraphEdge[]): GraphStructureStats {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let cur = x;
    while (parent.get(cur) !== undefined && parent.get(cur) !== cur) cur = parent.get(cur)!;
    // 路径压缩
    let node = x;
    while (parent.get(node) !== undefined && parent.get(node) !== node) {
      const next = parent.get(node)!;
      parent.set(node, cur);
      node = next;
    }
    return cur;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  const degree = new Map<string, number>();
  for (const e of active) {
    degree.set(e.src, (degree.get(e.src) ?? 0) + 1);
    degree.set(e.dst, (degree.get(e.dst) ?? 0) + 1);
  }
  const live: string[] = [];
  const seen = new Set<string>();
  for (const e of g.entities) {
    if ((e as GraphEntity & { mergedInto?: string }).mergedInto) continue;
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    live.push(e.id);
    parent.set(e.id, e.id);
  }
  for (const e of active) {
    if (!seen.has(e.src) || !seen.has(e.dst)) continue;
    union(e.src, e.dst);
  }
  const sizes = new Map<string, number>();
  for (const id of live) {
    const root = find(id);
    sizes.set(root, (sizes.get(root) ?? 0) + 1);
  }
  let largest = 0;
  for (const size of sizes.values()) largest = Math.max(largest, size);
  const isolated = live.filter((id) => (degree.get(id) ?? 0) === 0).length;
  // 纯孤岛边：两端度数都恰好为 1 —— 这条边孤立地连着两个只属于它的点。
  const orphanEdges = active.filter((e) => (degree.get(e.src) ?? 0) === 1 && (degree.get(e.dst) ?? 0) === 1).length;
  return {
    components: sizes.size,
    largestComponent: largest,
    largestComponentRatio: live.length === 0 ? 0 : largest / live.length,
    isolatedEntities: isolated,
    orphanEdges,
  };
}

// ── 存量孤岛边的收编(P4)──────────────────────────────────────────────────
//
// 写入侧修复(规则 ⑦a/⑦b + 实体消解)只对新写入生效。存量 161 条孤岛边的两端是当年
// 自由起名的**裸名词**(`instructions` / `state` / `questions` / `native-few-shot`…),
// 不是拼法漂移——实测把它们按名字重放一遍,296 个实体只并掉 3 个,orphan 率 0.287→0.276。
// 也就是说名字消解对存量无能为力,必须逐条给出**判定**让人来定:
//   - `drop`:两端都是通用裸名词,这条边没有可复用的语义,该失效掉;
//   - `merge`:某一端像是某个枢纽实体的碎片,该并进去(边随之被改写挂到枢纽上);
//   - `review`:有候选但没有强证据,需要人看。
//
// 关键约束:**只读**。自动猜锚点等于往记忆里灌错误,而记忆的错误比碎片更难发现。
// 判定与候选锚点都由确定性规则算出(名字 token / 事实文本提及 / 度数),不改任何边。

/** 通用裸名词实体名(与反思规则 ⑦a 的黑名单同源):这些名字不承载可辨识身份。 */
const GENERIC_ENTITY_NAMES = new Set<string>([
  'instructions',
  'instruction',
  'state',
  'questions',
  'question',
  'notes',
  'note',
  'readme',
  'code',
  'config',
  'configs',
  'tests',
  'test',
  'data',
  'output',
  'outputs',
  'result',
  'results',
  'tool',
  'tools',
  'file',
  'files',
  'prompt',
  'prompts',
  'context',
  'session',
  'sessions',
  'message',
  'messages',
  'item',
  'items',
  'stuff',
  'thing',
  'things',
  'work',
  'works',
  'behavior',
  'behaviour',
  'clarity',
  'simplicity',
  'balance',
  'growth',
  'robustness',
  'quality',
  'info',
  'information',
  'details',
  'detail',
  'options',
  'option',
  'list',
  'value',
  'values',
  'content',
  'system',
  'user',
  'agent',
  'skill',
  'skills',
  'script',
  'scripts',
  'process',
  'method',
  'approach',
  'feature',
  'features',
  'change',
  'changes',
  'update',
  'updates',
]);

/**
 * 名字是否**只是一个**通用裸名词(`instructions` / `state` / `tools` / `readme`…)。
 *
 * 口径刻意保守:只有整个名字恰好等于一个通用词才算。多词组合一律不算,即便尾部是通用词
 * ——`mocode-tools`、`banner-lines` 是真实的模块名,把它们判成"无意义"会导致 drop
 * 掉有效事实。代价是 `notes-md` / `skill-description` 这类会落到 review 由人判断;
 * 这是正确的方向:drop 是破坏性动作,宁可多问一次。
 */
export function isGenericEntityName(name: string): boolean {
  const parts = name
    .trim()
    .toLowerCase()
    .split(/[\s_\-.]+/)
    .filter(Boolean);
  if (parts.length !== 1) return false; // 多词一律不算通用(见上:`mocode-tools` 是真模块名)
  return GENERIC_ENTITY_NAMES.has(parts[0]!);
}

export interface OrphanAnchorCandidate {
  id: string;
  name: string;
  /** 候选锚点的 active 度数(越大越像主干)。 */
  degree: number;
  score: number;
  /** 为什么推荐它(`same-name` / `name-contains 0.33` / `fact-mention` / `name-substring`)。 */
  reason: string;
  /**
   * 该候选暗示的动作:
   *  - `merge` = 同一实体的两种写法,应并成一个实体;
   *  - `anchor` = 端点比候选**更具体**(`mocode_router` ⊃ `mocode`),应加 `part_of` 挂到主干,
   *    绝不能合并——合并会把 `router` 这个身份抹掉;
   *  - `weak` = 只够当线索,交人判断。
   */
  kind: AnchorKind;
  /** 是哪个端点匹配上的(anchor 时用它决定 part_of 的方向)。 */
  endSide: 'src' | 'dst';
}

export interface OrphanEdgeReport {
  edgeId: string;
  relation: string;
  fact: string;
  scope: MemoryScope;
  src: { id: string; name: string };
  dst: { id: string; name: string };
  /**
   * `drop`   = 两端都是通用裸名词,这条边没有可锚定的语义 → 失效这条边;
   * `merge`  = 某一端是某个枢纽的**同义写法** → 并成一个实体;
   * `anchor` = 某一端比某个枢纽**更具体**(`mocode_router` ⊃ `mocode`) → 加 `part_of` 挂到主干
   *            (绝不能合并:合并会把 `router` 这个身份抹掉);
   * `review` = 有候选但证据不足,需要人判断。
   */
  verdict: 'drop' | 'merge' | 'anchor' | 'review';
  reason: string;
  candidates: OrphanAnchorCandidate[];
}

export interface OrphanReport {
  /** 图中孤岛边总数(两端 active 度数都是 1)。 */
  total: number;
  edges: OrphanEdgeReport[];
  truncated: boolean;
  /**
   * 按判定分组的**全量**计数(不受 limit 截断影响)。
   *
   * 为什么单独给:第一版让调用方自己数 `edges`,于是 `limit=3` 时表头显示
   * "anchor 0",而全库实际有 9 条 —— 数字比不显示更误导,让人以为没有可收编的。
   */
  verdictCounts: Record<OrphanEdgeReport['verdict'], number>;
}

/** active 边上的度数(墓碑与失效边不计)。 */
function activeDegreeMap(g: GraphFile): Map<string, number> {
  const degree = new Map<string, number>();
  for (const e of g.edges) {
    if (e.invalidAt) continue;
    degree.set(e.src, (degree.get(e.src) ?? 0) + 1);
    degree.set(e.dst, (degree.get(e.dst) ?? 0) + 1);
  }
  return degree;
}

/**
 * 通用 token:出现在名字里但不承载身份(`src`/`index`/`ts`…)。
 *
 * 为什么必须排除:真实库上第一版规则把 `src/notify/index.ts` 建议并入
 * `src/config/index.ts` —— 两者共享 `src`、`index`、`ts` 三个 token,Jaccard 0.6,
 * 但语义毫无关系。**误建议比没有建议更糟**:人照着做就是把两条互不相干的事实焊在一起。
 */
const GENERIC_NAME_TOKENS = new Set([
  'src',
  'tests',
  'test',
  'lib',
  'dist',
  'index',
  'main',
  'ts',
  'tsx',
  'js',
  'jsx',
  'json',
  'md',
  'py',
  'util',
  'utils',
  'helper',
  'helpers',
  'common',
  'core',
  'base',
  'internal',
  'types',
  'type',
]);

/** 名字是否像文件路径(含 `/` 或带常见扩展名)。这类实体用名字相似度建议合并不靠谱。 */
function looksLikePath(name: string): boolean {
  const n = name.trim();
  if (n.includes('/')) return true;
  return /\.(ts|tsx|js|jsx|json|md|py|html|css|yml|yaml|txt)$/i.test(n);
}

/** 名字里是否至少有一个"有身份"的 token(不只是 src/index/ts 这类结构词)。 */
function hasDistinctiveToken(tokens: Set<string>): boolean {
  for (const t of tokens) {
    if (!GENERIC_NAME_TOKENS.has(t) && t.length >= 3) return true;
  }
  return false;
}

/** a 是否包含 b 的全部 token(a ⊇ b)。 */
function tokensContain(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  for (const t of b) if (!a.has(t)) return false;
  return true;
}

/** 锚点评级:`merge` = 同一实体的两种写法;`anchor` = 更具体的实体挂了通用词,应接主干;`weak` = 证据不足。 */
export type AnchorKind = 'merge' | 'anchor' | 'weak';

/**
 * 给一个孤岛端点找锚点分数。
 *
 * 分级(高 → 低),每一级都要求"证据独特",宁可漏报也不误报:
 *  1. `merge` / `same-name`:规范键相同 —— 同一个概念的两种写法,应并成一个实体;
 *  2. `anchor` / `name-contains`:端点的 token 是 hub 的**严格超集**(`mocode_router` ⊃
 *     `mocode`),且多出来的 token 有身份。这时**不能合并**——合并会把 `router` 这个
 *     身份抹掉;正确动作是加一条 `part_of` 把它挂到主干上;
 *  3. `weak` / `fact-mention`、`name-substring`:只够当线索,交给 review。
 *
 * 反向的包含关系(端点比 hub 更泛)一律不算 anchor:高连接度的枢纽不该被挂到一个
 * 只出现一次的孤岛实体下面。
 *
 * 路径实体直接 0 分:真实库上曾经把 `src/notify/index.ts` 建议并入
 * `src/config/index.ts`(共享 `src`/`index`/`ts`,Jaccard 0.6) —— 误建议比没有建议更糟。
 */
function anchorScore(
  hub: GraphEntity,
  end: GraphEntity,
  fact: string,
): { score: number; reason: string; kind: AnchorKind } {
  const hubName = hub.name.trim();
  const endName = end.name.trim();
  if (!hubName || !endName) return { score: 0, reason: '', kind: 'weak' };
  if (looksLikePath(hubName) || looksLikePath(endName)) return { score: 0, reason: '', kind: 'weak' };

  if (canonicalKey(hubName) === canonicalKey(endName)) return { score: 10, reason: 'same-name', kind: 'merge' };

  const hubTokens = nameTokens(hubName);
  const endTokens = nameTokens(endName);
  // 端点比 hub 更具体(mocode_router ⊃ mocode)→ 挂主干,不合并。
  if (endTokens.size > hubTokens.size && tokensContain(endTokens, hubTokens) && hasDistinctiveToken(endTokens)) {
    const ratio = hubTokens.size / endTokens.size;
    return { score: 4 + ratio * 2, reason: `name-contains ${ratio.toFixed(2)}`, kind: 'anchor' };
  }

  const haystack = fact.toLowerCase();
  if (hubName.length >= 3 && haystack.includes(hubName.toLowerCase())) {
    return { score: 3, reason: 'fact-mention', kind: 'weak' };
  }

  const a = endName.toLowerCase();
  const b = hubName.toLowerCase();
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  if (
    shorter.length >= 4 &&
    longer.includes(shorter) &&
    shorter.length / longer.length >= 0.6 &&
    hasDistinctiveToken(nameTokens(shorter))
  ) {
    return { score: 2, reason: 'name-substring', kind: 'weak' };
  }
  return { score: 0, reason: '', kind: 'weak' };
}

/**
 * 列出存量孤岛边及其判定与候选锚点(**纯读,不写盘**)。
 *
 * 候选锚点只从度数 ≥ 3 的活实体里挑——度数低的实体本身也是碎片,拿它当锚点等于
 * 把两个碎片绑在一起。排序规则:分数 → 度数 → id,保证同一张图每次给出的建议一致。
 */
export function orphanEdgeReport(limit: number = 40): OrphanReport {
  const g = loadAllGraph();
  const degree = activeDegreeMap(g);
  const byId = new Map<string, GraphEntity>();
  for (const e of g.entities) {
    if ((e as GraphEntity & { mergedInto?: string }).mergedInto) continue;
    if (!byId.has(e.id)) byId.set(e.id, e);
  }
  const hubs = [...byId.values()]
    .filter((e) => (degree.get(e.id) ?? 0) >= 3)
    .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || a.id.localeCompare(b.id));

  const orphans = g.edges.filter(
    (e) => !e.invalidAt && (degree.get(e.src) ?? 0) === 1 && (degree.get(e.dst) ?? 0) === 1,
  );
  const cap = Math.max(1, Math.min(Math.floor(limit) || 40, 200));
  const reports: OrphanEdgeReport[] = [];
  // 全量计数:截断只影响"列出多少条",不影响"有多少条可收编"。
  const verdictCounts: OrphanReport['verdictCounts'] = { drop: 0, merge: 0, anchor: 0, review: 0 };
  for (const edge of orphans) {
    const src = byId.get(edge.src);
    const dst = byId.get(edge.dst);
    if (!src || !dst) continue;
    const fact = edge.fact ?? '';
    const candidates: OrphanAnchorCandidate[] = [];
    for (const hub of hubs) {
      if (hub.id === src.id || hub.id === dst.id) continue;
      const a = anchorScore(hub, src, fact);
      const b = anchorScore(hub, dst, fact);
      const best = a.score >= b.score ? a : b;
      if (best.score <= 0) continue;
      candidates.push({
        id: hub.id,
        name: hub.name,
        degree: degree.get(hub.id) ?? 0,
        score: Math.round(best.score * 100) / 100,
        reason: best.reason,
        kind: best.kind,
        endSide: a.score >= b.score ? 'src' : 'dst',
      });
    }
    candidates.sort((x, y) => y.score - x.score || y.degree - x.degree || x.id.localeCompare(y.id));
    const top = candidates.slice(0, 3);

    const bothGeneric = isGenericEntityName(src.name) && isGenericEntityName(dst.name);
    let verdict: OrphanEdgeReport['verdict'];
    let reason: string;
    if (bothGeneric) {
      verdict = 'drop';
      reason = '两端都是通用裸名词,这条边没有可复用的语义';
    } else if (top[0] && top[0].score >= 4 && top[0].kind === 'merge') {
      verdict = 'merge';
      reason = `建议并入 ${top[0].name}(${top[0].reason})`;
    } else if (top[0] && top[0].score >= 4 && top[0].kind === 'anchor') {
      // 合并会抹掉更具体那一端的身份(router/subsystem/cli),所以只连主干。
      verdict = 'anchor';
      const endName = top[0].endSide === 'src' ? src.name : dst.name;
      reason = `建议加 part_of: ${endName} → ${top[0].name}(${top[0].reason})`;
    } else if (top.length > 0) {
      verdict = 'review';
      reason = `只有弱候选 ${top[0]!.name}(${top[0]!.reason}),需人工判断`;
    } else {
      verdict = 'review';
      reason = '没有候选锚点:可能是真的事实,只是还没接入主干';
    }
    // 全量计数在前、截断在后:limit 只决定"列出多少条",不决定"有多少条待收编"。
    // 代价是评分对全部孤岛边都跑一遍——图规模上限 MAX_GRAPH_ENTITIES,这点开销可接受;
    // 换来的是表头数字永远诚实(第一版只数了被列出的部分,limit=3 时显示 anchor 0)。
    verdictCounts[verdict]++;
    if (reports.length >= cap) continue;
    reports.push({
      edgeId: edge.id,
      relation: edge.relation,
      fact,
      scope: edge.scope,
      src: { id: src.id, name: src.name },
      dst: { id: dst.id, name: dst.name },
      verdict,
      reason,
      candidates: top,
    });
  }
  return {
    total: orphans.length,
    edges: reports,
    truncated: orphans.length > reports.length,
    verdictCounts,
  };
}

export interface ResolveOrphanInput {
  edgeId: string;
  verdict: 'drop' | 'merge' | 'anchor';
  /** merge:被并掉的一端实体 id(必须是这条边的端点)。 */
  mergeEnd?: string;
  /** merge / anchor:目标枢纽实体 id。 */
  target?: string;
  /** anchor:把哪一端挂到枢纽上;缺省时按 anchorScore 推断(更具体的那端)。 */
  endSide?: 'src' | 'dst';
}

export type ResolveOrphanResult =
  | { ok: true; verdict: 'drop' | 'merge' | 'anchor'; detail: string }
  | { ok: false; reason: string };

/**
 * 用户确认后收编一条孤岛边。
 *
 * - `drop`:时序失效这条边(不删,可审计);实体是否还留下由容量保护决定。
 * - `merge`:把 `mergeEnd` 并入 `target`——边随后被改写挂到 target 上,孤岛接进主干。
 * - `anchor`:给更具体的那一端加一条 `part_of` → `target`,把孤岛挂进主干。
 *   为什么不合并:`mocode_router` 与 `mocode` 共享 token 但**前者更具体**,合并会把
 *   `router` 这个身份抹掉,而"这个实体是什么"正是图谱唯一有价值的东西。
 *
 * 为什么必须显式传 mergeEnd/target:自动挑一端合并会把"该并谁"这个判断从人手里拿走,
 * 而这是唯一不该自动做的判断(并错了看不出、修起来还要靠人工考古)。
 */
export function resolveOrphanEdge(input: ResolveOrphanInput): ResolveOrphanResult {
  const id = (input.edgeId ?? '').trim();
  if (!id) return { ok: false, reason: 'missing edgeId' };
  if (input.verdict === 'drop') {
    const r = invalidateEdge(id, 'orphan-drop');
    if (!r.ok) return { ok: false, reason: r.reason };
    return { ok: true, verdict: 'drop', detail: `边 ${id} 已时序失效(保留可审计)` };
  }

  const target = (input.target ?? '').trim();
  if (!target) return { ok: false, reason: `${input.verdict} 需要 target` };

  if (input.verdict === 'anchor') {
    for (const scope of ['project', 'global'] as const) {
      const g = loadScopeGraph(scope);
      const edge = g.edges.find((e) => e.id === id && !e.invalidAt);
      if (!edge) continue;
      const src = g.entities.find((e) => e.id === edge.src);
      const dst = g.entities.find((e) => e.id === edge.dst);
      if (!src || !dst) return { ok: false, reason: `边 ${id} 的端点在 ${scope} 图里不存在` };
      // 端点必须有一个就是 target 之外的实体——否则无从挂起。
      let endSide = input.endSide;
      if (!endSide) {
        // 缺省:挂"更具体"的那一端(anchorScore 分数高的那侧)。
        const hubEntity = g.entities.find((e) => e.id === target);
        if (!hubEntity) return { ok: false, reason: `target ${target} 不存在` };
        const a = anchorScore(hubEntity, src, edge.fact ?? '');
        const b = anchorScore(hubEntity, dst, edge.fact ?? '');
        endSide = a.score >= b.score ? 'src' : 'dst';
      }
      const endId = endSide === 'src' ? edge.src : edge.dst;
      if (endId === target) {
        return { ok: false, reason: `${endId} 就是 target,不需要再挂 part_of` };
      }
      // target 必须真的存在于某一 scope(否则会造出悬空端点)。
      const targetExists = loadAllGraph().entities.some(
        (e) => e.id === target && !(e as GraphEntity & { mergedInto?: string }).mergedInto,
      );
      if (!targetExists) return { ok: false, reason: `target ${target} 不存在或已被合并` };

      const r = addTriple({
        src: endId,
        relation: 'part_of',
        dst: target,
        fact: `把孤岛实体挂到主干上(收编自 ${id})`,
        scope,
        prov: 'tool_observed',
        confidence: 0.9,
      });
      if (!r.ok) return { ok: false, reason: r.reason };
      if (r.duplicate)
        return { ok: true, verdict: 'anchor', detail: `${endId} --part_of--> ${target} 已存在,幂等跳过` };
      return {
        ok: true,
        verdict: 'anchor',
        detail: `已加 ${endId} --part_of--> ${target} [${r.edgeId}],孤岛接进主干`,
      };
    }
    return { ok: false, reason: `找不到 active 边 ${id}` };
  }

  const mergeEnd = (input.mergeEnd ?? '').trim();
  if (!mergeEnd) return { ok: false, reason: 'merge 需要 mergeEnd' };
  if (mergeEnd === target) return { ok: false, reason: 'mergeEnd 与 target 不能相同' };
  for (const scope of ['project', 'global'] as const) {
    const g = loadScopeGraph(scope);
    const edge = g.edges.find((e) => e.id === id && !e.invalidAt);
    if (!edge) continue;
    if (edge.src !== mergeEnd && edge.dst !== mergeEnd) {
      return { ok: false, reason: `${mergeEnd} 不是边 ${id} 的端点` };
    }
    const r = mergeEntities(target, mergeEnd, scope);
    if (!r) return { ok: false, reason: '实体不存在或 mergeEnd 与 target 相同' };
    if (r.rejected) return { ok: false, reason: r.rejected };
    return {
      ok: true,
      verdict: 'merge',
      detail: `${mergeEnd} 已并入 ${target}(顺带失效重复边 ${r.dedupedEdges} 条)`,
    };
  }
  return { ok: false, reason: `找不到 active 边 ${id}` };
}

// ── 规范用户画像实体(G0 身份归一)──────────────────────────────────────────
//
// 全局图里历史上反思自由起名,把同一个用户碎成多个实体(实测:mocode user / 万 /
// user-name-wanjizhu / user-role-… 互不相连)。这里固定一个主键实体,所有"关于人"
// 的属性都挂到它身上;角色值(user-role-*)是属性的**值**不是人,不并入。

/** 全局规范用户实体的固定 id(概念名 person:primary,实现用文件安全 slug)。 */
export const PRIMARY_PERSON_ID = 'person-primary';
/** 规范用户实体的轻量类型标记。 */
export const PERSON_TYPE = 'Person';
/** 未分型实体的占位类型(历史数据无 type 字段时按此处理,不参与跨类型守卫)。 */
export const UNKNOWN_TYPE = 'unknown';

/** 实体有效类型(缺省/空串视为 unknown)。 */
function entityType(e: GraphEntity): string {
  const t = (e.type ?? '').trim();
  return t || UNKNOWN_TYPE;
}

/** 判定一个全局实体是否"用户指称碎片"(应并入 primary),角色值实体除外。 */
function isPersonFragment(e: GraphEntity, selfNameHints: Set<string>): boolean {
  const id = e.id.toLowerCase();
  const name = e.name.trim().toLowerCase();
  if (id === PRIMARY_PERSON_ID) return false;
  if (id.startsWith('user-role-')) return false; // 角色值,不是人
  if (id === 'mocode-user' || name === 'mocode user') return true;
  if (id.startsWith('user-name-')) return true;
  // 经 named 边收集到的自称(如"万")
  if (selfNameHints.has(name)) return true;
  return false;
}

/** 确保全局规范用户实体存在(固定 id,绕过自由 slug);返回其最新内容。 */
export function ensurePrimaryPerson(displayName?: string): GraphEntity {
  const scope: MemoryScope = 'global';
  const g = loadScopeGraph(scope);
  let p = g.entities.find((e) => e.id === PRIMARY_PERSON_ID);
  if (!p) {
    const now = nowIso();
    p = {
      id: PRIMARY_PERSON_ID,
      name: (displayName ?? 'user').trim() || 'user',
      aliases: [],
      summary: '规范用户实体(所有跨项目的用户画像属性挂这里)',
      type: PERSON_TYPE,
      createdAt: now,
      updatedAt: now,
      scope,
    };
    g.entities.push(p);
    writeGraphForScope(scope, g);
    return p;
  }
  let dirty = false;
  if (entityType(p) !== PERSON_TYPE) {
    p.type = PERSON_TYPE; // 历史库回填:G0 已建的 primary 当时无 type
    dirty = true;
  }
  if (displayName && displayName.trim() && displayName.trim() !== p.name) {
    if (!p.aliases.includes(p.name)) p.aliases.push(p.name);
    p.name = displayName.trim();
    dirty = true;
  }
  if (!p.summary) {
    p.summary = '规范用户实体(所有跨项目的用户画像属性挂这里)';
    dirty = true;
  }
  if (dirty) {
    p.updatedAt = nowIso();
    writeGraphForScope(scope, g);
  }
  return p;
}

// ── 项目根实体(主干锚定)─────────────────────────────────────────────────
//
// 图谱碎成孤岛的直接原因是:每条事实的两个端点都是反射现场新起的名字。挂一个稳定的
// 项目根实体,让"这个模块/工具属于本项目"这类事实有地方可挂,主干才接得起来:
//
//   person-primary --owns--> <项目根> --part_of--> person-primary
//   <模块实体>     --part_of--> <项目根>
//
// 为什么不把所有事实直接挂 person-primary:`tools/list.ts 依赖 zod` 与"用户是谁"无关,
// 挂到人的属性上会把画像轨污染成杂物间。真正的脊是"人 → 项目 → 模块"三层。
//
// 只用固定 id,不走 slug:名字来自目录名(可改),id 必须稳定,否则改名就断链。

/** 项目根实体的固定 id。 */
export const PROJECT_ROOT_ID = 'project-root';
/** 项目根实体的轻量类型标记。 */
export const PROJECT_TYPE = 'Project';

/** 仅沿项目有效事实计算覆盖率,机主不能把互不相干的组件接成主干。 */
export function projectSpineIds(graph: GraphFile): Set<string> {
  const adjacent = new Map<string, Set<string>>();
  const live = new Set(graph.entities.filter((entity) => !entity.mergedInto).map((entity) => entity.id));
  for (const edge of graph.edges) {
    if (
      edge.invalidAt ||
      !live.has(edge.src) ||
      !live.has(edge.dst) ||
      edge.src === PRIMARY_PERSON_ID ||
      edge.dst === PRIMARY_PERSON_ID
    )
      continue;
    for (const [a, b] of [
      [edge.src, edge.dst],
      [edge.dst, edge.src],
    ] as const) {
      const neighbors = adjacent.get(a) ?? new Set<string>();
      neighbors.add(b);
      adjacent.set(a, neighbors);
    }
  }
  const found = new Set<string>();
  if (live.has(PROJECT_ROOT_ID)) found.add(PROJECT_ROOT_ID);
  for (const id of found) for (const neighbor of adjacent.get(id) ?? []) found.add(neighbor);
  return found;
}

export interface VerifiedProjectFile {
  id: string;
  file: string;
}

export interface VerifiedProjectReference {
  from: VerifiedProjectFile;
  to: VerifiedProjectFile;
}

/** 一次写入已核验的文件归属和引用关系，保留原组件事实。 */
export function attachVerifiedProjectFiles(
  files: readonly VerifiedProjectFile[],
  options?: { references?: readonly VerifiedProjectReference[]; sourceSession?: string },
): { ok: true; edgeIds: string[] } | { ok: false; reason: string } {
  const blocked = memoryWriteBlockReason();
  if (blocked) return { ok: false, reason: `write-${blocked}` };
  const graph = loadScopeGraph('project');
  const result = attachProjectFiles(graph, files, options?.sourceSession);
  if (!result.ok) return result;
  const references = options?.references ?? [];
  if (references.length) {
    const entities = new Map(
      graph.entities.filter((entity) => !entity.mergedInto).map((entity) => [entity.id, entity]),
    );
    const matches = ({ id, file }: VerifiedProjectFile): boolean => {
      const entity = entities.get(id);
      return !!entity && verifiedProjectFile(entity.name) === file;
    };
    const validAt = nowIso();
    for (const { from, to } of references) {
      if (from.id === to.id || !matches(from) || !matches(to)) {
        return { ok: false, reason: '文件引用端点已变更，请重新复核。' };
      }
      const prior = graph.edges.find(
        (edge) => edge.src === from.id && edge.dst === to.id && edge.relation === 'depends_on',
      );
      if (prior && !prior.cold) continue;
      if (graph.edges.length >= MAX_GRAPH_EDGES && graph.edges.filter((e) => !e.invalidAt).length >= MAX_GRAPH_EDGES)
        return { ok: false, reason: 'edge-cap' };
      if (prior) {
        delete prior.cold;
        delete prior.invalidReason;
        prior.invalidAt = null;
        prior.lastUsedAt = validAt;
        result.edgeIds.push(prior.id);
        continue;
      }
      const id = nextEdgeId();
      result.edgeIds.push(id);
      graph.edges.push({
        id,
        src: from.id,
        dst: to.id,
        relation: 'depends_on',
        scope: 'project',
        fact: `${from.file} 静态引用 ${to.file}`,
        prov: 'tool_observed',
        confidence: 1,
        sourceSession: options?.sourceSession,
        validAt,
        invalidAt: null,
        sourceEntry: null,
      });
    }
  }
  if (result.edgeIds.length) writeGraphForScope('project', graph);
  return result;
}

function attachProjectFiles(
  graph: GraphFile,
  files: readonly VerifiedProjectFile[],
  sourceSession?: string,
): { ok: true; edgeIds: string[] } | { ok: false; reason: string } {
  const entities = new Map(graph.entities.filter((entity) => !entity.mergedInto).map((entity) => [entity.id, entity]));
  const ids = new Set<string>();
  for (const { id, file } of files) {
    const entity = entities.get(id);
    if (!entity || !file || verifiedProjectFile(entity.name) !== file || id === PROJECT_ROOT_ID) {
      return { ok: false, reason: '文件归属已变更，请重新复核。' };
    }
    ids.add(id);
  }
  for (const edge of graph.edges) {
    if (!edge.invalidAt && edge.dst === PROJECT_ROOT_ID && edge.relation === 'part_of') ids.delete(edge.src);
  }
  if (!ids.size) return { ok: true, edgeIds: [] };
  if (graph.edges.filter((edge) => !edge.invalidAt).length + ids.size > MAX_GRAPH_EDGES)
    return { ok: false, reason: 'edge-cap' };
  if (!entities.has(PROJECT_ROOT_ID)) {
    if (graph.entities.some((entity) => entity.id === PROJECT_ROOT_ID))
      return { ok: false, reason: 'project-root-merged' };
    if (graph.entities.length >= MAX_GRAPH_ENTITIES) {
      const linked = new Set(graph.edges.filter((e) => !e.invalidAt).flatMap((e) => [e.src, e.dst]));
      const cold = new Set(graph.edges.filter((e) => e.cold).flatMap((e) => [e.src, e.dst]));
      if (
        graph.entities.filter((e) => ids.has(e.id) || !cold.has(e.id) || linked.has(e.id)).length >= MAX_GRAPH_ENTITIES
      )
        return { ok: false, reason: 'entity-cap' };
    }
    graph.entities.push(projectRootEntity());
  }
  const edgeIds: string[] = [];
  const validAt = nowIso();
  for (const src of ids) {
    const id = nextEdgeId();
    edgeIds.push(id);
    graph.edges.push({
      id,
      src,
      dst: PROJECT_ROOT_ID,
      relation: 'part_of',
      scope: 'project',
      fact: '文件位于此工作区',
      prov: 'tool_observed',
      confidence: 1,
      validAt,
      invalidAt: null,
      sourceEntry: null,
      ...(sourceSession ? { sourceSession } : {}),
    });
  }
  return { ok: true, edgeIds };
}

export interface ProjectRootReport {
  /** 项目根实体 id。 */
  id: string;
  /** 本次是否新建了实体。 */
  created: boolean;
  /** 本次是否新建了指向 person-primary 的 part_of 边。 */
  linked: boolean;
}

function projectRootEntity(): GraphEntity {
  const now = nowIso();
  return {
    id: PROJECT_ROOT_ID,
    name: path.basename(process.cwd()) || 'project',
    aliases: [],
    summary: '本项目在图谱中的根实体:项目内的模块/工具/配置都通过 part_of 挂到它上面',
    type: PROJECT_TYPE,
    createdAt: now,
    updatedAt: now,
    scope: 'project',
  };
}

/**
 * 确保本项目的根实体存在,并把它接到规范用户实体下。
 *
 * 幂等:实体按固定 id 查,边按 (src,relation,dst) 查。任一步失败都静默降级(返回当前
 * 已知状态),因为它只是给反思提供一个可锚定的支点,不该让整轮反思失败。
 */
export function ensureProjectRoot(): ProjectRootReport {
  if (memoryWriteBlockReason()) return { id: PROJECT_ROOT_ID, created: false, linked: false };
  const scope: MemoryScope = 'project';
  const g = loadScopeGraph(scope);
  let root = g.entities.find((e) => e.id === PROJECT_ROOT_ID);
  let created = false;
  if (!root) {
    root = projectRootEntity();
    g.entities.push(root);
    writeGraphForScope(scope, g);
    created = true;
  }
  // 与规范用户实体连起来:项目 --part_of--> person-primary(人的资产之一)。
  // 只在 global 里已有 person-primary 时建这条边,否则会造出一个悬空端点。
  let linked = false;
  const hasPerson = loadScopeGraph('global').entities.some((e) => e.id === PRIMARY_PERSON_ID);
  if (hasPerson) {
    const proj = loadScopeGraph(scope);
    const already = proj.edges.some(
      (e) => !e.invalidAt && e.src === PROJECT_ROOT_ID && e.relation === 'part_of' && e.dst === PRIMARY_PERSON_ID,
    );
    if (!already) {
      const r = addTriple({
        src: PROJECT_ROOT_ID,
        relation: 'part_of',
        dst: PRIMARY_PERSON_ID,
        fact: '本项目是规范用户实体名下的工作项目',
        scope,
        prov: 'tool_observed',
        confidence: 0.9,
      });
      linked = r.ok && !r.duplicate;
    }
  }
  return { id: PROJECT_ROOT_ID, created, linked };
}

export interface MergeReport {
  target: string;
  merged: string[];
  /** 迁移后边去重而被失效的边数。 */
  dedupedEdges: number;
  /** 非空表示未合并(如跨类型守卫拦截);merged 此时为空。 */
  rejected?: string;
}

/**
 * 把同一 scope 内 source 实体并入 target:
 *  - source 的 active 边 endpoint 改写为 target;改写后与 target 现有 active 边
 *    (src,relation,dst) 全等的重复边置 invalidAt(时序失效,不删);
 *  - source 名字/别名并入 target.aliases;source 标 mergedInto 保留(可追溯、可被别名词命中)。
 * 类型守卫(轻量本体):双方都已明确分型(非 unknown)且类型不同 → 拒绝,防止把
 * Port/Hobby 等异类实体误并进 Person;任一方 unknown(历史未分型)则照常允许。
 * 幂等:source===target 或不存在则 no-op(null)。
 */
export function mergeEntities(targetId: string, sourceId: string, scope: MemoryScope = 'global'): MergeReport | null {
  const blocked = memoryWriteBlockReason();
  if (blocked) return { target: targetId, merged: [], dedupedEdges: 0, rejected: `write-${blocked}` };
  if (targetId === sourceId) return null;
  const g = loadScopeGraph(scope);
  const target = g.entities.find((e) => e.id === targetId);
  const source = g.entities.find((e) => e.id === sourceId);
  if (!target || !source) return null;
  if (sourceId === PRIMARY_PERSON_ID || sourceId === PROJECT_ROOT_ID) {
    return { target: targetId, merged: [], dedupedEdges: 0, rejected: 'reserved-identity' };
  }

  const tt = entityType(target);
  const st = entityType(source);
  if (tt !== UNKNOWN_TYPE && st !== UNKNOWN_TYPE && tt !== st) {
    return { target: targetId, merged: [], dedupedEdges: 0, rejected: `type-mismatch: ${st} != ${tt}` };
  }

  const activeOf = (id: string) => g.edges.filter((e) => !e.invalidAt && (e.src === id || e.dst === id));
  const existsActive = (src: string, relation: string, dst: string) =>
    g.edges.some((e) => !e.invalidAt && e.src === src && e.relation === relation && e.dst === dst);

  let dedupedEdges = 0;
  for (const edge of activeOf(sourceId)) {
    const nextSrc = edge.src === sourceId ? targetId : edge.src;
    const nextDst = edge.dst === sourceId ? targetId : edge.dst;
    if (nextSrc === nextDst) {
      edge.invalidAt = nowIso(); // 自指环(并入自己)无意义,失效
      dedupedEdges++;
      continue;
    }
    if (existsActive(nextSrc, edge.relation, nextDst) && (nextSrc !== edge.src || nextDst !== edge.dst)) {
      edge.invalidAt = nowIso(); // target 已有等价 active 边,去重
      dedupedEdges++;
      continue;
    }
    edge.src = nextSrc;
    edge.dst = nextDst;
  }

  const addAlias = (a: string) => {
    const v = a.trim();
    if (v && v !== target.name && !target.aliases.includes(v)) target.aliases.push(v);
  };
  addAlias(source.name);
  for (const a of source.aliases) addAlias(a);
  source.mergedInto = targetId;
  source.updatedAt = nowIso();
  target.updatedAt = nowIso();

  writeGraphForScope(scope, g);
  return { target: targetId, merged: [sourceId], dedupedEdges };
}

export interface CanonicalizeReport {
  primary: string;
  displayName: string | null;
  merged: string[];
  dedupedEdges: number;
}

/**
 * 一次性身份归一(幂等):确保 person-primary 存在,把全局图里的用户指称碎片
 * (mocode-user / user-name-* / 沿 named 边找到的自称,如"万")并入它。
 * 角色值实体(user-role-*)、兴趣、地点、项目/工具实体不碰。返回合并报告(无操作时 merged 为空)。
 */
export function canonicalizePrimaryPerson(): CanonicalizeReport {
  const scope: MemoryScope = 'global';
  const g = loadScopeGraph(scope);
  // 沿 named 边收集自称:X --named--> N,则 N.name 是用户的名字。
  const selfNameHints = new Set<string>();
  for (const e of g.edges) {
    if (e.invalidAt || e.relation !== 'named') continue;
    const src = g.entities.find((x) => x.id === e.src);
    const dst = g.entities.find((x) => x.id === e.dst);
    if (src && dst && (src.id === 'mocode-user' || src.id.startsWith('user-name-') || /user/i.test(src.name))) {
      selfNameHints.add(dst.name.trim().toLowerCase());
    }
  }
  const fragments = g.entities.filter((e) => isPersonFragment(e, selfNameHints));
  // 显示名:优先最短的中文/字母自称(通常是"万"),退回已存在 primary 的名字。
  const existing = g.entities.find((e) => e.id === PRIMARY_PERSON_ID);
  const nameCandidates = [...selfNameHints].filter((n) => n && !/^user/.test(n));
  const displayName = nameCandidates.sort((a, b) => a.length - b.length)[0] ?? existing?.name ?? null;

  ensurePrimaryPerson(displayName ?? undefined);

  let deduped = 0;
  const merged: string[] = [];
  for (const f of fragments) {
    const r = mergeEntities(PRIMARY_PERSON_ID, f.id, scope);
    if (r && !r.rejected) {
      merged.push(f.id);
      deduped += r.dedupedEdges;
    }
  }
  return { primary: PRIMARY_PERSON_ID, displayName, merged, dedupedEdges: deduped };
}

// ── 遗留画像边溯源迁移(M2)─────────────────────────────────────────────────
//
// 引入 prov/confidence 之前,所有画像边都"挂上 person-primary 即无条件常驻",
// 反思单次推断与用户亲述同权。升级后新反思边带 prov='reflection'(0.4,不内化);
// 而升级前落库的边没有 prov——它们大多来自用户亲口陈述或人工添加,一次性保守补成
// user_said(0.9,可内化),避免收紧 About you 门槛后真实画像整体消失。
// 幂等:已有 prov 的边不动;进程内只跑一次(initPersona 守卫)。

let legacyMigrationDone = false;

export interface LegacyProfileMigration {
  migrated: number;
}

export function migrateLegacyProfileProvenance(force: boolean = false): LegacyProfileMigration {
  if (legacyMigrationDone && !force) return { migrated: 0 };
  legacyMigrationDone = true;
  const scope: MemoryScope = 'global';
  const g = loadScopeGraph(scope);
  let migrated = 0;
  for (const e of g.edges) {
    if (e.prov || e.invalidAt) continue;
    if (e.src !== PRIMARY_PERSON_ID) continue;
    if (!isKnownRelation(e.relation, 'global')) continue; // 只提升词表内画像关系
    e.prov = 'user_said';
    e.confidence = 0.9;
    migrated++;
  }
  if (migrated > 0) writeGraphForScope(scope, g);
  return { migrated };
}

/** 测试专用:重置遗留迁移的进程内守卫。 */
export function __resetLegacyMigrationForTests(): void {
  legacyMigrationDone = false;
}

// ── R0.5.2 关系名历史回填 ──────────────────────────────────────────────────
//
// 别名归一现在收在 addTriple 里,只对**新写入**生效;图里存量边仍带着
// `cals`/`suports_override`/`prefer` 这类旧写法。这里就地把 active 边的关系名
// 重算一遍。只改 relation 字段——不新建、不删除、不动时间戳语义,因此 active
// 边总数守恒,可随时重复执行(幂等)。

export interface RelationAliasMigration {
  migrated: number;
  renamed: Array<{ from: string; to: string }>;
}

export function migrateRelationAliases(scope: MemoryScope): RelationAliasMigration {
  const g = loadScopeGraph(scope);
  const renamed: Array<{ from: string; to: string }> = [];
  for (const e of g.edges) {
    if (e.invalidAt) continue;
    const next = normalizeRelation(e.relation);
    if (next === e.relation) continue;
    renamed.push({ from: e.relation, to: next });
    e.relation = next;
  }
  if (renamed.length > 0) writeGraphForScope(scope, g);
  return { migrated: renamed.length, renamed };
}

// ── R0.5.4 实体类型确定性回填 ──────────────────────────────────────────────
//
// 分型只走**确定性规则**,不猜:一条边若 (a) 关系语义指向"文件/目录"且
// (b) dst 实体名确实是本仓库路径,才把 dst 标成 FilePath。两个条件缺一不可——
// 只看关系名会把 `implemented_in → src/models` 之外的误标,只看名字形状则等于
// 靠名字猜(设计文档明确反对)。
//
// 只写 type 缺失或为 unknown 的实体;已有类型的绝不覆盖(人工/其它规则优先)。

/** 目标语义是"仓库文件/目录"的关系。 */
const FILE_TARGET_RELATIONS = new Set<string>([
  'implemented_in',
  'tests',
  'tested_in',
  'documented_in',
  'reads',
  'writes',
  'stored_in',
  'configured_by',
]);

/** 文件类实体的类型标记。 */
export const FILE_TYPE = 'FilePath';

export interface EntityTypeMigration {
  typed: number;
}

export function migrateEntityTypes(scope: MemoryScope): EntityTypeMigration {
  const g = loadScopeGraph(scope);
  const byId = new Map(g.entities.map((e) => [e.id, e]));
  const patch = new Map<string, string>();
  for (const e of g.edges) {
    if (e.invalidAt) continue;
    if (!FILE_TARGET_RELATIONS.has(normalizeRelation(e.relation))) continue;
    const dst = byId.get(e.dst);
    if (!dst) continue;
    if (!isRepoSourcePath(dst.name)) continue;
    if (entityType(dst) !== UNKNOWN_TYPE) continue;
    patch.set(dst.id, FILE_TYPE);
  }
  for (const [id, type] of patch) {
    const ent = byId.get(id);
    if (!ent) continue;
    ent.type = type;
    ent.updatedAt = nowIso();
  }
  if (patch.size > 0) writeGraphForScope(scope, g);
  return { typed: patch.size };
}

// R21: 读路径只记脏集，轮末合并；按实际文件隔离 /cd 前后的命中。
const pendingGraphUse = new Map<string, Map<string, string>>();
const graphDay = 86_400_000;
function noteGraphUse(edges: GraphEdge[]): void {
  if (!edges.length || memoryWriteBlockReason()) return;
  const now = nowIso();
  for (const edge of edges) {
    if (edge.invalidAt || (edge.lastUsedAt && edge.lastUsedAt.slice(0, 10) === now.slice(0, 10))) continue;
    const path = graphPathForScope(edge.scope);
    let pending = pendingGraphUse.get(path);
    if (!pending) pendingGraphUse.set(path, (pending = new Map()));
    pending.set(edge.id, now);
  }
}

export function flushGraphUse(): void {
  if (!pendingGraphUse.size || memoryWriteBlockReason()) return;
  for (const scope of ['global', 'project'] as const) {
    const path = graphPathForScope(scope);
    const pending = pendingGraphUse.get(path);
    if (!pending) continue;
    const graph = loadScopeGraph(scope);
    let dirty = false;
    for (const edge of graph.edges) {
      const at = pending.get(edge.id);
      if (!edge.invalidAt && at && (!edge.lastUsedAt || at > edge.lastUsedAt)) {
        edge.lastUsedAt = at;
        dirty = true;
      }
    }
    if (dirty) writeGraphForScope(scope, graph);
    pendingGraphUse.delete(path);
  }
}

// R24: 只处理来源明确、没有用户确认或上游记忆保护的机器事实。
// 同一三元组的事实、出处或证据不同，保留整组供复核，不凭时间/分数裁决真伪。
function compactMachineFacts(graph: GraphFile, now: number, stamp: string): boolean {
  const groups = new Map<string, GraphEdge[]>();
  const degree = new Map<string, number>();
  let count = 0;
  const endpoints = (e: GraphEdge) => (e.src === e.dst ? [e.src] : [e.src, e.dst]);
  for (const edge of graph.edges) {
    if (edge.invalidAt) continue;
    count++;
    for (const id of endpoints(edge)) degree.set(id, (degree.get(id) ?? 0) + 1);
    const key = JSON.stringify([edge.src, edge.relation, edge.dst]);
    const group = groups.get(key);
    if (group) group.push(edge);
    else groups.set(key, [edge]);
  }
  let dirty = false;
  function cool(edge: GraphEdge, reason: string): void {
    edge.cold = 'idle';
    edge.invalidAt = stamp;
    edge.invalidReason = `cold:${reason}`;
    count--;
    for (const id of endpoints(edge)) {
      const next = (degree.get(id) ?? 1) - 1;
      if (next) degree.set(id, next);
      else degree.delete(id);
    }
    dirty = true;
  }
  const candidates: { edge: GraphEdge; last: number }[] = [];
  const full = () => count >= MAX_GRAPH_EDGES || degree.size >= MAX_GRAPH_ENTITIES;
  for (const group of groups.values()) {
    const first = group[0];
    if (endpoints(first).some((id) => id === PRIMARY_PERSON_ID || id === PROJECT_ROOT_ID)) continue;
    if (
      group.some(
        (e) =>
          e.sourceEntry != null ||
          (e.prov !== 'reflection' && e.prov !== 'tool_observed') ||
          e.reusable ||
          e.evidence?.confirmed ||
          e.fact !== first.fact ||
          e.prov !== first.prov ||
          e.sourceSession !== first.sourceSession ||
          e.confidence !== first.confidence ||
          e.evidence?.contradicted !== first.evidence?.contradicted,
      )
    )
      continue;
    if (group.length === 1 && !full()) continue;
    const last = (e: GraphEdge) => Date.parse(e.lastUsedAt ?? e.validAt);
    if (group.some((e) => !Number.isFinite(last(e)) || last(e) > now)) continue;
    // 新近使用的原始边保留，别名边保留原 id、来源及指向存活边的审计原因。
    const keep = group.reduce((a, b) => (last(a) >= last(b) ? a : b));
    for (const edge of group) if (edge !== keep) cool(edge, `duplicate:${keep.id}`);
    if (
      full() &&
      now - last(keep) > DECAY_DAYS * graphDay &&
      (keep.confidence ?? (keep.prov === 'reflection' ? 0.4 : 1)) < 0.5
    ) {
      candidates.push({ edge: keep, last: last(keep) });
    }
  }
  // 仅腾出一个空位。实体已满时，优先选能真实释放端点的叶边，不拆主干。
  if (full()) {
    candidates.sort((a, b) => (a.edge.confidence ?? 0.4) - (b.edge.confidence ?? 0.4) || a.last - b.last);
    for (const { edge } of candidates) {
      if (!full()) break;
      if (degree.size >= MAX_GRAPH_ENTITIES && !endpoints(edge).some((id) => degree.get(id) === 1)) continue;
      cool(edge, 'pressure');
    }
  }
  return dirty;
}

export function governGraph(entries: readonly MemoryEntry[], now: number): void {
  if (memoryWriteBlockReason()) return;
  flushGraphUse();
  const stamp = new Date(now).toISOString();
  for (const scope of ['global', 'project'] as const) {
    const sources = new Map(entries.filter((m) => m.scope === scope).map((m) => [m.id, m]));
    const graph = loadScopeGraph(scope);
    let dirty = false;
    const active = graph.edges.filter((e) => !e.invalidAt);
    const linked = new Set(active.flatMap((e) => [e.src, e.dst]));
    let count = active.length;
    for (const edge of graph.edges) {
      if (
        edge.src === PRIMARY_PERSON_ID ||
        edge.dst === PRIMARY_PERSON_ID ||
        edge.src === PROJECT_ROOT_ID ||
        edge.dst === PROJECT_ROOT_ID ||
        edge.prov === 'user_said' ||
        edge.prov === 'user_confirmed' ||
        (edge.evidence?.confirmed ?? 0) > 0
      )
        continue;
      const source = edge.sourceEntry ? sources.get(edge.sourceEntry) : undefined;
      if (edge.invalidAt) {
        // 手动撤销、被替换的旧事实绝不翻案。
        if (edge.cold !== 'source' || edge.invalidReason !== 'cold:source' || source?.status !== 'active') continue;
        if (
          graph.edges.some(
            (other) =>
              !other.invalidAt && other.src === edge.src && other.relation === edge.relation && other.dst === edge.dst,
          )
        )
          continue;
        const extra = new Set([edge.src, edge.dst].filter((id) => !linked.has(id)));
        if (count >= MAX_GRAPH_EDGES || linked.size + extra.size > MAX_GRAPH_ENTITIES) continue;
        count++;
        linked.add(edge.src).add(edge.dst);
        edge.invalidAt = null;
        delete edge.invalidReason;
        delete edge.cold;
        edge.lastUsedAt = stamp;
        dirty = true;
        continue;
      }
      if (source?.pinned || source?.status === 'active') continue;
      // 没有明确来源状态时只老化机器推断，未知来源的手写事实默认保留。
      if (!source && (edge.sourceEntry || (edge.prov !== 'reflection' && edge.prov !== 'tool_observed'))) continue;
      const last = Date.parse(edge.lastUsedAt ?? edge.validAt);
      const days = source ? DECAY_DAYS : GC_DAYS;
      if (!Number.isFinite(last) || now - last <= days * graphDay) continue;
      edge.cold = source ? 'source' : 'idle';
      edge.invalidAt = stamp;
      edge.invalidReason = `cold:${edge.cold}`;
      dirty = true;
    }
    if (compactMachineFacts(graph, now, stamp) || dirty) writeGraphForScope(scope, graph);
  }
}
