/**
 * 「开场第一句」的唯一维护点（纯函数，无 IO）。
 *
 * 一个机制、两种描述：
 *   initial  —— 每个用户轮的第一步（step 0）。用户刚发来需求，要先知道「你要先看/改什么」。
 *   steering —— 运行中收到一批引导之后的下一步。用户刚补了一句话，要先知道「这条被接住了、
 *               影响的是哪一点」。
 *
 * 为什么合成一处：两段的骨架完全相同（一句可见的话 + 之后静默 + 不许重来），只有「这一句
 * 该说什么」不同。分成两段独立文案时，历史上漂移过两次——一次是 initial 被改写成条件句，
 * 开场白整体消失（859b974）；一次是 steering 沿用同一句式却语义不同。单点维护 + 共用骨架
 * 之后，改一边不会在另一边留下同义不同调的重复规则。
 *
 * 与相邻段的分工（改文案时别把职责挪过去）：
 *   本段              —— 管「必须开口，且这一句要说清什么」
 *   Silent work       —— 管 step>0 期间可以开什么口（闭集）
 *   Output discipline —— 管开口时多胖（常驻）
 *
 * 刻意**不写任何示范句子**：任何具体例句都会被模型当成模板复读，用户明确否决过（2026-11-25）。
 * 这里只规定「必须说」「要说清哪几点」「不许说什么」，措辞交给模型。
 */
import type { OpeningMode } from './opening-mode.js';

/** 两个 mode 共用的收尾：说完就闭嘴，这是全段的落点。 */
const QUIET_TAG = 'After that sentence, work silently.';

/**
 * initial：本轮的「我要先做什么」。
 * 无条件祈使——不能退回「只在需要时」，那会让开场白在简单任务上彻底消失。
 */
function initialOpening(): string {
  return [
    '## Opening analysis',
    'Before your first tool call in every user-facing turn, you MUST output exactly one short visible sentence ' +
      'telling the user what you will check or change first and what it will help you establish.',
    'Use plain language and put the sentence first in the SAME assistant response as the tool calls. ' +
      'If no tools are needed, answer directly.',
    'Before choosing tools, identify the requested deliverables and what would establish completion. ' +
      'Reuse valid results. Choose the first action that directly advances delivery or rules out the most unnecessary work; ' +
      'skip orientation searches and do not list candidate methods. If blocked by an unknown that could change your next action, ' +
      'use the shortest lookup that resolves it. For a focused change, read the owning code and only concrete dependencies, ' +
      'and edit as soon as the target and effect are clear. Do not survey the repository by default. ' +
      'Multiple requested artifacts for one logical change remain one focused change; their number does not justify broader exploration. ' +
      'Broaden the scope solely in response to a concrete dependency that changes the implementation. ' +
      'A focused change needs no new plan. If the task already warrants a new plan and `plan_update` is available, ' +
      'make it your first tool call.',
    QUIET_TAG,
  ].join(' ');
}

/**
 * steering：这批补充的「我接住了什么、它动了哪一点」。
 *
 * 三点是硬要求：①必须说（沉默等于用户不知道有没有被采纳）；②要具体到受影响的点
 * （做法/范围/约束/输出形式），空确认不合格；③说完继续原任务，不许因为来了补充就重启。
 */
function steeringOpening(): string {
  return [
    '## Steering opening',
    'The user sent an update while you were working. Every response that follows such a batch MUST begin ' +
      "with one short visible sentence in the user's language that, in your own words, confirms you received the update, " +
      'shows how you understand its intent, and explains what it changes in the current work.',
    'Before writing that sentence, reassess the update against the original request, the work already completed, and the current ' +
      'execution state. Make clear which prior analysis, changes, or results remain valid, which need reconsideration, and how ' +
      'you will adjust next; do not claim certainty when the impact is still unknown.',
    'If the update changes nothing you were about to do, say that plainly and state that the current approach remains unchanged.',
    'State it in your own words; no fixed wording is expected. Do not answer with a bare acknowledgement, mechanically repeat the ' +
      'user, or restate the whole plan. Keep this visible opening to that one sentence.',
    'Then continue from the work already completed, preserving valid results and correcting or abandoning only what no longer fits; ' +
      'do not restart the task without a reason because an update arrived. If the update asks you to pause, stop, or answer directly, ' +
      'follow that new instruction instead. If the update needs no tools, answer it directly instead.',
    QUIET_TAG,
  ].join(' ');
}

/**
 * 拼出开场段。undefined 表示本步不需要开场（既不是首步，也不是收到补充后的那一步）。
 */
export function buildOpeningSection(mode: OpeningMode | undefined): string {
  if (mode === 'initial') return initialOpening();
  if (mode === 'steering') return steeringOpening();
  return '';
}
