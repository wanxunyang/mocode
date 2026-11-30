// 主 agent:runAgentCore + TUI 渲染 hooks 的薄封装。
// 循环逻辑(流式 chat → 工具分组执行 → 回灌 / abort 还原 / maybeCompact)全部在 core.ts,
// 本文件只负责把展示副作用(layout.contentWrite / Spinner / diff / 回滚轮次)注入为 AgentHooks。
// 行为与重构前的单文件 runAgent 完全一致——这是安全重构,实跑回归验证。

import type { ChatMessage, ChatUsage, ToolCallRef } from '../llm/index.js';
import { ui } from '../ui/theme.js';
import { Spinner } from '../ui/spinner.js';
import { summarizeToolCall, summarizeToolResult, truncateDisplay, fmtElapsed, fmtCompactTokens } from '../ui/render.js';
import { renderFileChange, renderMultiFileChange } from '../ui/diff.js';
import * as layout from '../ui/layout.js';
import * as batch from '../ui/batch.js';
import { config, isMemoryEnabled } from '../config/index.js';
import { isMutationTool, type AgentHooks, type AgentRunResult, type ContentPart } from './core.js';
import { createRuntime, defaultRuntime, Runtime } from '../runtime/index.js';
import { createPetHooks } from '../pet/state.js';
import { defaultAgentRuntimeContext, type AgentRuntimeContext } from './runtime-context.js';
import { t } from '../i18n/index.js';
import { isToolErrorOutput } from '../tools/result.js';
import { appendCurrentSessionTraceEvent, capToolResultForHistory } from '../session/index.js';
import type { TerminalTurnTranscript } from '../session/terminal-transcript.js';
import type { ToolPolicyController } from '../tools/policy.js';
import { buildTurnRecallSection, isTurnRecallEnabled } from '../memory/turn-recall.js';
import type { MemoryTailSnapshot } from '../memory/tail.js';
import { createHandoffStripper, handoffDisplaySuppressed } from '../ui/handoff-block.js';
import { recordToolOutcome } from './suggestions/failures.js';

/** 当前 turn 的 batch id(runAgent 内闭包变量;一条 turn 一轮 tool batch 结束即清空)。 */
let currentBatchId: string | null = null;
/** 当前活跃的 sub-agent 组容器批 id(同一轮并行派发的多个 sub-agent 合并到这一个顶层摘要行下)。
 *  null 表示当前没有进行中的子 agent 组。 */
let subAgentGroupId: string | null = null;
/** sub-agent 组收口后,与后续内容(普通工具/正文)之间欠一条分隔空行。
 *  由 flushToolBatch / onText 在合适位置补,尾部已空则不再叠。 */
let subAgentGroupPendingSeparator = false;

/** 派生子 agent 的工具名。它的调用要独占一批:子 agent 的实时工具明细会挂到这一行下面,
 *  并行派发多个子 agent 时,每个子 agent 才有自己可归属的摘要行。 */
const SUB_AGENT_TOOL = 'sub-agent';

/** 缓冲尾部是否已经是空白行(去掉 ANSI 后无可见字符)。用于避免 sub-agent 分隔空行叠成两行。
 *  实现委托 layout.isLastContentRowBlank(compact 等模块共用同一判断)。 */
function isLastContentRowBlank(): boolean {
  return layout.isLastContentRowBlank();
}

interface TurnFileChange {
  path: string;
  kind: 'A' | 'M';
  added: number;
  removed: number;
}

let turnFileChanges: TurnFileChange[] = [];

function lineDelta(oldText: string | null, newText: string): { added: number; removed: number } {
  const before = oldText ? oldText.split('\n') : [];
  const after = newText ? newText.split('\n') : [];
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  )
    tail++;
  return { added: after.length - head - tail, removed: before.length - head - tail };
}

function writeChangeOverview(): void {
  if (turnFileChanges.length === 0) return;
  const merged = new Map<string, TurnFileChange>();
  for (const change of turnFileChanges) {
    const current = merged.get(change.path);
    if (current) {
      current.added += change.added;
      current.removed += change.removed;
      if (change.kind === 'A') current.kind = 'A';
    } else {
      merged.set(change.path, { ...change });
    }
  }
  const changes = [...merged.values()];
  const added = changes.reduce((n, c) => n + c.added, 0);
  const removed = changes.reduce((n, c) => n + c.removed, 0);
  layout.contentWrite(
    `  ${ui.bold}${ui.accent}●${ui.reset} ${t('agent.changes')}  ${t('agent.files', { count: changes.length })}  ${ui.green}+${added}${ui.reset} ${ui.red}−${removed}${ui.reset}\n`,
  );
  for (const change of changes) {
    const kindLabel = change.kind === 'A' ? t('agent.changeAdded') : t('agent.changeModified');
    layout.contentWrite(
      `  ${kindLabel}  ${change.path}  ${ui.green}+${change.added}${ui.reset} ${ui.red}−${change.removed}${ui.reset}\n`,
    );
  }
  layout.contentWrite('\n');
}

/** 取 userInput 的首行:字符串直接 split;多模态 parts 找首个 text part 再 split。 */
function firstLineOf(ui: string | ContentPart[]): string {
  if (typeof ui === 'string') return ui.split('\n')[0] ?? '';
  const first = ui.find((p) => p.type === 'text') as { text: string } | undefined;
  return first?.text.split('\n')[0] ?? '';
}

/** 工具调用 ● 头:工具名 + 参数摘要(按 tool_calls 原顺序打印,让用户看到本轮跑哪些工具)。
 *  重构后改为累积到 BatchRenderer,onToolBatchEnd 时统一打摘要行;
 *  展开/折叠由 BatchRenderer + 鼠标 release 决定,本函数不再直接写屏。 */
function writeToolHeader(tc: ToolCallRef, toolRuntime: AgentRuntimeContext['toolRuntime']): void {
  if (tc.name === SUB_AGENT_TOOL) {
    // sub-agent：同一轮并行派发的多个 sub-agent 合并进同一个「组容器批」——
    // 顶层只有一个 ● 探索 N ... sub-agent N 摘要行,下面按 └─ sub-agent {...} 逐条
    // 列出每个子 agent 调用,各自子批(实时工具)更深一层缩进。
    // 注意：sub-agent header 到来时**不要** flushToolBatch,否则会把正在进行的组容器批收口。
    if (subAgentGroupId == null) {
      // 首个 sub-agent 调用前：若前面已经有一个普通工具批在跑，先收口它并补分隔空行，
      // 避免普通批摘要行与 sub-agent 组摘要行粘在一起。
      if (currentBatchId) flushToolBatch();
      // 气泡/正文 → 组摘要行边界:尾部视觉空行幂等收成 1 条(见 mutation 分支同注释)。
      layout.normalizeMutationBoundary();
      // 首个 sub-agent 调用：建组容器批(顶层)。label 缺省=「探索」,entries 累计各 sub-agent 调用。
      subAgentGroupId = batch.beginBatch(undefined, { groupParent: true });
      batch.recordCall(subAgentGroupId, tc.name, summarizeToolCall(tc.name, tc.arguments), tc.id);
      batch.bindCall(tc.id, subAgentGroupId);
      batch.showLiveBatch(subAgentGroupId, layout);
      // 立即展开第一组 └─ sub-agent 行(运行态不锚定视口),让子 agent 调用马上可见。
      batch.expandBatch(subAgentGroupId, layout, true);
    } else {
      // 同一轮并行派发的后续 sub-agent：向组追加 entry,实时刷新进度。
      batch.recordCall(subAgentGroupId, tc.name, summarizeToolCall(tc.name, tc.arguments), tc.id);
      batch.bindCall(tc.id, subAgentGroupId);
      // 组已展开:追加新的 └─ sub-agent 行(插到已渲染 entry 之后),并刷新顶层摘要行计数。
      batch.refreshBatchExpanded(subAgentGroupId, layout);
      batch.showLiveBatch(subAgentGroupId, layout);
    }
    return;
  }

  // sub-agent 组还在跑，或组刚收口但尚未写入分隔空行时，
  // 普通/mutation 工具先来了：先 flush 补一条分隔空行，避免摘要行粘在一起。
  if (subAgentGroupId || subAgentGroupPendingSeparator) {
    flushToolBatch();
  }

  if (isMutationTool(tc.name, toolRuntime)) {
    // mutation 永远独占一批（diff 要紧跟调用行）。先收口当前普通批。
    if (currentBatchId) flushToolBatch();
    // 气泡/正文 → 首摘要行边界:尾部视觉空行幂等收成恰好 1 条。
    // 气泡 trailingBlank、轮次分隔 \n、flush 补行等各路写入都可能让尾部留 2+ 条空行,
    // 首摘要落屏前统一归一,与正文 → mutation 的 onToolHeader normalize 同语义(此处覆盖
    // 无前置正文的 turn 首工具;有前置正文时 toolBatchFollowsText 分支也会归一,幂等无副作用)。
    layout.normalizeMutationBoundary();
    const id = batch.beginBatch();
    currentBatchId = id;
    batch.bindCall(tc.id, id);
    batch.recordCall(id, tc.name, summarizeToolCall(tc.name, tc.arguments), tc.id);
    batch.showLiveBatch(id, layout);
  } else {
    // 普通工具合并到 currentBatchId；同轮并行或连续无正文的工具轮次共享一个摘要行。
    const isNewBatch = currentBatchId == null;
    const id = (currentBatchId ??= batch.beginBatch());
    // 新建批 = 新摘要行落屏:同 mutation 分支,边界空行归一(复用已有批时不碰,避免打断批内续行)。
    if (isNewBatch) layout.normalizeMutationBoundary();
    // 结果按 tool_call id 归位：并行执行时 currentBatchId 会漂移，只按“当前批”回填会漏填，
    // 摘要行就永远停在 ◇（用户实测：子 agent 跑完主侧菱形没变成实心圆）。
    batch.bindCall(tc.id, id);
    batch.recordCall(id, tc.name, summarizeToolCall(tc.name, tc.arguments), tc.id);
    // 第一条工具开始时立即落摘要；后续调用加入同一 batch，并原地刷新计数。
    batch.showLiveBatch(id, layout);
  }
}

/** 渲染工具结果:mutation 成功走 diff 块(行号 + 语法高亮);其余走一行 preview。
 *  同 writeToolHeader,改为累积到 BatchRenderer(只缓存字符串,不写屏)。 */
function writeToolResult(
  tc: ToolCallRef,
  output: string,
  parsed: Record<string, unknown> | null,
  preWriteOld: string | null,
  editStartLine: number,
  toolRuntime: AgentRuntimeContext['toolRuntime'],
  multiHunks?: ReadonlyArray<{ oldStr: string; newStr: string; startLine: number }>,
): void {
  // 优先按 tool_call id 反查所属批（并行 / sub-agent 组时 currentBatchId 已不是它）。
  const batchId = batch.batchIdForCall(tc.id) ?? currentBatchId;
  if (!batchId) return;
  if (tc.name === SUB_AGENT_TOOL) {
    // sub-agent 调用只是组容器批的一个 entry：结果回填到对应 entry 即可,
    // 无需独立批。全部 entry 完成后收口组容器批(落完成态 + 开放点击展开),
    // 并与后续内容约定一条分隔空行。
    const preview = summarizeToolResult(tc.name, output);
    batch.recordResult(batchId, tc.name, preview, null, output, isToolErrorOutput(output), tc.id, layout);
    if (batch.isBatchComplete(batchId)) {
      batch.endBatch(batchId, layout);
      subAgentGroupId = null;
      subAgentGroupPendingSeparator = true;
    } else {
      batch.showLiveBatch(batchId, layout);
    }
    return;
  }
  let diff: string | null = null;
  if ((tc.name === 'edit_file' || tc.name === 'write_file') && parsed && !isToolErrorOutput(output)) {
    const filePath = String(parsed.path ?? '');
    const isEdit = tc.name === 'edit_file';
    // 多替换模式:每个 old/new 段一个 hunk,渲染成一个 Update 块内的多个 hunk。
    const multi = isEdit && multiHunks && multiHunks.length > 0 ? multiHunks : null;
    const oldText = isEdit
      ? multi
        ? multi.map((h) => h.oldStr).join('\n')
        : String(parsed.old_string ?? '')
      : preWriteOld;
    const newText = isEdit
      ? multi
        ? multi.map((h) => h.newStr).join('\n')
        : String(parsed.new_string ?? '')
      : String(parsed.content ?? '');
    if (multi) {
      diff = renderMultiFileChange({
        path: filePath,
        hunks: multi.map((h) => ({ oldStr: h.oldStr, newStr: h.newStr, startLine: h.startLine })),
      });
      // 渲染器对超大 diff 返回 null(无法做 LCS)时退回工具结果摘要。
      if (!diff)
        diff = renderFileChange({
          path: filePath,
          kind: 'edit',
          oldStr: oldText,
          newStr: newText,
          startLine: editStartLine,
        });
    } else {
      diff = renderFileChange({
        path: filePath,
        kind: isEdit ? 'edit' : 'write',
        oldStr: isEdit ? String(parsed.old_string ?? '') : preWriteOld,
        newStr: String((isEdit ? parsed.new_string : parsed.content) ?? ''),
        startLine: isEdit ? editStartLine : 1,
      });
    }
    // 回合改动统计:多替换按各 hunk 独立计算后累加(拼接不相邻段再 diff 会把跨段行误算成增删)。
    const delta = multi
      ? multi.reduce(
          (acc, h) => {
            const d = lineDelta(h.oldStr, h.newStr);
            return { added: acc.added + d.added, removed: acc.removed + d.removed };
          },
          { added: 0, removed: 0 },
        )
      : lineDelta(oldText, newText);
    turnFileChanges.push({
      path: filePath,
      kind: tc.name === 'write_file' && preWriteOld == null ? 'A' : 'M',
      ...delta,
    });
  }
  const preview = diff ? '' : summarizeToolResult(tc.name, output);
  batch.recordResult(batchId, tc.name, preview, diff, output, isToolErrorOutput(output), tc.id, layout);
  batch.showLiveBatch(batchId, layout);
  // mutation 结果（成功 diff 或错误输出）立即可见，并阻止后续普通工具并入这一批。
  if (isMutationTool(tc.name, toolRuntime)) finishStandaloneBatch(batchId, true);
}

/** 收尾一个独占批（mutation / sub-agent）。按 id 收尾而不是按 currentBatchId：
 *  同一轮里 mutation 与 sub-agent 混排时，后者的 header 已经把前者切走，
 *  只认 currentBatchId 会漏掉 diff 展开、把摘要永久留在未完成态。endBatch 幂等。 */
function finishStandaloneBatch(id: string, expandSingleEntry: boolean): void {
  if (currentBatchId === id) currentBatchId = null;
  batch.endBatch(id, layout);
  if (expandSingleEntry) batch.expandSingleEntryFully(id, layout);
  // mutation 独占批收尾:currentBatchId 已置空。若不告知后续正文「刚出工具块」，
  // writeAssistantText 的 inToolBlock 会判 false，LLM 流式前缀的 \n / \n\n 就不会被剥掉，
  // 与 expandSingleEntryFully 已写的 separator 叠成 2 行空白（edit_file 后偶发空两行）。
  // 置位后与 sub-agent 组收口走同一条对称路径；separator 已由 expandSingleEntryFully
  // 内部 commit，后续 flush 由 isLastContentRowBlank 守卫拦住，不会多补一行。
  // 只读批无需此标记：它的 currentBatchId 一直挂到正文到达，inToolBlock 天然为 true。
  subAgentGroupPendingSeparator = true;
}

/** 将跨 LLM 工具轮次累计的调用写入内容区；正文开始或整个 turn 收尾时才切批。 */
function flushToolBatch(expandSingleEntry = false): void {
  if (!currentBatchId) {
    // 异常路径:组容器批尚未收口(理论上最后一个 sub-agent 结果时已收口),这里补收口。
    if (subAgentGroupId) {
      const id = subAgentGroupId;
      subAgentGroupId = null;
      batch.endBatch(id, layout);
      subAgentGroupPendingSeparator = true;
    }
    // 组 / 工具块与后续内容之间补一条分隔空行(尾部已空则不叠,避免空两行)。
    if (subAgentGroupPendingSeparator) {
      if (!isLastContentRowBlank()) layout.contentWrite('\n');
      subAgentGroupPendingSeparator = false;
    }
    return;
  }
  const id = currentBatchId;
  currentBatchId = null;
  batch.endBatch(id, layout);
  if (expandSingleEntry) batch.expandSingleEntryFully(id, layout);
  // 普通批：endBatch 留了 1 个 hasCurrent 空行，break 一次把它提交为分隔空行。
  // mutation 自动展开：expandSingleEntryFully 自己补 separator (\n)，这里不能再补 \n，
  // 不然 diff 后面就会出现两条空白行。
  subAgentGroupPendingSeparator = false;
  if (!expandSingleEntry) layout.contentWrite('\n');
}

/**
 * agent 核心循环(主 agent,TUI 渲染版):
 *  流式调 LLM(onText 实时写内容区)→ 有 tool_calls 就执行并回灌
 *  → 否则流式正文即最终回复。history 在调用间持久,由 REPL 持有。
 *  步前经 session/maybeCompact 自动压缩(接近窗口上限时三层压缩);
 *  工具结果进 history 前经 capToolResultForHistory 裁到单条上限。
 *
 *  所有正文写经 layout.contentWrite(保证落在内容区、跟踪续写位、底栏不被顶);
 *  spinner 经 onFrame 回调刷状态行(layout.drawStatusBar),等待时内容区静止、底栏转圈。
 *  思考期间不写思考内容,只让 spinner 持续转「思考中…」(首个正文 / tool_call token 到达才停)。
 *
 *  循环逻辑委托 runAgentCore;本函数只注入 TUI 渲染 hooks(layout + spinner + diff + 回滚轮次)。
 *  开新轮次(beginTurn)在入口调——core 不依赖 rollback,回滚轮次是主 agent 的展示副作用。
 */
export async function runAgent(
  history: ChatMessage[],
  userInput: string | ContentPart[],
  signal?: AbortSignal,
  /** 每步 chat() 返回后回调:repl 据此重算并重画状态行 context 用量条(运行中实时刷新,不冻结在轮首)。 */
  onContextUpdate?: () => void,
  /** 本用户 turn 的自动路由工具策略。 */
  toolPolicy?: ToolPolicyController,
  /** 仅真实用户 turn 传入；合成 plan 执行轮继承 policy 但不重复记录初始路由。 */
  initialToolRoute?: Record<string, unknown>,
  /**
   * R17:会话内记忆尾注,由调用方每个用户轮现算(见 memory/tail.ts)。
   * 走 ephemeral 段而非重建 history[0]——后者会让整段对话的前缀缓存每轮失效。
   */
  memoryTail?: MemoryTailSnapshot | string,
  /** TUI composition root 绑定的 Runtime；旧调用传 AgentRuntimeContext 仍兼容。 */
  runtimeOrContext: Runtime | AgentRuntimeContext = defaultRuntime,
  drainUserMessages?: () => Array<string | ContentPart[]>,
  transcript?: TerminalTurnTranscript,
): Promise<AgentRunResult> {
  const runtime =
    runtimeOrContext instanceof Runtime
      ? runtimeOrContext
      : runtimeOrContext === defaultAgentRuntimeContext
        ? defaultRuntime
        : createRuntime({ context: runtimeOrContext });
  layout.contentMode(); // 防御性:运行态光标归输入框光标位供 IME 锚定(enterRunningMode 已置,这里兜底)
  currentBatchId = null; // 新 turn 清旧 batch id(防上 turn 残留)
  subAgentGroupId = null;
  subAgentGroupPendingSeparator = false;
  turnFileChanges = [];

  // spinner:状态行最前面转圈(思考中 / 生成 / 执行 工具时,状态栏 lead 位显帧 + 文字)。
  // 经 setStatus 注入状态行(spinnerFrame + statusText),composeStatus 把帧 + 文字放 lead 位;
  // 不画内容区续写位——内容区在等待期间保持干净,首 token 到达即从续写位开始写正文。
  const spinner = new Spinner((msg, frame) => {
    // frame 在转:msg + … + 帧字符;stop() 时 frame=null,去帧,保留 msg 作为状态文字
    // (spinner.ts line 71 注释:"状态行去帧,保留状态文字")。旧版用 '' 会把 statusText 清空,
    // 导致流式期间(spinner 已停、走时由 turnTimer 兜底)状态行只剩心跳帧字符,
    // 再叠加 composeSpinnerLine scrolled 分支无 fallback,滚动态左侧像"蒸发"了。
    layout.setStatus(frame ? `${msg}…` : msg, frame ?? undefined);
  });

  // lastChar 镜像:core 跟踪流式末字符决定补换行,但 TUI hooks 需读它决定 layout.contentWrite('\n')。
  // core 的 onTextEnd hook 只在 lastChar !== '\n' 时才调,调后置 '\n';镜像与此同步。
  let lastChar = '';
  // 正文 -> 工具的边界换行只在流末 onTextEnd 写一次:工具名 delta 可能在正文流到一半时
  // 就先到(网关交错分片),绝不能在 onToolCall 里提前写 \n——那会在词中间封死 markdown 段。
  let hasPendingTextBoundary = false;
  let toolBatchFollowsText = false;

  // Claude 等模型在 tool_calls 前常输出 "Tool results:" 这类无意义叙述。
  // 它违反 silent execution，会在正文区泄露成孤立行。这里先缓冲，若累积内容
  // 只是该噪声则抑制；一旦后面跟了实质正文，再丢弃噪声前缀并 flush。
  let pendingNarration = '';
  let narrationIsNoise = false;
  const TOOL_RESULTS_NOISE_RE = /^(?:\s*Tool results:\s*)+$/i;

  // lane 窗口（supervise 派活）里摘掉机器协议块：它在 task-prompt 里被要求以
  // `<mocode_handoff>…</mocode_handoff>` 收尾，控制面靠它入账，但摊在屏幕上对人有百害无一利。
  // 只影响显示——`finalText` 仍由 core 原样带回，parseHandoff 一个字都不少。
  const handoffStrip = handoffDisplaySuppressed() ? createHandoffStripper() : null;

  function writeAssistantText(s: string): void {
    if (!handoffStrip) {
      emitAssistantText(s);
      return;
    }
    const visible = handoffStrip.push(s);
    if (visible) emitAssistantText(visible);
  }

  /** 流末收尾：把仍被扣住的内容吐出（未闭合的块直接丢弃，绝不把半截 JSON 漏上屏）。 */
  function flushHandoffBlock(): void {
    if (!handoffStrip) return;
    const rest = handoffStrip.flush();
    if (rest) emitAssistantText(rest);
  }

  function emitAssistantText(s: string): void {
    const inToolBlock = currentBatchId !== null || subAgentGroupId !== null || subAgentGroupPendingSeparator;
    if (inToolBlock && s.trim().length === 0) return;
    const followsToolBatch = inToolBlock;
    // batch 收尾已经统一留了一条空白行。部分后端会把下一段正文以 \n / \n\n
    // 开头发来；去掉这些“边界换行”，避免与 UI 分隔叠成两条空白行。
    const visible = followsToolBatch ? s.replace(/^(?:[ \t]*\r?\n)+/, '') : s;
    // 正文是工具批次边界：只有“连续且中间没有正文”的工具调用才合并。
    // 一旦模型开始解释阶段结果，立即收尾当前摘要；后续工具重新建立批次。
    if (visible) flushToolBatch();
    // 工具块 → 正文边界幂等归一:无论 flush/expand 路径漏出几条空行(历史 bug 实测最多 6 条),
    // 落正文前把尾部视觉空行收成恰好 1 条。与正文 → mutation 的 normalizeMutationBoundary 对称。
    // 仅首 chunk(followsToolBatch)做:后续 chunk 属同一段流式正文,归一会截断 md 段。
    if (followsToolBatch && visible) layout.normalizeMutationBoundary();
    spinner.stop(); // 任何正文 token 都停 spinner(首 token 停「思考中」;onToolCall 重启后若又来文本则停「生成中」)。未旋转时 stop 为 no-op。
    layout.contentWriteMd(visible); // 正文走 markdown 渲染(代码块高亮 / 标题 / 列表 / 行内 …),见 ui/markdown.ts
    transcript?.addText(visible);
    if (visible) {
      lastChar = visible[visible.length - 1];
      if (visible.trim().length > 0) {
        hasPendingTextBoundary = true;
      }
    }
  }

  function trySuppressNoise(s: string): string | null {
    pendingNarration += s;
    const stripped = pendingNarration.replace(/\s+/g, ' ').trim();
    if (TOOL_RESULTS_NOISE_RE.test(stripped)) {
      narrationIsNoise = true;
      return null;
    }
    let visible = pendingNarration;
    if (narrationIsNoise) {
      visible = pendingNarration.replace(/^(?:\s*Tool results:\s*)+/i, '');
      narrationIsNoise = false;
    }
    pendingNarration = '';
    return visible;
  }

  function flushPendingNarrationIfAny(): void {
    if (!pendingNarration) return;
    const stripped = pendingNarration.replace(/\s+/g, ' ').trim();
    if (TOOL_RESULTS_NOISE_RE.test(stripped)) {
      pendingNarration = '';
      narrationIsNoise = false;
      return;
    }
    const visible = pendingNarration;
    pendingNarration = '';
    narrationIsNoise = false;
    writeAssistantText(visible);
  }

  const hooks: AgentHooks = {
    onText: (s) => {
      const visible = trySuppressNoise(s);
      if (visible === null) return; // 纯噪声，抑制
      writeAssistantText(visible);
    },
    onToolCall: (name) => {
      // 工具调用开始前，先 flush 被抑制的叙述缓冲（若是纯噪声则丢弃）。
      flushPendingNarrationIfAny();
      // 模型转而生成 tool_call 参数(可能很长,如 write_file 整篇内容):启「生成中」spinner。
      // 此处**不写换行、不封 markdown 段**:工具名 delta 可能在正文流到一半时先到(部分网关
      // 交错下发 content / tool_calls,剩余 content 随后才补完),提前 contentWrite('\n') 会
      // 在词中间硬换行(「d / ispatcher」断词 bug)。只标记「正文后随工具批」,真正的边界换行
      // 由流末 onTextEnd 落、空行归一并到 onToolHeader——那时全部 content 已到齐。
      if (hasPendingTextBoundary) toolBatchFollowsText = true;
      if (name) spinner.start(t('agent.generating', { tool: name }));
    },
    onStepStart: () => spinner.start(t('agent.thinking')),
    // 压缩重建 history 是硬边界:收口压缩前仍未 flush 的工具批,
    // 否则压缩后第一步的工具调用会因 currentBatchId 仍挂着而并进压缩前的「探索」集合,
    // 形成跨压缩行的巨型批次。收口后压缩后的调用自然另起新批。
    onHistoryRebuilt: () => flushToolBatch(),
    onChatDone: () => spinner.stop(),
    // 退避重试要在状态行可见:否则用户面对的是几十秒到几分钟的静止 spinner,与卡死无异。
    onModelRetry: (r) =>
      spinner.start(t('agent.retrying', { seconds: Math.max(1, Math.round(r.waitMs / 1000)), attempt: r.attempt })),
    // 流式实时用量 → 底栏 context 进度条左侧 chip;轮末由 repl 清空。
    onLiveUsage: (u) => layout.setLiveUsage(u),
    // 请求体字节预算触发的「图片 → 文字卡」:描述请求发出前先亮状态行,否则几十秒静止像卡死;
    // 完成后打一行结果(与「压缩上下文」摘要行区分,不写 tokens)。
    onImageRelief: (info) => {
      const fmt = (n: number): string =>
        n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`;
      if (info.phase === 'start') {
        spinner.start(`正在压缩图片(${info.images} 张,请求体约 ${fmt(info.bytes)})…`);
        return;
      }
      spinner.stop();
      if (info.replaced <= 0) return;
      if (!isLastContentRowBlank()) layout.contentWrite('\n');
      layout.contentWrite(
        `  ${ui.accent}●${ui.reset} 压缩图片  ${info.replaced} 张转为文字卡(${info.described} 张含描述)  请求体 ${fmt(info.bytesBefore)} → ${fmt(info.bytesAfter)}\n`,
      );
    },
    onTextEnd: () => {
      // 流末：把 handoff 过滤器里扣住的尾巴处理掉（块内残渣丢弃，块外正常吐）。
      // 必须在收尾换行之前——否则残留内容会落到换行之后。
      flushHandoffBlock();
      // 流末正文收尾换行(此刻 content 已全部到齐,不会再出现词中间断行)。
      if (lastChar && lastChar !== '\n') {
        layout.contentWrite('\n');
        lastChar = '\n';
      }
    },
    onToolHeader: (tc) => {
      // mutation 的自动展开会把 current/committed 空行状态互相转换；在首摘要真正
      // 落屏前按视觉行归一，避免同样的文本→edit 边界偶发 1 行或 2 行。
      // 普通工具的新建批在 writeToolHeader 内部同样归一,此处只保留 mutation 显式分支。
      if (toolBatchFollowsText && isMutationTool(tc.name, runtime.context.toolRuntime)) {
        layout.normalizeMutationBoundary();
      }
      toolBatchFollowsText = false;
      hasPendingTextBoundary = false;
      writeToolHeader(tc, runtime.context.toolRuntime);
    },
    onToolStart: (name) => spinner.start(t('agent.executing', { tool: name })),
    onToolOutput: (tc, chunk) => batch.recordOutput(tc.id, chunk, layout),
    onToolDone: () => spinner.stop(),
    onToolResult: (tc, output, parsed, preWriteOld, editStartLine, multiHunks, outcome) => {
      if (transcript) transcript.addTool(tc, capToolResultForHistory(tc.name, output));
      // 记录失败命令供轮末「下一步」候选使用:结构化 outcome 在落地那一刻最准,
      // 轮末回头嗅探 history 既漏判又误判。
      recordToolOutcome(tc.name, parsed, outcome);
      writeToolResult(tc, output, parsed, preWriteOld, editStartLine, runtime.context.toolRuntime, multiHunks);
    },
    onCompactProgress: (event) => {
      if (event.phase === 'done' && event.compacted) transcript?.compacted();
    },
    onToolBatchEnd: () => {
      // 一次工具轮次结束不再切 UI batch；下一轮若仍无正文，继续复用 currentBatchId。
    },
    onNoReply: () => {
      flushToolBatch();
      layout.contentWrite(`${ui.dim}${t('agent.noReply')}${ui.reset}\n`);
    },
    onMaxSteps: () => {
      flushToolBatch();
      layout.contentWrite(
        `  ${ui.accent}●${ui.reset} ${ui.yellow}${t('agent.maxSteps', { count: config.maxSteps })}${ui.reset}\n`,
      );
    },
    onAbort: () => {
      spinner.stop();
      flushHandoffBlock(); // 中断时流末未必走到 onTextEnd，这里也要收场（否则扣住的内容永远不上屏）
      if (lastChar && lastChar !== '\n') layout.contentWrite('\n');
      flushToolBatch();
      layout.contentWrite(`${ui.dim}${t('agent.aborted')}${ui.reset}\n`);
    },
    onDone: (elapsedMs, usage) => {
      flushHandoffBlock();
      flushPendingNarrationIfAny();
      flushToolBatch();
      writeChangeOverview();
      const tok = formatTurnTokens(usage);
      layout.contentWrite(
        `  ${ui.bold}${ui.accent}●${ui.reset} ${t('agent.complete')}  ${fmtElapsed(elapsedMs)}${tok}\n`,
      );
      // 内容区触底时，DECSTBM 增量滚屏可能只推进物理终端，未把 Worked 前已在
      // buffer 中的空行完整画出来；用户滚动/点击触发 repaint 后才“突然”出现。
      // 轮次收尾立即按 buffer 原子重画，使未满屏与触底滚屏的布局一致。
      layout.repaintViewport();
    },
  };

  // 桌宠状态广播:与 TUI hooks 并列注入,互不干扰(petHooks 只调 bridge.sendState,不写屏;
  // 未 /pet 连接时 sendState 内部 no-op)。仅主 agent 走这里——子 agent(spawn.ts)不引用 createPetHooks,
  // 故子 agent 永不广播桌宠状态。
  const petHooks = createPetHooks();
  const combinedHooks: AgentHooks = mergeHooks(hooks, petHooks);

  let result: AgentRunResult | undefined;
  // R18:每轮静默召回。在这里(而非 runAgentCore)现算的理由:
  // ① runAgent 是 TUI 组合根,只有真实用户轮会走到;runAgentCore 被全部 agent 单测
  //    直接调用,在那儿读记忆库会让测试读到本机真实记忆、失去隔离性;
  // ② spawn 走 runtime.run 不经过这里,子 agent 天然零注入。
  // R17 尾注的正文和排除集来自同一份快照。
  const userText = Array.isArray(userInput)
    ? userInput
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map((part) => part.text)
        .join(' ')
    : userInput;
  const memoryRecall =
    isMemoryEnabled() && isTurnRecallEnabled()
      ? buildTurnRecallSection(userText, {
          excludeIds: typeof memoryTail === 'string' ? undefined : memoryTail?.shownIds,
        })
      : '';
  try {
    result = await runtime.run({
      turn: 'new',
      turnLabel: truncateDisplay(firstLineOf(userInput), 40),
      history,
      userInput,
      drainUserMessages,
      signal,
      onContextUpdate,
      hooks: combinedHooks,
      toolPolicy,
      initialToolRoute,
      memoryTail: typeof memoryTail === 'string' ? memoryTail : memoryTail?.text,
      memoryRecall,
      onTraceEvent: appendCurrentSessionTraceEvent,
    });
  } finally {
    spinner.stop();
  }
  return result;
}

/** 把两组 AgentHooks 合并为一组:每个方法依次调用两侧已定义的实现(顺序不保证跨方法一致,
 *  但同一事件内先 a 后 b)。用于把桌宠状态广播 hooks 与 TUI 渲染 hooks 并列挂载,互不影响。 */
function mergeHooks(a: AgentHooks, b: AgentHooks): AgentHooks {
  const merged: AgentHooks = {};
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof AgentHooks>;
  for (const key of keys) {
    const fa = a[key] as ((...args: unknown[]) => void) | undefined;
    const fb = b[key] as ((...args: unknown[]) => void) | undefined;
    (merged as Record<string, unknown>)[key] = (...args: unknown[]) => {
      fa?.(...args);
      fb?.(...args);
    };
  }
  return merged;
}

/** 摘要行后追加的本轮 token 文本。
 *  例(无 cache):
 *    `  ·  1.5k tokens (↑ 1.2k ↓ 0.3k)`
 *  例(命中 cache,DeepSeek 类折扣计费):
 *    `  ·  72k tokens (↑ 8k ↓ 3k) · ↻ 61k cached`
 *  例(CoT 模型 + cache):
 *    `  ·  72k tokens (↑ 8k ↓ 3k) · ↻ 61k cached · reasoning 1.2k`
 *
 *  设计要点:
 *  - 括号里 ↑ 显示**计费 prompt**(= 全量 - cached),不是后端报的 raw prompt,
 *    否则用户看到 69k 会按全价估成本,实际只花了 5-9k 的 $。
 *  - ↻ 显示 cache 命中(白嫖部分),让用户一眼看到优化效果(系统 prompt 越长、对话越长越显著)。
 *  - reasoning 是 completion 的子集(已含在 ↓ 里),仅作信息;不二次计入成本。
 *  - 总数 total 不变 —— 是数学意义上的"流过的 token",反映 LLM 实际工作量。
 *  关闭 include_usage / 全失败 → usage=undefined → 不输出(保持原摘要行长度)。 */
function formatTurnTokens(usage: ChatUsage | undefined): string {
  if (!usage) return '';
  const total = usage.totalTokens;
  if (!total) return '';
  const fmt = fmtCompactTokens;
  const cached = usage.cachedTokens;
  const cacheCreated = usage.cacheCreationTokens ?? 0;
  const reasoning = usage.reasoningTokens;
  const billablePrompt = usage.promptTokens - cached;
  const extras: string[] = [];
  if (cacheCreated > 0) extras.push(`cache created ${fmt(cacheCreated)}`);
  if (cached > 0) extras.push(`${Math.round((cached / Math.max(1, usage.promptTokens)) * 100)}% cached`);
  if (reasoning > 0) extras.push(`reasoning ${fmt(reasoning)}`);
  const extrasStr = extras.length > 0 ? ` · ${extras.join(' · ')}` : '';
  return `  ${fmt(total)} tokens${extrasStr}  ${ui.dim}(↑ ${fmt(billablePrompt)} ↓ ${fmt(usage.completionTokens)})${ui.reset}`;
}
