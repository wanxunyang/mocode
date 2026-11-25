import type { ChatMessage, ChatResult } from '../llm/index.js';
import type { ToolOutcome } from '../tools/registry.js';
import type { AgentRunOptions, ContentPart } from './run-contracts.js';
import type { AgentRuntimeContext } from './runtime-context.js';
import type { HistoryManager, TerminationPolicy } from './stages/contracts.js';
import { isToolResultsNoise, parseArgs } from './tool-helpers.js';
import { beginBatchInterrupt } from './batch-interrupt.js';
import { t } from '../i18n/index.js';
import type { ModelOpening, ModelStreamState } from './model-turn.js';
import type { TurnLifecycle } from './turn-lifecycle.js';

const PLAN_NAG_THRESHOLD = 3;
const PLAN_NAG_TEXT =
  '[mocode] Reminder: you have an active plan in notes.md but have not updated it recently. ' +
  'If you finished a step, call plan_update to check it off (keep at most one in_progress); ' +
  'if the whole plan is done, let plan_update settle it to ## Done:. If the plan changed scope, update it to match reality.';

/**
 * 工具附件消息的前言。单点常量:视觉滑动窗口(src/context/vision-window.ts)靠它区分
 * 「工具回灌的屏幕帧」与「用户粘贴的图」——两边各写一份字符串会让识别规则悄悄失效。
 * 新增附件产出点**必须**复用这一个前言。
 */
export const ATTACHMENT_PREAMBLE = 'The read_file tool loaded the following visual input: ';

function describeFirstAction(call: ChatResult['toolCalls'][number]): string {
  switch (call.name) {
    case 'read_file':
    case 'edit_file':
    case 'write_file': {
      const path = parseArgs(call.arguments)?.path;
      const file =
        typeof path === 'string' && path.trim() && !/[\p{Cc}\p{Cf}]/u.test(path)
          ? JSON.stringify(path.length > 100 ? path.slice(0, 97) + '…' : path)
          : t('agent.openingTargetFile');
      return t(call.name === 'read_file' ? 'agent.openingRead' : 'agent.openingEdit', { file });
    }
    case 'grep':
    case 'glob':
      return t('agent.openingSearch');
    case 'run_command':
      return t('agent.openingCommand');
    case 'web_search':
    case 'web_fetch':
      return t('agent.openingWeb');
    case 'ask_human':
      return t('agent.openingClarify');
    case 'add_tool_groups':
      return t('agent.openingTools');
    default:
      return t('agent.openingGeneric');
  }
}

export interface ToolTurnPlanState {
  stepsSincePlanTouch: number;
}

export interface ToolTurnInput {
  opts: AgentRunOptions;
  ctx: AgentRuntimeContext;
  historyManager: HistoryManager;
  result: ChatResult;
  stream: ModelStreamState;
  step: number;
  opening?: ModelOpening;
  maxSteps: number;
  planState: ToolTurnPlanState;
  turnLifecycle: TurnLifecycle;
  cancellationLifecycle: { checkpoint(): void };
  terminationPolicy: TerminationPolicy;
  rebuildHistoryIndexes(): void;
  /**
   * 引导在模型流式期间到达时，工具批尚未注册，触发侧无对象可 abort。
   * coordinator 会先暂存这批消息，并要求这里在任何旧工具真正执行前预先打断本批。
   */
  interruptBeforeDispatch?: boolean;
  /**
   * 执行本批工具。`toolSignal` 是本批专用的打断信号（见 batch-interrupt.ts）：
   * 用户运行中发来补充时会立刻 abort 它，工具以 ABORTED 终态收尾，配对不破。
   * 调用方必须用它执行工具，而不是 opts.signal —— 后者一 abort 就等于取消整轮。
   */
  dispatch(
    workingHistory: ChatMessage[],
    modelAttachments: NonNullable<ToolOutcome['modelAttachments']>,
    toolSignal: AbortSignal,
  ): Promise<void>;
}

/** Owns tool-turn history publication, transaction settlement, plan nag, attachments and checkpoint ordering. */
export async function runToolTurn(input: ToolTurnInput): Promise<void> {
  const {
    opts,
    ctx,
    historyManager,
    result,
    stream,
    step,
    opening,
    maxSteps,
    planState,
    turnLifecycle,
    cancellationLifecycle,
    terminationPolicy,
    rebuildHistoryIndexes,
    interruptBeforeDispatch = false,
    dispatch,
  } = input;
  const { hooks, signal } = opts;
  turnLifecycle.addToolCalls(result.toolCalls.length);

  if (result.content && isToolResultsNoise(result.content)) {
    result.content = null;
    stream.mode = 'idle';
    stream.gotText = false;
    stream.lastChar = '';
  }
  const needsOpening = !interruptBeforeDispatch && opening && (!stream.gotText || !result.content?.trim());
  if (needsOpening) {
    // UI 兜底只陈述已知动作，不伪造模型正文或把工具参数写进模型历史。
    const call = result.toolCalls[0];
    const action = describeFirstAction(call);
    hooks.onText?.(opening === 'steering' ? t('agent.openingSteered', { action }) : action);
    turnLifecycle.emitTrace('opening_fallback', { tool: call.name, ...(opening === 'steering' ? { opening } : {}) });
  }
  if (needsOpening || (stream.mode !== 'idle' && stream.lastChar !== '\n')) hooks.onTextEnd?.();
  if (opening && !interruptBeforeDispatch) {
    for (const call of result.toolCalls) hooks.onToolCall?.(call.name);
    hooks.onChatDone?.();
  }
  historyManager.appendAssistantTurn({
    content: result.content,
    toolCalls: result.toolCalls,
    reasoningContent: result.reasoningContent,
  });
  const toolBatch = historyManager.beginToolBatch(result.toolCalls);
  const workingHistory = toolBatch.workingMessages;
  try {
    const toolResultStartIdx = workingHistory.length;
    const notesMtimeBefore = ctx.getNotesMtime();
    const narration = result.content?.trim() ?? '';
    if (narration) {
      turnLifecycle.emitTrace('narration', {
        chars: [...narration].length,
        toolCalls: result.toolCalls.length,
        step,
      });
    }

    const modelAttachments: NonNullable<ToolOutcome['modelAttachments']> = [];
    // 本批的打断作用域：用户在这批工具运行中发来补充时，立刻 abort toolSignal，
    // 工具以 ABORTED 终态收尾（配对不破），本轮不取消——下一步马上取走补充。
    const batchInterrupt = beginBatchInterrupt(signal);
    // 引导可能在模型还在流式输出时就到达。那时触发侧尚找不到 active batch，不能只靠
    // interruptActiveBatches；在本次 dispatch 第一次让出事件循环前预先 abort，旧调用一个也不跑。
    if (interruptBeforeDispatch) batchInterrupt.interrupt();
    try {
      await dispatch(workingHistory, modelAttachments, batchInterrupt.signal);
    } finally {
      batchInterrupt.release();
    }

    const notesMtimeAfter = ctx.getNotesMtime();
    if (notesMtimeAfter !== notesMtimeBefore) {
      planState.stepsSincePlanTouch = 0;
    } else {
      planState.stepsSincePlanTouch += 1;
      if (planState.stepsSincePlanTouch >= PLAN_NAG_THRESHOLD) {
        const activePlan = ctx.extractActivePlanSection();
        const firstToolMsg = workingHistory[toolResultStartIdx];
        if (activePlan && firstToolMsg && firstToolMsg.role === 'tool' && typeof firstToolMsg.content === 'string') {
          firstToolMsg.content = `${PLAN_NAG_TEXT}\n\n${firstToolMsg.content}`;
        }
        planState.stepsSincePlanTouch = 0;
      }
    }

    let attachmentMessage: ChatMessage | undefined;
    if (modelAttachments.length > 0) {
      const names = modelAttachments.map((attachment) => attachment.name).join(', ');
      const content: ContentPart[] = [
        {
          type: 'text',
          text: `${ATTACHMENT_PREAMBLE}${names}. Analyze the attached image content directly.`,
        },
        ...modelAttachments.map(
          (attachment): ContentPart => ({
            type: 'image_url',
            image_url: {
              url: attachment.dataUrl,
              ...(attachment.detail === 'low' || attachment.detail === 'high' ? { detail: attachment.detail } : {}),
            },
          }),
        ),
      ];
      attachmentMessage = { role: 'user', content } as ChatMessage;
    }
    toolBatch.commit(attachmentMessage);
  } catch (error) {
    toolBatch.rollback();
    rebuildHistoryIndexes();
    throw error;
  }

  // D3: batch committed (staged shadow pushed into backing) -> persist full history.
  hooks.onCheckpoint?.(opts.history);
  hooks.onToolBatchEnd?.();
  cancellationLifecycle.checkpoint();
  const batchDecision = terminationPolicy.decide({
    phase: 'tool_batch_committed',
    step,
    maxSteps,
    aborted: signal?.aborted === true,
    modelResult: result,
  });
  if (batchDecision.kind !== 'continue') {
    throw new Error(`Unexpected termination after committed tool batch: ${batchDecision.kind}.`);
  }
}
