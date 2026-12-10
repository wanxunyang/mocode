// 「下一步」候选的采纳统计。
//
// 只做一件事:把 offered / clicked / adopted 三种事件按行追加到
// `<workspace>/.mocode/suggestions.jsonl`。不做聚合、不看板、不上报。
//
// 为什么 adoption 不靠客户端上报:下一条用户输入到达时,只要它包含候选原文,
// 就证明用户确实把这条建议发出去了。TUI 与桌面端都在「下一轮开始」时把 prompt
// 交给这里(桌面端走 host 进程,与产生候选的是同一个进程),所以两边都不需要
// 额外的 IPC 或渲染层埋点。
//
// 为什么 clicked 只在 TUI 记:候选行点击发生在界面层。TUI 与候选同进程,一次
// 回调就能记下;桌面端要为此加 IPC + 主进程写盘,收益不抵复杂度 —— 桌面端只记
// offered / adopted 已经够算采纳率。
//
// 为什么是叶子模块(只 import node:fs / node:path):统计是旁路,任何失败都必须
// 静默吞掉 —— 候选上屏、用户发送、模型调用都不该因为写日志失败受影响。

import fs from 'node:fs';
import path from 'node:path';

/** 产生候选的界面:'tui' = 终端 REPL;'app' = 桌面端(host 进程)。 */
export type SuggestionSurface = 'tui' | 'app';
export type SuggestionEvent = 'offered' | 'clicked' | 'adopted';

/** JSONL 的一行。字段按事件取舍:offered 带 texts/count,clicked/adopted 带 index/text。 */
export interface SuggestionStatLine {
  /** ISO 时间戳(写入时刻)。 */
  ts: string;
  surface: SuggestionSurface;
  event: SuggestionEvent;
  sessionId?: string;
  /** 实际请求形态(prefix 复用档 / tail 摘要档),只有 offered 有。 */
  tier?: string;
  /** 本轮给出的候选条数(offered)。 */
  count?: number;
  /** 候选下标,0-based(clicked / adopted)。 */
  index?: number;
  /** 被点 / 被采纳的那条候选原文(clicked / adopted)。 */
  text?: string;
  /** 本轮全部候选原文(offered)。留下它才能事后判断「没被点的那些是不是废话」。 */
  texts?: string[];
  /** adopted:发送文本与候选原文一字不差 = true;用户在候选基础上改过 = false。 */
  verbatim?: boolean;
}

/**
 * 路径覆盖(仅测试用)。传 '' 表示整条统计关闭 —— 现有测试会真的调
 * kickoffSuggestions,不关掉就会往仓库自己的 .mocode/ 里写脏数据。
 */
let statsPathOverride: string | undefined;

export function __setSuggestionStatsPath(p: string | undefined): void {
  statsPathOverride = p;
}

/** 统计文件路径;null = 关闭。cwd 跟随工作区(/cd 会 chdir)。 */
export function suggestionStatsPath(cwd: string = process.cwd()): string | null {
  if (statsPathOverride !== undefined) return statsPathOverride === '' ? null : statsPathOverride;
  return path.join(cwd, '.mocode', 'suggestions.jsonl');
}

/** 追加一行。best-effort:mkdir 失败、只读目录、磁盘满一律静默。 */
export function appendSuggestionStat(line: SuggestionStatLine, cwd?: string): void {
  try {
    const file = suggestionStatsPath(cwd);
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(line)}\n`, 'utf8');
  } catch {
    // 旁路统计:失败不冒泡。
  }
}

interface OfferedBatch {
  surface: SuggestionSurface;
  sessionId?: string;
  texts: string[];
}

/**
 * 最近一批候选。只留一份 —— 上一批在下一条用户输入到达时就结算完了,
 * 多留反而会把「点了旧的又用新的」记到错的批次上。
 */
let lastOffered: OfferedBatch | null = null;

export function __resetSuggestionTelemetryForTests(): void {
  lastOffered = null;
}

export function recordSuggestionOffered(params: {
  surface: SuggestionSurface;
  texts: readonly string[];
  tier: string;
  sessionId?: string;
  cwd?: string;
}): void {
  if (params.texts.length === 0) return;
  const texts = [...params.texts];
  lastOffered = { surface: params.surface, sessionId: params.sessionId, texts };
  appendSuggestionStat(
    {
      ts: new Date().toISOString(),
      surface: params.surface,
      event: 'offered',
      sessionId: params.sessionId,
      tier: params.tier,
      count: texts.length,
      texts,
    },
    params.cwd,
  );
}

/** TUI 候选行被点击(只填输入框,不发)。 */
export function recordSuggestionClick(index: number, cwd?: string): void {
  const batch = lastOffered;
  const text = batch?.texts[index];
  if (!batch || !text) return;
  appendSuggestionStat(
    {
      ts: new Date().toISOString(),
      surface: batch.surface,
      event: 'clicked',
      sessionId: batch.sessionId,
      index,
      text,
    },
    cwd,
  );
}

/** 折叠空白:用户可能只改了换行/缩进。 */
function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * 用户输入是否用上了这条候选。
 *
 * 正向:输入里包含候选原文(用户补了上下文)。
 * 反向:输入是候选的一部分(用户删了尾巴),但要够长才认 —— 否则一句「1」
 * 会把任何含「1」的候选都算成采纳。
 */
function matches(sent: string, target: string): boolean {
  if (!target) return false;
  if (sent.includes(target)) return true;
  return sent.length >= 8 && sent.length * 2 >= target.length && target.includes(sent);
}

/**
 * 下一轮开始时结算最近一批候选:命中就记 adopted,没命中就丢弃。
 *
 * 无论命中与否都清空批次 —— 一次「点了但没发」或「重新打了别的」之后,
 * 旧候选不该再有机会被算成采纳。
 */
export function resolveSuggestionAdoption(userText: string, cwd?: string): void {
  const batch = lastOffered;
  if (!batch) return;
  lastOffered = null;
  const sent = normalize(userText);
  if (!sent) return;
  const index = batch.texts.findIndex((text) => matches(sent, normalize(text)));
  if (index < 0) return;
  const text = batch.texts[index]!;
  appendSuggestionStat(
    {
      ts: new Date().toISOString(),
      surface: batch.surface,
      event: 'adopted',
      sessionId: batch.sessionId,
      index,
      text,
      verbatim: sent === normalize(text),
    },
    cwd,
  );
}
