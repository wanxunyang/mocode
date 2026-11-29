// adoption-feedback.ts —— 把「采纳裁决」回流成 GC 的排序信号。
//
// 为什么需要它:R19 落了采纳账本(每次投递 + 模型的 adopted/not_applicable/unclear 裁决),
// 但**写入与淘汰路径从不读 verdict**。实测真实库 2862 次投递只 400 次被裁决,其中
// `work-app-path-menu-absolute-paths` 被投递 276 次、判「不适用」44 次、采纳 0 次,
// 照样按「最近投递」活得很好;而 active 已占 `MAX_ACTIVE` 封顶的 81%。
// 观测闭环少了一半:知道自己送错了,却没有任何动作因此改变。
//
// 为什么必须是**叶子模块**(只 import node:fs / node:path,不 import store/adoption):
// `adoption.ts` 已经 `import { touchEntryDelivery } from './store.js'`,而 `store.ts` 要
// 反向引入本模块拿低效集合。一旦这里再 import 那两个,运行时依赖就成环,
// Node ESM 下表现是「初始化到一半拿到 undefined 导出」而不是干净报错。
// 所以账本直接用 readFileSync 读——账本格式本身是稳定的 JSONL,不是内部实现细节。
//
// 为什么只在**封顶淘汰**时生效(不参与衰减、不改索引、不改排序权重):
// `not_applicable` 说的是「这一轮用不上这条」,不是「这条是错的」。一条关于 Windows
// 打包的坑,在 20 个不相关的会话里都会被判不适用,但它依然是对的、而且下次真打包时
// 正是要它。所以它只能当**平票时的次序**:必须淘汰时,先把历史上反复被判不适用的排在
// 前面;而 `adopted>0` 会自动把它移出集合(下次统计自然翻案),不需要任何清理。

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** 判为「不适用」的最少次数。1–2 次抖动太常见(任务刚好换了方向),不足以断定低效。 */
const NOT_APPLICABLE_MIN = 3;
/**
 * 最少送达次数。缺这一条会把「只投了一次、恰好那次无关」的条目直接判成低效 ——
 * 样本量为 1 的结论不是结论,而它对一条新记忆的代价是永久排在淘汰队首。
 */
const DELIVERED_MIN = 3;
/** 采纳次数上限:只要有过一次 adopted 就永久出局,直到它再次被统计(等价于自动翻案)。 */
const ADOPTED_MAX = 0;

export interface AdoptionFeedbackStats {
  /** 被判为低效的条目数。 */
  entries: number;
  /** 这些条目合计被投递的次数。 */
  delivered: number;
  /** 这些条目合计被判「不适用」的次数。 */
  notApplicable: number;
  /** 这些条目合计被采纳的次数(按当前判据恒为 0,留作观测/回归用)。 */
  adopted: number;
}

export interface LowValueFeedback {
  ids: Set<string>;
  stats: AdoptionFeedbackStats;
}

const EMPTY: LowValueFeedback = { ids: new Set(), stats: { entries: 0, delivered: 0, notApplicable: 0, adopted: 0 } };

/** 单条记忆的账本摘要。 */
export interface AdoptionTally {
  delivered: number;
  notApplicable: number;
  adopted: number;
}

interface LedgerSnapshot {
  key: string;
  /** 全部 memoryId 的明细(不只是低效那批):R1.5.4 要用「投递多」当补 trigger 的驱动信号。 */
  tally: Map<string, AdoptionTally>;
  lowValue: LowValueFeedback;
}

let cache: LedgerSnapshot | null = null;

function ledgerPath(cwd?: string): string {
  return path.join(cwd ?? process.cwd(), '.mocode', 'memory-adoption.jsonl');
}

/**
 * 缓存键 = 路径 + mtime + 大小。
 *
 * 为什么不只按 mtime:`gcMemories` 在启动、轮末、反思三处都会调,真实账本 1.7 MB、
 * 7800+ 行,每次重扫是纯浪费;而同一毫秒内追加(测试里常见)会让 mtime 不变,
 * 加上 size 才能区分「同毫秒又写了几行」。
 */
function cacheKeyOf(file: string): string | null {
  try {
    const st = statSync(file);
    return `${file}|${st.mtimeMs}|${st.size}`;
  } catch {
    return null;
  }
}

/** 清缓存。共享进程里 chdir 换工作区后必须清,否则读到上一个工作区的账本。 */
export function __resetAdoptionFeedbackCacheForTests(): void {
  cache = null;
}

/** 从账本累计每个 memoryId 的投递/不适用/采纳次数。坏行一律跳过,绝不抛。 */
function tallyLedger(raw: string): Map<string, AdoptionTally> {
  const out = new Map<string, AdoptionTally>();
  const bump = (id: string, field: keyof AdoptionTally, n = 1): void => {
    let t = out.get(id);
    if (!t) {
      t = { delivered: 0, notApplicable: 0, adopted: 0 };
      out.set(id, t);
    }
    t[field] += n;
  };
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e: {
      memoryId?: unknown;
      kind?: unknown;
      verdict?: unknown;
    };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue; // 单行损坏不该让 GC 的排序失效
    }
    if (!e || typeof e.memoryId !== 'string' || !e.memoryId) continue;
    // suppressed 行是聚合计数(带 count),与「模型裁决」无关,刻意不计。
    if (e.kind === 'delivered') bump(e.memoryId, 'delivered');
    else if (e.kind === 'evaluated') {
      if (e.verdict === 'not_applicable') bump(e.memoryId, 'notApplicable');
      else if (e.verdict === 'adopted') bump(e.memoryId, 'adopted');
    }
  }
  return out;
}

/**
 * 读账本,给出「历史上反复被判不适用、且从未被采纳」的条目集合。
 *
 * 文件缺失/损坏/无读权限 → 空集合与全零(GC 的排序退回原样,功能不受影响)。
 */
export function loadLowValueFeedback(cwd?: string): LowValueFeedback {
  return loadLedger(cwd).lowValue;
}

/**
 * 全量账本明细(memoryId → 投递/不适用/采纳次数)。
 *
 * R1.5.4 用它当「补 trigger」的驱动信号:一个条件式条目如果被反复投递却始终没有
 * trigger,说明它确实在某个场景反复出现、只是当初没把场景写下来——这正是事后补
 * trigger 的最佳证据。只读、与 GC 共用同一份缓存,不再多扫一遍 1.7 MB 账本。
 */
export function loadAdoptionTally(cwd?: string): Map<string, AdoptionTally> {
  return loadLedger(cwd).tally;
}

function loadLedger(cwd?: string): LedgerSnapshot {
  const file = ledgerPath(cwd);
  const key = cacheKeyOf(file);
  if (key === null) {
    // 文件不存在时也要缓存判定:GC 每次启动都会问一遍,反复 stat 不存在路径没必要。
    const value: LedgerSnapshot = { key: `missing|${file}`, tally: new Map(), lowValue: EMPTY };
    cache = value;
    return value;
  }
  if (cache?.key === key) return cache;

  let raw: string;
  try {
    if (!existsSync(file)) return cache ?? { key, tally: new Map(), lowValue: EMPTY };
    raw = readFileSync(file, 'utf8');
  } catch {
    return cache ?? { key, tally: new Map(), lowValue: EMPTY };
  }

  const tally = tallyLedger(raw);
  const ids = new Set<string>();
  const stats: AdoptionFeedbackStats = { entries: 0, delivered: 0, notApplicable: 0, adopted: 0 };
  for (const [id, t] of tally) {
    if (t.notApplicable < NOT_APPLICABLE_MIN) continue;
    if (t.adopted > ADOPTED_MAX) continue;
    if (t.delivered < DELIVERED_MIN) continue;
    ids.add(id);
    stats.delivered += t.delivered;
    stats.notApplicable += t.notApplicable;
    stats.adopted += t.adopted;
  }
  stats.entries = ids.size;

  cache = { key, tally, lowValue: { ids, stats } };
  return cache;
}
