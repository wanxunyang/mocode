// 读 notes.md 里活跃 `## Plan:` 段的未完成步骤。
//
// 为什么单独放这里而不是复用 `repl/status-bar.ts` 的 readPlanFromNotes:
// 那个函数依赖 TUI 布局栈(整条 toolbar/plan chip 链路),host(桌面端)不该为了
// 一段文本把 UI 拉进进程;而且它还会按 `settledPlanFingerprint` 抑制"已结算"的计划,
// 而候选推荐恰恰要看见「还没做完的那一步」。

import fs from 'node:fs';
import { getNotesFilePath, planStepLabel } from '../../session/notes.js';

export interface OpenPlanStep {
  no: number;
  label: string;
}

const STEP_RE = /^\s*-\s*\[([ xX])\]\s*(\d+)\.\s*(.*)$/;

/** 未完成(含进行中)的步骤,按顺序;无活跃 plan / 读不到文件 → 空数组。 */
export function readOpenPlanSteps(): OpenPlanStep[] {
  const p = getNotesFilePath();
  if (!p) return [];
  let text: string;
  try {
    text = fs.readFileSync(p, 'utf8').replace(/\r\n?/g, '\n');
  } catch {
    return [];
  }
  const lines = text.split('\n');
  const start = lines.findIndex((line) => /^## Plan:\s*.+$/.test(line));
  if (start < 0) return [];
  const endOffset = lines.slice(start + 1).findIndex((line) => /^##\s/.test(line));
  const end = endOffset < 0 ? lines.length : start + 1 + endOffset;
  const out: OpenPlanStep[] = [];
  for (const line of lines.slice(start + 1, end)) {
    const m = line.match(STEP_RE);
    if (!m) continue;
    if (m[1]!.toLowerCase() === 'x') continue;
    const label = planStepLabel(m[3] ?? '');
    if (!label) continue;
    out.push({ no: Number(m[2]), label });
  }
  return out;
}
