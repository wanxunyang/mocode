// TUI 侧的「下一步候选」接线：轮末收集事实，由 LLM 判断是否值得建议。
// 只有模型返回有效候选时才写内容区；没有规则占位块，也没有候选替换动画。
//
// 为什么重写要「回读行文本」而不是记绝对行号:候选块写完之后,用户可能又发了一轮、
// 终端也可能重排。行号会漂,行文本不会 —— 定位失败就保留规则档,不冒险插删。

import type { ChatMessage } from '../llm/index.js';
import * as layout from '../ui/layout.js';
import { contextState } from '../session/index.js';
import {
  beginSuggestionBlock,
  currentSuggestionBlock,
  locateSuggestionBlock,
  renderSuggestionLines,
  resetSuggestionBlock,
  setSuggestionClickObserver,
  type SuggestionView,
} from '../ui/suggestions-block.js';
import {
  cancelSuggestions,
  kickoffSuggestions,
  setSuggestionListener,
  type SuggestionOutcome,
} from '../agent/suggestions/index.js';
import { drainFailedCommands, resetFailedCommands } from '../agent/suggestions/failures.js';
import { readOpenPlanSteps } from '../agent/suggestions/plan.js';
import {
  recordSuggestionClick,
  recordSuggestionOffered,
  resolveSuggestionAdoption,
} from '../agent/suggestions/telemetry.js';

export type { SuggestionView };

export interface TurnSuggestionFacts {
  finalText: string | null;
  terminationReason: 'completed' | 'aborted' | 'max_steps' | 'stalled';
  editedFiles: string[];
}

let listenerInstalled = false;
/** 本轮会话 id,只给统计行用(没有也不影响事件本身)。 */
let statSessionId: string | undefined;

/**
 * 本轮开始:先结算上一批候选有没有被采纳,再丢弃失败记录与候选块,
 * 并作废可能还在飞的推荐请求。
 * 不作废的话,上一轮的候选会在新一轮回复中途落到屏幕上(内容对不上)。
 */
export function beginTurnSuggestions(userText = '', sessionId?: string): void {
  // 结算必须在 resetSuggestionBlock 之前:点击记录依赖的批次还在。
  resolveSuggestionAdoption(userText, undefined, sessionId);
  statSessionId = sessionId;
  resetFailedCommands();
  resetSuggestionBlock();
  cancelSuggestions();
}

/** 把候选块追加到内容区尾部(它属于这一轮的转录内容,不与上面任何行做插删)。 */
function writeBlock(items: SuggestionView[], enhanced: boolean): void {
  const { lines, plain } = renderSuggestionLines(items, layout.getGeo().cols);
  layout.contentWrite(`${lines.join('\n')}\n`);
  beginSuggestionBlock(items, plain, enhanced);
}

/** LLM 候选到达：首次写入；若已有块则原地重写，但视口被滚走时不打扰用户。 */
function installListenerOnce(): void {
  if (listenerInstalled) return;
  listenerInstalled = true;
  // 点击只填输入框不发送,但「点了哪一条」在这里就能确定,不必等下一轮。
  setSuggestionClickObserver((index) => recordSuggestionClick(index));
  setSuggestionListener((outcome: SuggestionOutcome) => {
    if (outcome.items.length > 0) {
      recordSuggestionOffered({
        surface: 'tui',
        texts: outcome.items.map((item) => item.text),
        tier: outcome.tier,
        sessionId: statSessionId,
      });
    }
    const previous = currentSuggestionBlock();
    if (!previous) {
      if (outcome.items.length > 0) writeBlock(outcome.items, true);
      return;
    }
    if (layout.isScrolled()) return;
    const abs = locateSuggestionBlock(layout.lineTextAt, layout.totalRows(), previous);
    if (abs === null) return;
    layout.contentDeleteFrom(abs, previous.plain.length);
    const { lines, plain } = renderSuggestionLines(outcome.items, layout.getGeo().cols);
    if (abs > 0) layout.contentInsertAfter(abs - 1, lines, false);
    else lines.forEach((line) => layout.contentWrite(`${line}\n`));
    beginSuggestionBlock(outcome.items, plain, true);
    // 插删行会走 repaintViewport：INPUT 态它把光标留在内容区续写位，
    // 不补一次输入区重画，用户会以为输入框的光标消失了。
    layout.repaint();
  });
}

/** 轮末入口：交给 LLM 后台判断；空结果或失败都不产生候选块。 */
export function offerNextSteps(userText: string, history: ChatMessage[], facts: TurnSuggestionFacts): void {
  installListenerOnce();
  void kickoffSuggestions({
    sessionId: statSessionId,
    history,
    activeTools: contextState.activeTools,
    finalText: facts.finalText,
    userText,
    terminationReason: facts.terminationReason,
    editedFiles: facts.editedFiles,
    failedCommands: drainFailedCommands(),
    openPlanSteps: readOpenPlanSteps(),
  });
}
