// TUI 侧的「下一步候选」接线:轮末收集本轮事实 → 触发引擎 → 把候选块写进内容区;
// LLM 档结果异步到达时原地重写那一块。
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

export type { SuggestionView };

export interface TurnSuggestionFacts {
  finalText: string | null;
  terminationReason: 'completed' | 'aborted' | 'max_steps';
  editedFiles: string[];
}

let listenerInstalled = false;

/**
 * 本轮开始:丢弃上一轮的失败记录与候选块,并作废可能还在飞的推荐请求。
 * 不作废的话,上一轮的候选会在新一轮回复中途落到屏幕上(内容对不上)。
 */
export function beginTurnSuggestions(): void {
  resetFailedCommands();
  resetSuggestionBlock();
  cancelSuggestions();
}

/** 把候选块追加到内容区尾部(它属于这一轮的转录内容,不与上面任何行做插删)。 */
function writeBlock(items: SuggestionView[], enhanced: boolean): void {
  const { lines, plain } = renderSuggestionLines(items, layout.getGeo().cols, enhanced);
  layout.contentWrite(`${lines.join('\n')}\n`);
  beginSuggestionBlock(items, plain, enhanced);
}

/** 异步到达:只有在候选块还在、且视口没被滚走时才原地重写。 */
function installListenerOnce(): void {
  if (listenerInstalled) return;
  listenerInstalled = true;
  setSuggestionListener((outcome: SuggestionOutcome) => {
    const previous = currentSuggestionBlock();
    if (!previous) return;
    if (layout.isScrolled()) return;
    const abs = locateSuggestionBlock(layout.lineTextAt, layout.totalRows(), previous);
    if (abs === null) return;
    layout.contentDeleteFrom(abs, previous.plain.length);
    const { lines, plain } = renderSuggestionLines(outcome.items, layout.getGeo().cols, true);
    if (abs > 0) layout.contentInsertAfter(abs - 1, lines, false);
    else lines.forEach((line) => layout.contentWrite(`${line}\n`));
    beginSuggestionBlock(outcome.items, plain, true);
    // 插删行会走 repaintViewport：INPUT 态它把光标留在内容区续写位，
    // 不补一次输入区重画，用户会以为输入框的光标消失了。
    layout.repaint();
  });
}

/**
 * 轮末入口:先出规则档(0 token,立刻可见),再让引擎在后台补强。
 * 返回是否真的写出了候选块。
 */
export function offerNextSteps(userText: string, history: ChatMessage[], facts: TurnSuggestionFacts): boolean {
  installListenerOnce();
  const outcome = kickoffSuggestions({
    history,
    activeTools: contextState.activeTools,
    finalText: facts.finalText,
    userText,
    terminationReason: facts.terminationReason,
    editedFiles: facts.editedFiles,
    failedCommands: drainFailedCommands(),
    openPlanSteps: readOpenPlanSteps(),
  });
  if (!outcome || outcome.items.length === 0) return false;
  writeBlock(outcome.items, outcome.tier !== 'rules');
  return true;
}
