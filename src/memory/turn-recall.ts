// turn-recall.ts —— 每轮静默召回(R18):按本轮用户问题把相关旧记忆送进 ephemeral 段。
//
// 为什么需要它:记忆有两条投递路径,此前都覆盖不到「这一轮问的这个话题」——
//   ① 启动注入:buildMemoryIndexSection 只在 history[0] 出现一次,整场会话不刷新;
//   ② R17 尾注:只播「本会话内新增/变更」的条目,回答的是"刚学了什么",不是"这轮该想起什么";
//   ③ R3 前摄:只在**工具调用**那一刻按参数命中 trigger,而 40 条 active 里只有 13 条有 trigger。
// 于是用户问一个和旧记忆高度相关的问题时,模型只能靠自己去 memory_search —— 实测这条路
// 走不通(上线很久后 searches 仍是个位数)。这里补上第三条:问题进来就先静默取一次。
//
// 为什么走 ephemeral 尾部而不是重建 history[0]:重建 history[0] 会让整段对话的 KV 前缀
// 缓存每轮失效(每轮按全价重算 prompt)。附在末尾则前缀逐字节不变,与 sessionStateText /
// memoryTail 同一手法。
//
// 四条硬约束(全部为"宁少勿多"服务):
//  - ≤3 条、单条 body ≤300 字符:真实库索引段已 6010 字符,每轮再灌正文会失控;
//  - 走 R15.5 的「证据词元命中数 ≥2」下限:BM25 只要有一个 token 重合就返回,
//    没有下限时无关问题也会被"召回"一堆东西——那正是模型学会无视记忆的开始;
//  - 不 bump recallCount:静默注入 ≠ 模型采用。而索引 policy 把 `recallCount>=1` 当作
//    「近期活跃」永久展示,静默注入过的条目会被永久钉在索引顶部,反而让「真的被主动
//    检索过」这个信号失去意义。计数另走 turnRecallCounters(只作观测),而「本会话已
//    投递过」另走 firedBySession —— 两件事都与 recallCount 无关,不要混成一条。
//  - 同一会话同一条最多注入两次(MAX_PER_SESSION):实测真实账本里单会话对同一条重复
//    投递上千次,91 个条目里 top10 吃掉近半投递量而采纳率只有 13%。重复注入不增加信息
//    量、只稀释注意力,所以按会话限次;被挡掉的那次记 `already_fired` 抑制仍可观测。
//    取 2 而不是 1:会话中段真的再聊到同一个知识点是常见情形,只给一次会让它永久沉默;
//    而 1143 次 → 2 次已把写放大与注意力稀释都降到不可观测。
//    去重必须在 limit 截断之前完成,否则被挡掉的条目白占名额。
//
// 叶子依赖:只依赖 store(读)、text-search(纯函数)、anchor(读时判定)、session/state(会话身份)。
// 开关与排除集由调用方传入,本模块不读 config —— 与 store.ts / tail.ts 的既有约定一致。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getCurrentSessionId } from '../session/state.js';
import { buildMemorySearchIndex } from './search-index.js';
import {
  canSearchSemantically,
  entrySemanticDocuments,
  hybridMemoryIds,
  MEMORY_SEMANTIC_TURN_MS,
} from './semantic-search.js';
import { evaluateAnchors } from './anchor.js';
import { recordMemoryDelivery, recordMemorySuppression } from './adoption.js';
import { loadAll, type MemoryEntry } from './store.js';

/**
 * 每轮静默召回开关。默认开启,可用 MOCODE_MEMORY_TURN_RECALL=0/false/off/no 关闭。
 *
 * 与 R3 的 MOCODE_MEMORY_PROACTIVE 各自独立:两者都是 push 通道,但判据完全不同
 * (一个看本轮问题,一个看工具参数),用户可能只想留其中一条。
 */
export function isTurnRecallEnabled(): boolean {
  const raw = process.env.MOCODE_MEMORY_TURN_RECALL;
  if (raw === undefined) return true;
  return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
}

/** 每轮最多送几条。3 与 R17 尾注、R2.4 锚点回注同口径。 */
const MAX_TURN_RECALL = 3;
/** 单条 body 截断。只留「结论 + 一条理由」,砍掉长表格与代码块。 */
const MAX_RECALL_BODY_CHARS = 300;
/**
 * 查询侧最短长度。低于此值不检索:短查询(「好」「改」)没有证据词元,
 * 下限会退化成不过滤,把整库当结果返回。
 */
const MIN_QUERY_CHARS = 4;
/**
 * 同一会话内同一条记忆最多注入几次。
 *
 * 取 2 的两个理由:
 *  - 下界:病态的重复形态是单会话对同一条投递 **1143** 次(top10 条目吃掉近半投递量、
 *    采纳率仅 13%)。把上限压到个位数就把注意力稀释与写放大都消除了。
 *  - 上界:只给 1 次会让「会话中段又真的聊到同一知识点」永久沉默,而那正是 R18 要支援的
 *    场景。2 次既保留一次复议,又不至于变成噪声源。要反复查同一件事请用 `memory_search`。
 */
const MAX_PER_SESSION = 2;
/**
 * 最多跟踪几个会话的已投递计数表。
 *
 * host(stdio)在同一个进程里可能并发跑多个会话,单桶会在会话交替时互相清空;
 * 按 sessionId 分桶 + LRU 既避免串味,也避免常驻进程无限增长。
 */
const MAX_TRACKED_SESSIONS = 3;

export interface TurnRecallOptions {
  /** 由调用方判定(enabled 与 isMemoryEnabled() 求与),本模块不读 config。 */
  enabled?: boolean;
  limit?: number;
  /**
   * R17 尾注实际展示的条目 id。被尾注上限省略的条目仍可召回。
   */
  excludeIds?: ReadonlySet<string>;
}

/**
 * 会话 id → (条目 id → 本会话已注入次数)。`''` 表示无会话身份(单进程一次性运行时)。
 * 用计数而不是 Set,是因为上限 `MAX_PER_SESSION` 是个可调的旋钮;设为 1 时等价于 Set。
 */
const firedBySession = new Map<string, Map<string, number>>();

function sessionKey(): string {
  return getCurrentSessionId() ?? '';
}

/** 取(或建)某会话的已投递计数表,维持 LRU 上限。 */
function firedIdsFor(key: string): Map<string, number> {
  const existing = firedBySession.get(key);
  if (existing) {
    // 命中即刷新:被丢掉的是最久没用过的那一桶。
    firedBySession.delete(key);
    firedBySession.set(key, existing);
    return existing;
  }
  const created = new Map<string, number>();
  firedBySession.set(key, created);
  while (firedBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = firedBySession.keys().next().value;
    if (oldest === undefined) break;
    firedBySession.delete(oldest);
  }
  return created;
}

/**
 * 生成「可能与本轮相关」的记忆段。无命中 / 开关关闭 / 查询过短 → 空串(零注入)。
 *
 * 与 `searchEntries` 的关键差异:纯读。不改 recallCount,不写任何文件。
 */
function prepareTurnRecall(query: string, opts: TurnRecallOptions) {
  if (opts.enabled === false) return undefined;
  const q = (query ?? '').trim();
  if (q.length < MIN_QUERY_CHARS) return undefined;

  const pool = loadAll().filter(
    (e) => e.status === 'active' && e.type !== 'episode' && !(opts.excludeIds?.has(e.id) ?? false),
  );
  if (pool.length === 0) return undefined;

  // 计「检索过」而不是「命中过」:否则 turns === hits 恒成立,分母失去意义。
  // 真正想知道的是"每轮召回到底有多少轮能拿东西",所以两者必须分开计。
  countTurn();

  const index = buildMemorySearchIndex(pool);
  const limit = Math.max(1, Math.min(opts.limit ?? MAX_TURN_RECALL, MAX_TURN_RECALL));
  // 取**全量**排序而不是首 limit 条:会话级去重必须在截断之前完成,否则被挡掉的条目
  // 白占名额,本轮实际注入数会凭空少于 limit。相关性下限已在索引内部生效,
  // 所以这里不会把无关条目带进排序。
  const ranking = index.search(q, pool.length).map(({ id }) => id);
  return { pool, limit, q, ranking };
}

/**
 * 会话级去重 + 截断:返回本轮真正要渲染的 id。
 *
 * 被挡掉的候选记 `already_fired` 抑制——它走 adoption 的内存聚合,同
 * (session, memoryId, channel, reason) 只留一行计数,不会按轮次膨胀。
 */
function pickForSession(prepared: { limit: number; ranking: string[] }, ids: string[] = prepared.ranking): string[] {
  const fired = firedIdsFor(sessionKey());
  const picked: string[] = [];
  for (const id of ids) {
    if (picked.length >= prepared.limit) break;
    if ((fired.get(id) ?? 0) >= MAX_PER_SESSION) {
      recordMemorySuppression(id, 'turn_recall', 'already_fired');
      continue;
    }
    picked.push(id);
  }
  return picked;
}

function renderTurnRecall(pool: MemoryEntry[], ids: string[], hybrid: boolean): string {
  const byId = new Map(pool.map((e) => [e.id, e]));
  const hits = ids.flatMap((id) => byId.get(id) ?? []);
  if (hits.length === 0) return '';

  countHits(hits.length);
  // 只有真送出的才算「本会话已投递」:被下限/无关查询挡掉的条目不该被永久静音。
  const fired = firedIdsFor(sessionKey());
  for (const entry of hits) {
    fired.set(entry.id, (fired.get(entry.id) ?? 0) + 1);
    recordMemoryDelivery(entry.id, 'turn_recall');
  }
  const lines = hits.map(formatEntry);
  return [
    '## Possibly relevant memory (recalled for this turn)',
    `Retrieved by ${hybrid ? 'keyword and semantic matching' : 'keyword match'} against the current question, not by your own request — open the full body with memory op=search(id) when you act on one. If an entry contradicts what the code now says, the code wins.`,
    ...lines,
  ].join('\n');
}

export function buildTurnRecallSection(query: string, opts: TurnRecallOptions = {}): string {
  const prepared = prepareTurnRecall(query, opts);
  if (!prepared) return '';
  return renderTurnRecall(prepared.pool, pickForSession(prepared), false);
}

export async function buildHybridTurnRecallSection(query: string, opts: TurnRecallOptions = {}): Promise<string> {
  const prepared = prepareTurnRecall(query, opts);
  if (!prepared) return '';
  const { pool, limit, q, ranking } = prepared;
  const key = q.toLowerCase();
  const exact = pool.some((entry) => [entry.id, entry.name].some((value) => value.toLowerCase() === key));
  if (!canSearchSemantically(q, exact)) return renderTurnRecall(pool, pickForSession(prepared), false);
  const ids = await hybridMemoryIds(ranking, entrySemanticDocuments(pool), q, limit, MEMORY_SEMANTIC_TURN_MS);
  // 标签必须算在**去重之前**:去重也会让 picked 与 ranking 不同,那是会话冷却的结果,
  // 不是语义通道的贡献,拿它当 flag 会把纯关键词结果误标成混合检索。
  const hybrid = ids.some((id, index) => id !== ranking[index]);
  // 语义通道可能把本会话已投递过的条目重新排到前列,同样要过去重闸。
  return renderTurnRecall(pool, pickForSession(prepared, ids), hybrid);
}

/** 单条渲染。stale 打标沿用 R2/R14 的口径:两类失效对模型的要求不同。 */
function formatEntry(e: MemoryEntry): string {
  const tags: string[] = [];
  if (e.pinned) tags.push('pinned');
  const anchorState = evaluateAnchors(e.anchors);
  if (anchorState.stale) tags.push('STALE-CODE');
  const suffix = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
  const body = (e.body ?? '').replace(/\s+/g, ' ').trim();
  const clipped = body.length > MAX_RECALL_BODY_CHARS ? `${body.slice(0, MAX_RECALL_BODY_CHARS)}…` : body;
  const head = `- [${e.type}] ${e.id}: ${e.name} — ${e.summary}${suffix}`;
  return clipped ? `${head}\n  ${clipped}` : head;
}

// ── 观测(R4.1 同型:内存累计 + 轮末落盘)────────────────────────────────────

export interface TurnRecallCounters {
  /** 发生检索的轮数(查询足够长、库非空)。 */
  turns: number;
  /** 其中真送出条目的轮数。 */
  hits: number;
  /** 累计送出的条目数。 */
  entries: number;
  updatedAt: string | null;
}

const EMPTY_COUNTERS: TurnRecallCounters = { turns: 0, hits: 0, entries: 0, updatedAt: null };
let counters: TurnRecallCounters | null = null;

/**
 * 读既有统计文件。缺文件/损坏/字段非法一律当零,**绝不抛**。
 *
 * 为什么必须读回:这些数字是跨进程累计的趋势指标。只写不读时每次启动都从 0 覆盖,
 * 线上文件长期停在两轮,于是「每轮召回到底跑没跑」彻底不可见——这正是修复前的实况。
 * 与 proactive.ts 的 readCountersFile 同型(那边一开始就是这么做的)。
 */
function readCountersFile(): TurnRecallCounters {
  try {
    const p = statsPath();
    if (!existsSync(p)) return { ...EMPTY_COUNTERS };
    const o = JSON.parse(readFileSync(p, 'utf8')) as Partial<TurnRecallCounters>;
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    return {
      turns: num(o.turns),
      hits: num(o.hits),
      entries: num(o.entries),
      updatedAt: typeof o.updatedAt === 'string' ? o.updatedAt : null,
    };
  } catch {
    return { ...EMPTY_COUNTERS }; // 损坏不该让召回通道挂掉
  }
}

function countTurn(): void {
  counters ??= readCountersFile();
  counters.turns += 1;
}

/** 与 countTurn 分开:同一轮不能既在"检索过"又在"命中过"里各加一次 turns。 */
function countHits(entryCount: number): void {
  counters ??= readCountersFile();
  counters.hits += 1;
  counters.entries += entryCount;
}

/** 只读快照(供 /memory health 展示)。首次访问懒加载既有文件,跨进程累计。 */
export function turnRecallCounters(): TurnRecallCounters {
  counters ??= readCountersFile();
  return { ...counters };
}

function statsPath(): string {
  return path.join(process.cwd(), '.mocode', 'memory-turn-recall-stats.json');
}

/** 落盘。与 flushProactiveStats 同一时机调用;失败静默。 */
export function flushTurnRecallStats(): void {
  if (!counters) return; // 从未检索过 → 无新数据,零 IO
  const snapshot = { ...counters, updatedAt: new Date().toISOString() };
  try {
    const p = statsPath();
    mkdirSync(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp';
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf8');
    renameSync(tmp, p);
    counters = snapshot;
  } catch {
    // 静默:埋点不可写不影响功能
  }
}

/** 仅供测试:清掉内存计数与已投递集合,避免共享进程里上一个用例的状态串味。 */
export function __resetTurnRecallForTests(): void {
  counters = null;
  firedBySession.clear();
}
