// 内容区「下一步候选」块。
//
// 为什么落在内容区而不是底栏:脚栏已被 plan chip / 审批卡 / 排队行占满,再加一块要重算
// 几何与光标归属;而内容区本来就有一条成熟的「屏幕行 → 动作」路由(plan 行、batch 摘要行、
// 用户气泡)。候选块顺着这条机制走,不新增命中层。
//
// 定位策略:不把「绝对行号」当真相(追加内容、resize 重排、/clear 都会让它漂),
// 而是在点击/重写时**回读当前行文本**做匹配。行号只用来缩小扫描窗口。

import { ui } from './theme.js';

/** 展示所需的最小候选形状(不反向依赖 agent 层类型)。 */
export interface SuggestionView {
  text: string;
  label?: string;
}

export interface SuggestionBlock {
  items: SuggestionView[];
  /** 每行的纯文本(无 ANSI),点击与重写时与缓冲里的行做等值比较。 */
  plain: string[];
  /** 已由 LLM 档补强。 */
  enhanced: boolean;
}

let current: SuggestionBlock | null = null;

/**
 * 候选行被点击时的观察者(只给统计用)。UI 层不反向依赖 agent 层,
 * 谁在听、拿它做什么,都由注册方决定。
 */
let clickObserver: ((index: number, item: SuggestionView) => void) | null = null;

export function setSuggestionClickObserver(fn: ((index: number, item: SuggestionView) => void) | null): void {
  clickObserver = fn;
}

/** 命中一行候选后调用;index 无效(块已过期)时什么也不做。 */
export function reportSuggestionClick(index: number): void {
  const item = current?.items[index];
  if (item) clickObserver?.(index, item);
}

/** 扫描窗口:候选块永远在尾部附近,回看这么多行足够。 */
const SCAN_ROWS = 40;

export function currentSuggestionBlock(): SuggestionBlock | null {
  return current;
}

/** 新一轮开始 / 候选作废。 */
export function resetSuggestionBlock(): void {
  current = null;
}

function clipLabel(text: string, width: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = [...flat];
  return chars.length <= width ? flat : `${chars.slice(0, Math.max(1, width - 1)).join('')}…`;
}

/**
 * 渲染候选块的自洽带色行:每条一行 `1) 短标签` —— 整行即点击区。
 *
 * 不写「下一步」标题行:一串带序号的选项本身就说清了这是「可以接着问这些」,
 * 多一行说明只占屏不添信息(与 work-app 的胶囊条同一口径)。
 */
export function renderSuggestionLines(
  items: readonly SuggestionView[],
  cols: number,
): { lines: string[]; plain: string[] } {
  const width = Math.max(20, cols - 8);
  const lines: string[] = [];
  const plain: string[] = [];
  items.forEach((item, i) => {
    const label = clipLabel(item.label ?? item.text, width);
    const prefix = `${i + 1})`;
    lines.push(`  ${ui.dim}${prefix}${ui.reset} ${ui.accent}${label}${ui.reset}`);
    plain.push(`${prefix} ${label}`);
  });
  return { lines, plain };
}

/** 登记当前块(写完行之后调用)。 */
export function beginSuggestionBlock(items: SuggestionView[], plain: string[], enhanced = false): SuggestionBlock {
  current = { items: [...items], plain: [...plain], enhanced };
  return current;
}

/**
 * 在缓冲尾部找回当前块的起始绝对行索引。
 *
 * 只认「块内各行逐行吻合」这一种匹配:候选块写完之后若又跑了新的一轮、
 * 或终端重排把行合并了,匹配失败即放弃重写 —— 宁可保留先出的规则档,也不要在陌生位置
 * 插删行破坏缓冲。
 */
export function locateSuggestionBlock(
  getLine: (abs: number) => string | null,
  totalRows: number,
  block: SuggestionBlock,
): number | null {
  const from = Math.max(0, totalRows - SCAN_ROWS);
  const last = block.plain.length - 1;
  for (let abs = totalRows - 1 - last; abs >= from; abs--) {
    const first = getLine(abs);
    if (!first || first.trim() !== block.plain[0]) continue;
    let ok = true;
    for (let i = 1; i <= last; i++) {
      const row = getLine(abs + i);
      if (!row || row.trim() !== block.plain[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return abs;
  }
  return null;
}

/** 纯点击命中:把被点行匹配回候选下标(0-based)。 */
export function suggestionIndexAtLine(getLine: (abs: number) => string | null, absLine: number): number | null {
  const block = current;
  if (!block) return null;
  const line = getLine(absLine);
  if (!line) return null;
  const idx = block.plain.indexOf(line.trim());
  return idx >= 0 ? idx : null;
}
