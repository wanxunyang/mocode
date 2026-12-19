// health.ts —— R4.1 记忆健康快照。
//
// 存在的理由:在此之前,"记忆到底有没有用"只能靠手感。文档 §2.1 早就写着
// 「先有尺子再造家具」,但尺子一直是缺的 —— R3 前摄、R6 情节、R11 巩固都实现完了,
// 却没有任何一个数字能回答"它在真实使用中命中过吗"。
//
// 只做**汇总**,不做采集:
//  - 条目/锚点/派生来自 `store.ts` 的读时判定(不新增埋点,零写放大);
//  - 检索来自 `recall-stats.ts`(已有);
//  - 前摄来自 `proactive.ts` 的计数器(R4.1 新增,内存累计 + 退出落盘);
//  - 画像来自 `persona.ts` 的两张清单。
//
// 叶子依赖:只读 memory 模块内部状态与 node 标准库,不依赖 config/agent/repl。
// 开关由调用方判定后经 `enabled` 传入(同 store.ts 的既有约定),这样 health 本身
// 可测试、也不会在"记忆已关闭"时偷偷建文件。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  loadAll,
  loadAnchorStaleMap,
  loadStalenessMap,
  wantsTrigger,
  type MemoryScope,
  type MemoryType,
} from './store.js';
import { readRecallStats } from './recall-stats.js';
import { proactiveCounters } from './proactive.js';
import { adoptionEvents, adoptionStats, type AdoptionEvent, type AdoptionStats } from './adoption.js';
import { loadPendingCandidates } from './pending.js';
import { loadLowValueFeedback } from './adoption-feedback.js';
import { consolidationSkipStats } from './consolidate-skips.js';
import { listInternalizedProfile, listProfileCandidates } from './persona.js';
import { graphStats, type GraphStructureStats } from './graph.js';
import { MAX_ACTIVE } from '../tools/constants.js';

/** 快照结构版本。字段增删时自增,让读旧文件的人能立刻发现口径变了。 */
export const MEMORY_HEALTH_SCHEMA_VERSION = 7;

export interface MemoryHealth {
  schemaVersion: number;
  generatedAt: string;
  entries: {
    total: number;
    active: number;
    archived: number;
    superseded: number;
    byType: Partial<Record<MemoryType, number>>;
    byScope: Partial<Record<MemoryScope, number>>;
    /** active 条目占 `MAX_ACTIVE` 封顶的比例,提前预警"要挤出去了"。 */
    activeCapUsage: number;
  };
  /**
   * trigger 覆盖率。分母只算**建议带 trigger 的类型**(pitfall/decision/feedback),
   * 而不是全部条目 —— `fact`/`reference` 是纯陈述,没有 trigger 是正常的,
   * 把它们算进分母会让覆盖率永远停在低位,看起来像"通道坏了"。
   */
  trigger: { required: number; withTrigger: number; coverage: number };
  /**
   * R2 锚点失效情况。
   *
   * `stale` 与 `missing` 必须分开：两者要求的动作相反。前者是「内容跟写入时不一样了」,
   * 该做的是核对代码、必要时改记忆;后者是「文件已经不在了」,大多是文件搬家/改名,
   * 该做的是重新锚定,而不是怀疑这条记忆错了。合成一个 staleRate 会把
   * 「3 条记忆因为测试文件搬去 tests/agent/ 而报 missing」误读成「记忆大面积过期」——
   * 实测真实库 16 条已锚里 10 条报警,其中 4 条就是这么来的。
   */
  anchors: {
    anchored: number;
    /** 内容已变（含符号片段已变）的条目数。 */
    stale: number;
    staleRate: number;
    /** 文件/符号已不存在（多为搬家）的条目数。 */
    missing: number;
    missingRate: number;
    /**
     * R7.1 按种类计数。**恒为 `file:N` 是最常见的形态**,但把 dir/url 单独列出来
     * 才看得出泛化通道到底有没有被用上——否则"0 条已锚"与"全是 file 锚点"
     * 在只有一个总数时长得一样。
     */
    byKind: Record<'file' | 'dir' | 'url', number>;
  };
  /** R14 派生失效情况。恒为 0 有两种含义(没有派生条目 / 源都没失效),要连 anchored 一起看。 */
  derived: { total: number; stale: number; staleRate: number };
  /** R6/R11 情节:产出量与巩固量。consolidated 长期为 0 说明 R11 没真跑起来。 */
  episodes: { active: number; consolidated: number; consolidationRate: number };
  retrieval: {
    searches: number;
    graphHits: number;
    /** 图谱段命中率(有命中 / 搜索次数)。 */
    graphHitRate: number;
    lastSearchedAt: string | null;
    /** 从未被召回过的 active 条目数 —— "只写不读"的直接度量。 */
    neverRecalled: number;
  };
  proactive: {
    toolCalls: number;
    injections: number;
    triggerHits: number;
    anchorHits: number;
    staleAnchorHits: number;
    distinctEntries: number;
    /** 注入次数 / 可匹配工具调用次数。过低说明 trigger 或索引有问题。 */
    injectRate: number;
    /** 锚点注入里已失效的比例。高 = 锚点噪音大,该考虑降权或重写锚点。 */
    staleAnchorRate: number;
  };
  profile: { internalized: number; candidates: number };
  /** R19:送达不等于采纳；pending 表示尚未搭载反思/压缩调用裁决。 */
  adoption: AdoptionStats;
  /**
   * R19 回流:采纳裁决如何影响封顶淘汰。
   *
   * 为什么必须单独可见:`adoption` 只告诉你「判了多少次不适用」,回答不了「这些结论有没有
   * 真的改变留存」。真实库里 15 条 active 条目属于「判不适用≥3 且从未采纳」,
   * 如果没有任何地方显示这个数字,回流就成了又一条「装了但不亮」的通道。
   * 全零有两种含义(账本里没有这类条目 / 账本读不到),和 compaction 一样要说清。
   */
  adoptionFeedback: { lowValue: number; delivered: number; notApplicable: number; adopted: number };
  /**
   * R13 压缩→记忆交接队列。
   *
   * 三个数字缺一不可，因为它们分别回答三个不同的问题：
   *  - `pending` 为 0 既可能是「压缩没产出候选」也可能是「产出后已被反思消费完」，
   *    只看文件大小会把后者误读成前者（真实踩过：mocode 库 0 字节被当成通道没通电，
   *    而 .mocode/memory-pending.jsonl 为空恰恰是 trimPendingCandidates 写入的结果）；
   *  - `oldestAt/ageHours` 才是「积压」的信号：候选是给未来会话的原料，压了一整天还没被
   *    裁决就等于丢了（队列上限 40 条会挤掉旧的）。
   */
  compaction: { pending: number; oldestAt: string | null; ageHours: number };
  /**
   * R11.5 巩固空转。`episodes.consolidationRate` 只回答「有没有巩固成果」,
   * 回答不了「花了多少次调用去换」——真实情况就是 20 次请求全部 `跳过 1` 而该指标一直是 0,
   * 于是没人能分辨「通道没通电」与「问了 20 次模型都说凑巧」。
   *
   * `asked/skipped/mutedHits` 三者缺一不可:asked 是成本,skipped/asked 是空转率,
   * mutedHits 才是止血措施生效的证据(省下的请求数)。
   */
  consolidation: {
    asked: number;
    skipped: number;
    /** 跳过 / 问过。1.0 = 一次都没换来巩固成果。 */
    skipRate: number;
    muted: number;
    mutedHits: number;
    lastReason: string | null;
  };
  /**
   * 知识图谱的结构健康(实体消解与主干锚定的度量)。
   *
   * 为什么放进健康快照：孤立点在图上是**刻意保留**的信号,所以"碎片化"既不能在渲染层
   * 隐藏,也不能只靠肉眼从图上发现。这里给出数字,配合 `memory_graph stats` 一起看。
   */
  graph?: GraphStructureStats & {
    entities: number;
    edgesActive: number;
    duplicateIds: number;
    projectSpine?: { anchored: number; entities: number };
  };
  /** 人可读的观测提示(按严重性排序,最多 6 条)。空数组 = 没有值得说的异常。 */
  warnings: string[];
}

function rate(num: number, den: number): number {
  if (den <= 0) return 0;
  // 保留三位小数:这个文件会被 diff 比较,浮点评比点好看。
  return Math.round((num / den) * 1000) / 1000;
}

/**
 * 图谱结构块。读失败(文件损坏/权限)只让这一块缺失,不能让整份健康快照失败——
 * 健康报告本身是可观测性产物,它挂掉就等于又回到"看不见"。
 */
function readGraphStructure(): MemoryHealth['graph'] {
  try {
    const s = graphStats();
    return {
      entities: s.entities,
      edgesActive: s.edgesActive,
      duplicateIds: s.duplicateIds,
      projectSpine: s.projectSpine,
      ...s.structure,
    };
  } catch {
    return undefined;
  }
}

/** 汇总一份快照。纯读,不写盘、不改任何条目。 */
export function buildMemoryHealth(): MemoryHealth {
  const all = loadAll();
  const active = all.filter((e) => e.status === 'active');

  const byType: Partial<Record<MemoryType, number>> = {};
  const byScope: Partial<Record<MemoryScope, number>> = {};
  for (const e of active) {
    byType[e.type] = (byType[e.type] ?? 0) + 1;
    byScope[e.scope] = (byScope[e.scope] ?? 0) + 1;
  }

  // trigger 覆盖:分母只含建议带 trigger 的类型(理由见 MemoryHealth.trigger)
  const triggerRequired = active.filter((e) => e.type !== 'episode' && wantsTrigger(e.type));
  const withTrigger = triggerRequired.filter((e) => !!e.trigger?.trim());

  const staleness = loadStalenessMap(all);
  const anchorStale = loadAnchorStaleMap(all);
  const derivedEntries = active.filter((e) => (e.derivedFrom?.length ?? 0) > 0);
  const anchorEntries = active.filter((e) => (e.anchors?.length ?? 0) > 0);

  // R7.1:按 kind 计数。逐锚点统计而不是逐条目——一条记忆可以同时锚定文件与目录,
  // 只数条目会把「多用了一种锚点」这一事实抹掉。
  const anchorByKind: Record<'file' | 'dir' | 'url', number> = { file: 0, dir: 0, url: 0 };
  for (const e of active) {
    for (const a of e.anchors ?? []) anchorByKind[a.kind ?? 'file'] += 1;
  }

  const episodes = active.filter((e) => e.type === 'episode');
  const consolidated = episodes.filter((e) => !!e.derivedInto);

  const recall = readRecallStats();
  const pc = proactiveCounters();
  const adoption = adoptionStats();
  // stats 里那个 `entries` 与 MemoryHealth 的 `entries` 同名,落到快照时改名 `lowValue`
  // ——快照顶层已经有一个 entries 块,同名会让人以为是同一件事。
  const feedbackStats = loadLowValueFeedback().stats;
  const adoptionFeedback = {
    lowValue: feedbackStats.entries,
    delivered: feedbackStats.delivered,
    notApplicable: feedbackStats.notApplicable,
    adopted: feedbackStats.adopted,
  };
  // R13:候选队列只在记忆开启时才存在；读失败/不存在 → 0 条(与 load 的静默容错一致)。
  const pendingCandidates = loadPendingCandidates();
  const oldestPendingAt = pendingCandidates.reduce<string | null>((oldest, c) => {
    const at = typeof c.at === 'string' ? c.at : '';
    if (!at) return oldest;
    return oldest === null || at < oldest ? at : oldest;
  }, null);
  const oldestMs = oldestPendingAt ? Date.parse(oldestPendingAt) : NaN;
  const pendingAgeHours = Number.isFinite(oldestMs)
    ? Math.max(0, Math.round(((Date.now() - oldestMs) / 3600000) * 10) / 10)
    : 0;
  const consolidationSkips = consolidationSkipStats();

  let internalized = 0;
  let candidates = 0;
  try {
    internalized = listInternalizedProfile().length;
    candidates = listProfileCandidates().length;
  } catch {
    // 图谱读失败只是少两项画像数字,不该让整个快照失败
  }

  const health: MemoryHealth = {
    schemaVersion: MEMORY_HEALTH_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    entries: {
      total: all.length,
      active: active.length,
      archived: all.filter((e) => e.status === 'archived').length,
      superseded: all.filter((e) => e.status === 'superseded').length,
      byType,
      byScope,
      activeCapUsage: rate(active.filter((e) => e.type !== 'episode').length, MAX_ACTIVE),
    },
    trigger: {
      required: triggerRequired.length,
      withTrigger: withTrigger.length,
      coverage: rate(withTrigger.length, triggerRequired.length),
    },
    anchors: {
      anchored: anchorEntries.length,
      // 两个数不互斥:一条条目可以同时有内容变的锚点与已消失的锚点。
      // 刻意不合成一个数——「去核对代码」与「去重新锚定」是两种完全不同的动作。
      stale: anchorEntries.filter((e) => anchorStale.get(e.id)?.changed.length).length,
      staleRate: rate(anchorEntries.filter((e) => anchorStale.get(e.id)?.changed.length).length, anchorEntries.length),
      missing: anchorEntries.filter((e) => anchorStale.get(e.id)?.missing.length).length,
      missingRate: rate(
        anchorEntries.filter((e) => anchorStale.get(e.id)?.missing.length).length,
        anchorEntries.length,
      ),
      byKind: anchorByKind,
    },
    derived: {
      total: derivedEntries.length,
      stale: derivedEntries.filter((e) => staleness.get(e.id)?.stale).length,
      staleRate: rate(derivedEntries.filter((e) => staleness.get(e.id)?.stale).length, derivedEntries.length),
    },
    episodes: {
      active: episodes.length,
      consolidated: consolidated.length,
      consolidationRate: rate(consolidated.length, episodes.length),
    },
    retrieval: {
      searches: recall.searches,
      graphHits: recall.graphHits,
      graphHitRate: rate(recall.graphHits, recall.searches),
      lastSearchedAt: recall.lastSearchedAt,
      neverRecalled: active.filter((e) => e.type !== 'episode' && e.recallCount === 0).length,
    },
    proactive: {
      ...pc,
      injectRate: rate(pc.injections, pc.toolCalls),
      staleAnchorRate: rate(pc.staleAnchorHits, pc.anchorHits),
    },
    profile: { internalized, candidates },
    adoption,
    adoptionFeedback,
    compaction: {
      pending: pendingCandidates.length,
      oldestAt: oldestPendingAt,
      ageHours: pendingAgeHours,
    },
    consolidation: {
      asked: consolidationSkips.asked,
      skipped: consolidationSkips.skipped,
      skipRate: rate(consolidationSkips.skipped, consolidationSkips.asked),
      muted: consolidationSkips.muted,
      mutedHits: consolidationSkips.mutedHits,
      lastReason: consolidationSkips.lastReason,
    },
    graph: readGraphStructure(),
    warnings: [],
  };

  health.warnings = collectWarnings(health);
  return health;
}

/**
 * 把"数字异常"翻译成人话。
 *
 * 为什么值得写:纯数字文件没人看。每条 warning 都指向一个**可执行**的动作,
 * 而不是复述指标本身 —— 否则它只是把同一组数字换个说法。
 */
function collectWarnings(h: MemoryHealth): string[] {
  const out: string[] = [];
  if (h.retrieval.searches === 0 && h.entries.active > 0) {
    out.push('memory 检索从未被调用:记忆只写不读,pull 侧优化全部无效,优先看 push(R3/R3.6)是否命中');
  }
  if (h.trigger.required >= 5 && h.trigger.coverage < 0.5) {
    out.push(
      `trigger 覆盖率仅 ${Math.round(h.trigger.coverage * 100)}%(${h.trigger.withTrigger}/${h.trigger.required}),前摄索引会命中不到东西`,
    );
  }
  if (h.proactive.toolCalls >= 50 && h.proactive.injections === 0) {
    out.push(`前摄 ${h.proactive.toolCalls} 次可匹配调用零注入:检查 trigger 用词是否与真实任务文本重合`);
  }
  if (h.proactive.staleAnchorRate > 0.3 && h.proactive.anchorHits >= 5) {
    out.push(
      `锚点注入里 ${Math.round(h.proactive.staleAnchorRate * 100)}% 已失效:考虑加固符号片段或降低 stale 注入优先级`,
    );
  }
  if (h.episodes.active >= 6 && h.episodes.consolidated === 0) {
    out.push(`已有 ${h.episodes.active} 条情节但零巩固:检查 R11 分组阈值是否过严,或巩固任务是否被开关关掉`);
  }
  if (h.entries.activeCapUsage > 0.8) {
    // 补一句「其中多少条是历史零采纳条目」:只报封顶占用率时,用户无法判断
    // 下一轮淘汰会不会真按「送了几十次都没用过」这条判据走。
    const lowValue = h.adoptionFeedback?.lowValue ?? 0;
    out.push(
      `active 已占封顶 ${Math.round(h.entries.activeCapUsage * 100)}%:即将开始淘汰低召回条目` +
        (lowValue > 0 ? `(其中 ${lowValue} 条属于历史零采纳,会排在淘汰队首)` : ''),
    );
  }
  if (h.derived.total > 0 && h.derived.staleRate > 0.5) {
    out.push(`派生条目 ${Math.round(h.derived.staleRate * 100)}% 已因源失效待复核:需要一轮反思去重写结论`);
  }
  if (h.adoption.pending >= 12) {
    out.push(
      `本会话已有 ${h.adoption.pending} 条送达记忆尚未评估:运行 /reflect 或等待下一次压缩以复用既有模型调用裁决`,
    );
  }
  // R2:missing 必须单独告警。它是「文件搬家」而不是「记忆过期」,混进 staleRate 会误导
  // (实测真实库 4 条 missing 里 3 条是 tests/agent-core.test.ts → tests/agent/agent-core.test.ts)。
  if (h.anchors.missing >= 3) {
    out.push(
      `${h.anchors.missing} 条记忆的锚点文件已不存在(多为文件搬家):用 /memory anchor review 或 /memory anchor relocate 重定位,不要当成记忆过期删掉`,
    );
  }
  if (h.anchors.anchored >= 6 && h.anchors.staleRate >= 0.4) {
    // R2.8:动作要能被执行。此前只说「核对代码后 update」,终端里没有任何入口能清掉
    // STALE-CODE,于是 80% 的锚点长期亮着——标记一旦永远亮着就会被无视。
    out.push(
      `已锚定条目里 ${Math.round(h.anchors.staleRate * 100)}% 内容已变:核对后跑 /memory anchor review 逐个确认,否则会被当现状读`,
    );
  }
  // R14:派生通道零产出时必须说清「不是坏了,是没人往里写」——否则每次看健康报告
  // 都要重新推导一遍,而它唯一的自动生产者就是 R11 巩固。
  if (h.derived.total === 0 && h.consolidation.asked > 0) {
    out.push(
      `派生条目为 0:唯一自动生产者是情节巩固(已问 ${h.consolidation.asked} 次、成 ${h.episodes.consolidated} 条),R14 的读时判定链路本身完整`,
    );
  }
  // R13:队列积压与「没通电」是两件相反的事，告警要把方向说清。
  // 只按条数告警会漏掉最坏形态：两三条候选晾了一整天，条数不够但原料已失效。
  // R11.5:巩固空转。与上面那条「零巩固」告警不重复:那条说的是结果,这条说的是代价。
  // 阈值放在 6 次:一次巩固最多两组请求,两轮自动触发就到 4 次,6 次已足以确认是系统性无效。
  if (h.consolidation.asked >= 6 && h.consolidation.skipped === h.consolidation.asked) {
    out.push(
      `巩固已问 ${h.consolidation.asked} 次全被判「只是凑巧」(${h.consolidation.muted} 组停问):` +
        `最近理由:${h.consolidation.lastReason ?? '未记录'}`,
    );
  }
  if (h.compaction.pending >= 10 || (h.compaction.pending > 0 && h.compaction.ageHours >= 24)) {
    out.push(
      `压缩候选已积压 ${h.compaction.pending} 条(最旧 ${h.compaction.ageHours}h):运行 /reflect 让既有反思调用裁决，否则队列上限会把旧的挤掉`,
    );
  }
  return out.slice(0, 6);
}

function healthPath(): string {
  return path.join(process.cwd(), '.mocode', 'memory-health.json');
}

/**
 * 写快照。`enabled=false` 时不落盘(关闭记忆就不该留下任何记忆文件,R8.5 同一口径)。
 * 原子写(tmp+rename),失败静默:健康快照是可观测性产物,绝不能拖垮主流程。
 */
export function writeMemoryHealth(enabled: boolean = true): MemoryHealth | null {
  if (!enabled) return null;
  let health: MemoryHealth;
  try {
    health = buildMemoryHealth();
  } catch {
    return null;
  }
  try {
    const p = healthPath();
    mkdirSync(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp';
    writeFileSync(tmp, JSON.stringify(health, null, 2) + '\n', 'utf8');
    renameSync(tmp, p);
  } catch {
    // 静默:观测失败不影响功能
  }
  return health;
}

/** 读回既有快照(供 `/memory health --last` 之类场景);缺失/损坏返 null。 */
export function readMemoryHealth(): MemoryHealth | null {
  try {
    const p = healthPath();
    if (!existsSync(p)) return null;
    const o = JSON.parse(readFileSync(p, 'utf8')) as MemoryHealth;
    return o && typeof o === 'object' ? o : null;
  } catch {
    return null;
  }
}

const pct = (v: number): string => `${Math.round(v * 100)}%`;

// R26: 只在查看健康报告时读取项目明细。按送达日期分组，跨窗口的裁决归还原送达；
// 不把已归档汇总摊回日期，也不把未评估当作无关。快照协议和后台采集路径保持不变。
function adoptionTrends(generatedAt: string): string[] {
  const end = Date.parse(generatedAt);
  if (!Number.isFinite(end)) return [];
  const windows = [7, 30, 90].map((days) => ({ days, delivered: 0, adopted: 0, irrelevant: 0, unclear: 0 }));
  const deliveries = new Map<string, { at: number; event: AdoptionEvent }>();
  const judgments = new Map<string, { at: number; event: AdoptionEvent }>();
  const day = 86_400_000;
  for (const event of adoptionEvents(undefined, Infinity)) {
    if (event.kind === 'suppressed') continue;
    const at = Date.parse(event.at);
    if (!Number.isFinite(at) || at > end || at <= end - 90 * day) continue;
    if (event.kind === 'delivered') deliveries.set(event.id, { at, event });
    else if (event.deliveryId && at >= (judgments.get(event.deliveryId)?.at ?? -Infinity)) {
      judgments.set(event.deliveryId, { at, event });
    }
  }
  if (!deliveries.size) return ['项目采纳趋势:近 90 天无可用送达明细'];
  for (const [id, { at, event }] of deliveries) {
    const judgment = judgments.get(id);
    for (const w of windows) {
      if (at <= end - w.days * day) continue;
      w.delivered++;
      if (!judgment || judgment.at < at || judgment.event.memoryId !== event.memoryId) continue;
      if (judgment.event.verdict === 'adopted') w.adopted++;
      if (judgment.event.verdict === 'not_applicable') w.irrelevant++;
      if (judgment.event.verdict === 'unclear') w.unclear++;
    }
  }
  return [
    '项目采纳趋势（仅存量明细，按送达时间；采纳率和无关率以已评估为分母）:',
    ...windows.map((w) => {
      const prefix = `近 ${w.days} 天`;
      if (!w.delivered) return `${prefix}:无送达明细`;
      const evaluated = w.adopted + w.irrelevant + w.unclear;
      const sample = `${prefix}:已评估 ${evaluated}/${w.delivered}`;
      if (!evaluated) return `${sample} · 暂无裁决`;
      return `${sample} · 采纳 ${pct(w.adopted / evaluated)} · 无关 ${pct(w.irrelevant / evaluated)} · 不明 ${w.unclear}`;
    }),
  ];
}

/** 供 `/memory health` 渲染的多行文本(无 UI 依赖,命令层自己上色)。 */
export function formatMemoryHealth(h: MemoryHealth = buildMemoryHealth()): string[] {
  const lines: string[] = [];
  // 生成时间放首行:这份 JSON 是**覆盖写**的单点快照,不是历史趋势。
  // 拿它判断现状前必须先看有多旧——实测踩过:磁盘上是 11-02 的快照,retrieval.searches 仍为 0、
  // warning 还写着「memory_search 从未被调用」,而 11-03 的 recall-stats 已经是 4 次。
  // `/memory health` 是现场重算的,所以命令输出里这个时间恒为当下;只有直接读文件时才有意义。
  lines.push(`快照:${h.generatedAt}`);
  lines.push(
    `条目:active ${h.entries.active} / total ${h.entries.total}` +
      `(archived ${h.entries.archived}${h.entries.superseded ? `, superseded ${h.entries.superseded}` : ''})` +
      ` · 封顶占用 ${pct(h.entries.activeCapUsage)}`,
  );
  const types = Object.entries(h.entries.byType)
    .map(([t, n]) => `${t} ${n}`)
    .join('  ');
  if (types) lines.push(`按类:${types}`);
  lines.push(`trigger 覆盖:${h.trigger.withTrigger}/${h.trigger.required}(${pct(h.trigger.coverage)})`);
  lines.push(
    `锚点:${h.anchors.anchored} 条已锚 · 内容变 ${h.anchors.stale}(${pct(h.anchors.staleRate)})` +
      ` · 文件缺失 ${h.anchors.missing ?? 0}(${pct(h.anchors.missingRate ?? 0)})` +
      `  |  派生:${h.derived.total} 条 · 待复核 ${h.derived.stale}(${pct(h.derived.staleRate)})`,
  );
  lines.push(
    `情节:active ${h.episodes.active} · 已巩固 ${h.episodes.consolidated}(${pct(h.episodes.consolidationRate)})`,
  );
  lines.push(
    `检索:memory op=search ${h.retrieval.searches} 次 · 图谱命中 ${h.retrieval.graphHits}(${pct(h.retrieval.graphHitRate)})` +
      ` · 从未被召回的 active ${h.retrieval.neverRecalled} 条`,
  );
  lines.push(
    `前摄:可匹配调用 ${h.proactive.toolCalls} · 注入 ${h.proactive.injections}(${pct(h.proactive.injectRate)})` +
      ` · trigger ${h.proactive.triggerHits} / 锚点 ${h.proactive.anchorHits}(其中失效 ${h.proactive.staleAnchorHits},${pct(h.proactive.staleAnchorRate)})`,
  );
  lines.push(`画像:内化 ${h.profile.internalized} · 候选 ${h.profile.candidates}`);
  // R13:0 条也照常输出 —— 「队列空」本身就是要观测的状态，藏起来就又回到
  // 「看不见 = 不知道通没通电」。有积压时补上最旧时长。
  // 兼容旧快照:这份 JSON 是覆盖写的单点文件，磁盘上可能还是 schemaVersion 2 的旧结构，
  // 缺 compaction 时按 0 条渲染而不是抛 TypeError(渲染函数不该因为快照旧了而崩)。
  const compaction = h.compaction ?? { pending: 0, oldestAt: null, ageHours: 0 };
  lines.push(
    `压缩候选:待裁决 ${compaction.pending}` +
      (compaction.pending > 0 ? ` · 最旧 ${compaction.ageHours}h(${compaction.oldestAt})` : ''),
  );
  // R11.5:asked 为 0 时说明「还没问过」,不显示 0% 空转率——
  // 没数据与有数据但结果为零是两件不同的事,渲染上必须能区分。
  // 同样兼容旧快照(缺 consolidation 时按零值渲染)。
  const consolidation = h.consolidation ?? {
    asked: 0,
    skipped: 0,
    skipRate: 0,
    muted: 0,
    mutedHits: 0,
    lastReason: null,
  };
  lines.push(
    `巩固:问过 ${consolidation.asked} 次 · 跳过 ${consolidation.skipped}(${pct(consolidation.skipRate)})` +
      ` · 停问 ${consolidation.muted} 组(省 ${consolidation.mutedHits} 次)` +
      (consolidation.lastReason ? ` | 最近理由:${consolidation.lastReason}` : ''),
  );
  lines.push(
    `采纳:送达 ${h.adoption.delivered} · 已评估 ${h.adoption.evaluated}(采纳 ${h.adoption.adopted} / 无关 ${h.adoption.notApplicable} / 不明 ${h.adoption.unclear})` +
      ` · 本会话待评估 ${h.adoption.pending}` +
      // stranded 单列并注明「不会再降」:它与 pending 长得像,要求的动作却完全相反。
      (h.adoption.stranded ? ` · 已结束会话滞留 ${h.adoption.stranded}(只能等 90 天归档)` : '') +
      ` · 已抑制 ${h.adoption.suppressed}`,
  );
  lines.push(...adoptionTrends(h.generatedAt));
  // R19 回流:0 也照常输出(同 compaction 的理由——「没见过这类条目」本身是要观测的状态)。
  // 兼容旧快照:缺 adoptionFeedback 时按零值渲染,不让渲染函数因快照旧了而崩。
  const feedback = h.adoptionFeedback ?? { lowValue: 0, delivered: 0, notApplicable: 0, adopted: 0 };
  lines.push(
    `采纳回流:低效 ${feedback.lowValue} 条` +
      (feedback.lowValue > 0
        ? `(合计投递 ${feedback.delivered} 次 · 判不适用 ${feedback.notApplicable} 次 · 采纳 ${feedback.adopted} 次;封顶时优先淘汰)`
        : '(无「判不适用≥3 且从未采纳」的条目)'),
  );
  // 图谱结构：孤立点在图上是刻意保留的信号，所以碎片化只能在写入侧减少、在这里被看见。
  // 旧快照没有这一块（schemaVersion < 6），缺了就不渲染，不给一半数字。
  if (h.graph) {
    lines.push(
      `图谱:实体 ${h.graph.entities} · active 边 ${h.graph.edgesActive} · 连通块 ${h.graph.components}` +
        ` · 最大块 ${h.graph.largestComponent}(${pct(h.graph.largestComponentRatio)})` +
        ` · 孤立点 ${h.graph.isolatedEntities} · 纯孤岛边 ${h.graph.orphanEdges}` +
        (h.graph.projectSpine ? ` · 项目主干 ${h.graph.projectSpine.anchored}/${h.graph.projectSpine.entities}` : '') +
        (h.graph.duplicateIds ? ` · 跨 scope 同 id 副本 ${h.graph.duplicateIds}` : ''),
    );
  }
  for (const w of h.warnings) lines.push(`⚠ ${w}`);
  return lines;
}
