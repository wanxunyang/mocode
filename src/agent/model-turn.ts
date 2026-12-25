import type OpenAI from 'openai';
import { reviewReminder } from './review-notices.js';
import {
  estimatePromptTokens,
  estimateTokens,
  isContextLengthError,
  type ChatMessage,
  type ChatResult,
} from '../llm/index.js';
import { config, imageTurnAgingEnabled, visionBatch, visionKeep } from '../config/index.js';
import { buildOutputDisciplineSection, buildSilentWorkSection } from './output-discipline.js';
import { buildOpeningSection } from './opening.js';
import type { OpeningMode } from './opening-mode.js';
import { estimateRequestBytes, learnRequestByteLimit, requestByteLimit } from '../context/request-limit.js';
import { createImageDescriber, relieveRequestBytes } from './request-governor.js';
import { countOversizedImages } from '../context/vision-window.js';
import { compactOverlappingReads } from '../context/overlapping-reads.js';
import type { ContextState } from '../session/compact.js';
import { getActiveSessionStore } from '../session/store.js';
import { getCurrentSessionId } from '../session/state.js';
import { appendGlobalUsage } from '../session/global-usage.js';
import { toUsageRecord } from '../session/usage-stats.js';
import { getWorkspaceRoot } from '../workspace/index.js';
import type { ReadDedup } from '../tools/read-dedup.js';
import type { BudgetScheduler } from '../session/scheduler.js';
import type { AgentRunOptions, AgentRunResult } from './run-contracts.js';
import type { AgentRuntimeContext } from './runtime-context.js';
import type { ContextTrimmer, HistoryManager, ModelRunner } from './stages/contracts.js';
import type { TurnLifecycle } from './turn-lifecycle.js';

export interface ModelTurnCacheState {
  lastStepPromptTokens: number;
  providerCacheSeen: boolean;
}

export interface ModelStreamState {
  mode: 'idle' | 'text';
  gotText: boolean;
  lastChar: string;
}

export type ModelOpening = OpeningMode;

export type ModelTurnOutcome =
  | { kind: 'aborted'; result: AgentRunResult }
  | { kind: 'result'; result: ChatResult; stream: ModelStreamState };

export interface ModelTurnInput {
  opts: AgentRunOptions;
  ctx: AgentRuntimeContext;
  history: ChatMessage[];
  historyManager: HistoryManager;
  runtimeContextState: ContextState;
  scheduler: BudgetScheduler | null;
  contextTrimmer: ContextTrimmer;
  modelRunner: ModelRunner;
  activeTools: OpenAI.Chat.Completions.ChatCompletionTool[];
  step: number;
  opening?: ModelOpening;
  /** 本次 run 的步数上限(来自 opts.maxSteps,经 profile cap);用于剩余步数预警。 */
  maxSteps: number;
  readDedup: ReadDedup;
  /**
   * R18:本轮静默召回的记忆段。由 run-coordinator 在**每次 run 开头**算一次后传入,
   * 而不是在 buildRequestHistory 里现算 —— 后者每个 step(含压缩后重建)都会被调用,
   * 现算等于一轮跑 N 次检索、N 次建索引,还会把观测计数翻 N 倍。
   */
  memoryRecall?: string;
  /** 短路径优化:已知名文件提示(run-coordinator 在 run 开头算一次,见 mentioned-files.ts)。 */
  mentionedFilesReminder?: string;
  /** Run-scoped reminder retained across steps and compaction after live user updates. */
  liveUpdateReminder?: string;
  /**
   * 任务契约:原始目标 + 运行中收到的修正清单(run-coordinator 的 buildTaskContract)。
   * 只进 ephemeral 段,不写回 history —— 它每步都可能变(清单变长),写回会让前缀缓存每步失效。
   */
  taskContract?: string;
  /**
   * #convergence A:本 step 要捎给模型的一次性「你在原地打转」提醒。
   * 由 run-coordinator 每步向 TurnProgressGuard 取一次(取走即清空),
   * 因此它只会出现在真正踩线之后的那一步,不会常驻。
   */
  noProgressReminder?: string;
  cacheState: ModelTurnCacheState;
  turnLifecycle: TurnLifecycle;
  cancellationLifecycle: { restore(): void };
  rebuildHistoryIndexes(): void;
}

/**
 * 沿 cause 链(≤3 层)取第一个 errno,供 trace 取证。
 * undici 把底层 errno 挂在 cause 上(`TypeError: fetch failed` → cause `read ECONNRESET`),
 * openai SDK 再包一层 APIConnectionError 后,顶层 code 恒为 undefined;不留这一项,
 * 事后只能看到一个 'Error',无法区分 DNS 失败 / 连接被拒 / TLS 握手失败。
 */
function traceCauseCode(err: unknown): string | undefined {
  let cur: unknown = err;
  for (let depth = 0; depth <= 3 && cur && typeof cur === 'object'; depth++) {
    const e = cur as { code?: unknown; cause?: unknown };
    if (typeof e.code === 'string') return e.code;
    cur = e.cause;
  }
  return undefined;
}

/** Executes context preparation plus exactly one model step, including the single overflow retry path. */
export async function runModelTurn(input: ModelTurnInput): Promise<ModelTurnOutcome> {
  const {
    opts,
    ctx,
    history,
    historyManager,
    runtimeContextState,
    scheduler,
    contextTrimmer,
    modelRunner,
    activeTools,
    step,
    maxSteps,
    readDedup,
    cacheState,
    turnLifecycle,
    cancellationLifecycle,
    rebuildHistoryIndexes,
  } = input;
  const { signal, onContextUpdate, hooks } = opts;
  const { usageMeter, emitTrace } = turnLifecycle;
  const requestBaseURL = ctx.config.baseURL;
  const requestModel = ctx.getActiveModel();
  const storedCalibration = ctx.getTokenCalibration(requestBaseURL, requestModel, activeTools);
  runtimeContextState.correction = storedCalibration.correction;
  runtimeContextState.calibrationSamples = storedCalibration.samples;
  // 记录本步实际发送的工具集(env gate 与 PLAN 剔除后),底栏用量条按它估算 schema,
  // 而不是全量 chatTools(含被 gate 剔除的 MCP/写工具),避免凭空高估。
  runtimeContextState.activeTools = activeTools;

  let sessionStateText = opts.suppressSessionState ? '' : ctx.buildSessionStateReminder();
  // R18/R17:两个记忆附加段一旦非空,末尾就多出一条 system 消息。下面所有涉及
  // 「history 长度 -1」与 ephemeral token 估算的地方必须用**同一个**判据,否则用量条
  // 与压缩压力线会持续低估(召回段 + 尾注的字数并不小)。
  const memoryRecallText = input.memoryRecall ?? '';
  const memoryTailText = opts.memoryTail ?? '';
  const ephemeralJoined = (): string =>
    [
      sessionStateText,
      memoryRecallText,
      memoryTailText,
      input.mentionedFilesReminder ?? '',
      input.taskContract ?? '',
      input.liveUpdateReminder ?? '',
      input.noProgressReminder ?? '',
    ]
      .filter((s) => s.length > 0)
      .join('\n\n');
  /** 与 ephemeralJoined() 同源,保证「发了多少」与「算多大」永不漂移。 */
  const ephemeralTokenEstimate = (): number => {
    const joined = ephemeralJoined();
    return joined ? estimateTokens(joined) : 0;
  };
  runtimeContextState.ephemeralText = ephemeralJoined() || undefined;
  onContextUpdate?.();

  let historyRebuilt = false;
  let overflowRetried = false;
  // 视觉滑动窗口**必须剪在 trim 之前**:contextTrimmer.trim() 拿的是 historyManager.snapshot(),
  // 若先 trim,预算口径还是未剪的旧数组,80% 压力线照旧被图像撑爆(design-notes/vision-window.md §2.1)。
  // 只在这一个地方剪;下面的 overflow 重试路径读同一个 snapshot,会自动受益。
  runtimeContextState.currentStep = step;
  readDedup.beginStep(step);
  const visionKeepN = visionKeep();
  if (visionKeepN > 0 && historyManager.pruneVisionWindow({ keep: visionKeepN, batch: visionBatch(), step })) {
    rebuildHistoryIndexes();
    onContextUpdate?.();
  }
  // 图片按轮次淘汰:上一个真实用户轮及更早的工具图换成文字卡,当前轮内保留原图。
  // 先于总量预算跑(预算只兜底「当前轮内」仍然过多的图)。同样要通知 readDedup。
  if (imageTurnAgingEnabled() && historyManager.ageToolImages() > 0) {
    rebuildHistoryIndexes();
    readDedup.markContextChanged();
    onContextUpdate?.();
  }
  // 请求体字节预算(上限来源见 context/request-limit.ts,触发线 = 上限 × 0.8):超线且去图即可达标时,
  // 让模型把图描述成文字卡替换原图(卡片带路径,可 read_file 重读)。同样必须在 trim 之前;
  // 被换掉的图要通知 readDedup,否则模型重读同一路径会被去重提示挡回。
  const byteLimit = requestByteLimit(requestBaseURL);
  if (byteLimit > 0) {
    let reliefAnnounced = false;
    const relief = await relieveRequestBytes({
      historyManager,
      tools: activeTools,
      limitBytes: byteLimit,
      extraBytes: sessionStateText ? Buffer.byteLength(sessionStateText, 'utf8') : 0,
      includeScreenFrames: true,
      signal,
      describe: createImageDescriber(modelRunner),
      onStart: (info) => {
        reliefAnnounced = true;
        hooks.onImageRelief?.({ phase: 'start', ...info });
      },
    });
    if (reliefAnnounced) {
      hooks.onImageRelief?.({
        phase: 'done',
        replaced: relief.replaced,
        described: relief.described,
        bytesBefore: relief.bytesBefore,
        bytesAfter: relief.bytesAfter,
      });
    }
    if (relief.replaced > 0) {
      emitTrace('compact', {
        source: 'request_bytes',
        reason: 'describe_images',
        compacted: false,
        replaced: relief.replaced,
        described: relief.described,
        estimateBefore: relief.bytesBefore,
        estimateAfter: relief.bytesAfter,
      });
      rebuildHistoryIndexes();
      readDedup.markContextChanged();
      onContextUpdate?.();
    }
  }
  const compactStartedAt = Date.now();
  const trimResult = await contextTrimmer.trim({
    mode: scheduler ? 'scheduled' : 'fallback',
    history: historyManager.snapshot(),
    step,
    tools: activeTools,
    ephemeralTokens: ephemeralTokenEstimate(),
    signal,
  });
  historyRebuilt = trimResult.kind === 'rebuild';
  if (trimResult.kind === 'rebuild' || trimResult.kind === 'content') readDedup.markContextChanged();
  const trimStats = trimResult.kind === 'aborted' ? {} : trimResult.stats;
  if (scheduler && trimStats.compactHistoryCalled) {
    emitTrace('compact', {
      source: 'automatic',
      reason: 'scheduled',
      historyRebuilt,
      durationMs: Date.now() - compactStartedAt,
    });
  } else if (!scheduler && trimResult.kind !== 'aborted' && trimStats.reason) {
    emitTrace('compact', {
      source: 'automatic_fallback',
      reason: trimStats.reason,
      compacted: trimStats.compacted,
      historyRebuilt,
      estimateBefore: trimStats.estimateBefore,
      estimateAfter: trimStats.estimateAfter,
      durationMs: Date.now() - compactStartedAt,
    });
  }
  if (historyRebuilt) {
    rebuildHistoryIndexes();
    if (!opts.suppressSessionState) sessionStateText = ctx.buildSessionStateReminder();
    hooks.onHistoryRebuilt?.();
  }

  hooks.onStepStart?.();
  const stream: ModelStreamState = { mode: 'idle', gotText: false, lastChar: '' };
  const onText = (text: string): void => {
    hooks.onText?.(text);
    stream.mode = 'text';
    stream.gotText = true;
    if (text) stream.lastChar = text[text.length - 1];
  };
  const onToolCall = (name: string): void => {
    // 注意:不能在这里因工具名到达就发 onTextEnd。部分 OpenAI 兼容网关会在同一响应里
    // 交错下发 content 与 tool_calls delta(文字流到一半先到工具名,后续 content 才补完)。
    // 流中即发 onTextEnd 会让 UI 在词中间硬换行并封死 markdown 段(「继续通读:d / ispatcher」
    // 断词 bug)。onToolCall 此刻只驱动「生成中」spinner;正文收尾换行统一由流末
    // (tool-turn / run-coordinator)依据 stream.lastChar 发一次 onTextEnd,届时全部 content 已到齐。
    // 新任务或收到引导后的首步，从 tool-turn 发开场后的工具状态。
    if (!input.opening) hooks.onToolCall?.(name);
  };

  let result: ChatResult;
  const modelStartedAt = Date.now();
  const provider = ctx.safeProviderId(requestBaseURL);
  emitTrace('model_start', { model: requestModel, provider });

  const backgroundReview = opts.subAgentMode ? '' : reviewReminder();
  const buildRequestHistory = (): ChatMessage[] => {
    const live = opts.isCapsuleVoice?.() === true;
    const remainingSteps = maxSteps - step;
    const ephemeralReminder = [
      backgroundReview,
      // 主 agent 的正文纪律(Silent work)不在这里,而是排在数组最末:见下方最后一项的注释。
      // 首轮与引导开场由各自的动态段负责;子 agent 由委派提示约束静默。
      // 仅 step 0：就近重申 Answer-first，并保留「开场一句」这条祈使要求。
      // 859b974 曾把它改写成条件句（only when ... needs a user decision or complex），
      // 于是「清晰的小改动」全被划进「直接调工具」一档，开场白彻底消失——那句原本无条件的
      // 祈使主语在重写时丢了。这里把「先说一句」恢复成无条件的，Answer-first 只决定这一句
      // 之后是回答还是动手，不再决定说不说。
      // 「开场第一句」一个机制两种描述(initial / steering)，文案单点在 opening.ts，
      // 这里只挑 mode。分开写两段文案时曾漂移过：initial 被改成条件句导致开场白消失。
      live ? '' : buildOpeningSection(input.opening),
      // 任务契约:原始目标 + 运行中收到的修正清单(见 run-coordinator 的 buildTaskContract)。
      // 排在 liveUpdateReminder 之前——契约是判断依据,更新是增量;越靠后越显眼,所以契约在前。
      input.taskContract ?? '',
      // 就近重申 Answer-first。动机(2026-11-18):用户反馈「很简单的问题也要兜一大圈」。
      // history[0] 的 Workflow 里已有 Answer first,但它离当前决策最远,而每轮都在的
      // 具体指令(codegraph 段、知识图谱段、「Do not stop prematurely」)更容易被遵守,
      // 结果是「一句话能答的问题先跑三条 grep」。ephemeral 段不写回 history,
      // 所以这里补一次近场重申,不破坏前缀缓存。
      // 措辞刻意压到三句:这段每步都发,长一倍的禁令换不来一倍遵守度,只换 token。
      // 禁令范围收在「已有同源证据时的确认性查询」——早期写法是「核实不算回答的一部分」,
      // 过宽,会把「证据不全时的必要核查」一起禁掉;这里要求先有同源证据才允许跳过。
      // 末句把实现任务排除在外,否则会被读成「改到一半就下结论也合规」。
      // 与 Silent work 无冲突:前者管「要不要动手」,后者管「要不要说」。
      !live && (!opts.suppressOpeningAnalysis || opts.subAgentMode)
        ? '## Answer before investigating\n' +
          'For a judgment, explanation or advice (not a code change), if the evidence already sits in this ' +
          'conversation, the tool results above, or the injected project context, answer now — skip the ' +
          'confirm-again read or re-run. Look up only a fact that is genuinely missing. Code changes keep ' +
          'the normal edit-and-check loop.'
        : '',
      // 输出侧纪律。与 Silent work 分工:后者管「要不要说」,本段管「说的多胖」。
      // 必须常驻(不做 step 条件):要约束的正是 step 0 的开场句与最终报告,恰是 Silent work 的盲区。
      // 文本在 agent/output-discipline.ts 单点维护(可单测),避免与其它段各自漂移。
      !live && (!opts.suppressOpeningAnalysis || opts.subAgentMode) && config.outputDiscipline
        ? buildOutputDisciplineSection()
        : '',
      remainingSteps <= 3
        ? `## Step budget warning\nOnly ${remainingSteps} step(s) remain before the hard step limit (${maxSteps}). ` +
          'Stop opening new lines of exploration NOW. Wind down: finish the current tool call if any, then use the remaining step(s) to produce your final summary — what you found, key files/evidence, and what remains undone. A terse partial report is far better than being cut off mid-work.'
        : '',
      historyRebuilt
        ? '## Post-compaction recovery\nContext was compacted before this request. Recover first, in this order:\n' +
          '1. Read the session summary at the top of the history: `## Completed` is done — do not redo or re-verify it; `## In Progress` / `## Next Steps` say where work stopped and what is next.\n' +
          '2. Read `## Session state` below (refreshed from notes.md / gui-actions.log): the active plan is authoritative — `[x]` steps are done, resume from the first `[ ]`. `## Compaction Snapshot` is the checkpoint written at this compaction. `## GUI actions` lists every GUI action already performed with its result: do not repeat one that appears there, unless the latest screenshot contradicts it (the screenshot wins — treat that line as attempted but unverified).\n' +
          (sessionStateText
            ? ''
            : '(No active plan or snapshot in notes.md — reconstruct progress from the summary; treat its `## Completed` as ground truth.)\n') +
          '3. Before any file edit, read_file the target fresh for its current hash — never edit from pre-compaction memory.\n' +
          '4. Before re-running a search/read you think you already did, check the summary and notes first; repeat only if the result is genuinely missing or the target changed.'
        : '',
      sessionStateText,
      // R18:每轮静默召回。放在 R17 尾注之前:尾注说的是「刚变了什么」(时间上最新),
      // 召回说的是「这轮可能用得上什么」(topic 相关),新的信息靠后更能被看见。
      input.memoryRecall ?? '',
      // 短路径优化:已知名文件近因提示(见 mentioned-files.ts)。放在召回段之后:
      // 它是本 turn 的任务级事实,靠后位置对弱指令遵循模型更可见。
      input.mentionedFilesReminder ?? '',
      // R17:会话内记忆尾注。它是最"新"的信息,且每轮可能不同,所以排在固定段之后。
      opts.memoryTail ?? '',
      input.liveUpdateReminder ?? '',
      input.noProgressReminder ?? '',
      // 范围不由首轮预判固定：每批工具结果都可能揭示真正的直接依赖。
      // 只重估下一步所需信息，不要求模型另发状态或写一份任务规模报告。
      !live && step > 0
        ? '## Scope calibration\n' +
          'Check against the latest goal. For exhaustive requests, cover every remaining item before claiming completion; report any gaps. Finish when all requirements are met. ' +
          'Act on sufficient evidence; if enough to implement, edit now. Otherwise the next read must resolve a named unknown ' +
          'that could change the next action or supply required coverage or verification. If a method yields no progress, ' +
          'switch source, method or granularity rather than repeating equivalent searches. If blocked, state the gap. ' +
          'For code changes, adjust scope only for actual dependencies revealed by the latest tool results; ' +
          'refine the plan if cross-component dependencies expand the work.'
        : '',
      // Silent work 必须**排在最后**。本段内容是定长几行,而 sessionState(notes/计划/GUI 动作)、
      // 记忆召回、尾注都会随会话变长——排在它们之前时,长上下文里它会被几千字动态内容
      // 挤成背景噪声,表现为「前两轮守规矩、十几轮后开始逐条汇报」(段文本见 output-discipline.ts)。
      // 它不写回 history,挪位置不影响前缀缓存。
      live
        ? '## Live voice — direct execution\nAct immediately on clear authorized requests. No preamble, steering acknowledgement or progress narration. Apply corrections before acting. Keep approvals and clarifications. Verify the outcome and report briefly.'
        : (!opts.suppressOpeningAnalysis || opts.subAgentMode) && step > 0 && !input.opening
          ? buildSilentWorkSection()
          : '',
      // 子代理没有主线的开场分析；把执行纪律固定放在每步请求最末，优先减少
      // 重复探索与不必要的验证。它只进请求，不写回 history，也不改动父会话前缀。
      opts.subAgentMode
        ? '## Sub-agent shortest reliable path\n' +
          'Use the facts in the delegation and shared context; do not rediscover them. Choose the next action that directly advances the delegated sub-task. ' +
          'Once the owning code and intended change are clear, edit immediately — do not open more files for reassurance. ' +
          'Keep the change within the delegated scope, satisfy all required checks, otherwise run only the smallest relevant check once, and return your concise result when done.'
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    // 快照必须统计真实请求里的整段临时 system，而不只是 memory/session 两段。
    // 放在这里统一更新：首次请求与 overflow 重建都会经过，UI 不会拿旧一段继续外推。
    runtimeContextState.ephemeralText = ephemeralReminder || undefined;
    onContextUpdate?.();
    // 只替换本次请求的系统消息，文字引导切回普通模式时仍读原历史。
    const request = compactOverlappingReads(history);
    if (live && opts.liveSystemPrompt && request[0]?.role === 'system') {
      const head: ChatMessage = { ...request[0], content: opts.liveSystemPrompt() };
      return [head, ...request.slice(1), { role: 'system', content: ephemeralReminder }];
    }
    return ephemeralReminder ? [...request, { role: 'system', content: ephemeralReminder } as ChatMessage] : request;
  };
  let requestHistory = buildRequestHistory();
  // 每次真正发请求前刷新：overflow 去图/压缩会替换 requestHistory，锚点不能钉在首次尝试上。
  let requestEphemeral = '';
  let requestHistoryLen = history.length;
  let requestBaseRaw = 0;

  let stepPromptEst = estimatePromptTokens(requestHistory, activeTools, runtimeContextState.correction);
  const reportLive = (progress: { completionTokens: number; promptTokens?: number; cachedTokens?: number }): void => {
    // 流式首包可能已带真实 prompt usage：立刻钉住锚点，GUI 不能继续显示旧一轮的累计值。
    if (progress.promptTokens && progress.promptTokens > 0) {
      runtimeContextState.promptAnchor = {
        measuredPromptTokens: progress.promptTokens,
        baseRaw: requestBaseRaw,
        historyLen: requestHistoryLen,
        tools: activeTools,
        ephemeralText: requestEphemeral,
      };
    }
    const completedUsage = usageMeter.snapshot();
    const curPrompt = progress.promptTokens ?? stepPromptEst;
    const curCached =
      progress.cachedTokens ??
      (cacheState.providerCacheSeen ? Math.min(cacheState.lastStepPromptTokens, curPrompt) : 0);
    hooks.onLiveUsage?.({
      promptTokens: (completedUsage?.promptTokens ?? 0) + curPrompt,
      completionTokens: (completedUsage?.completionTokens ?? 0) + progress.completionTokens,
      totalTokens: (completedUsage?.totalTokens ?? 0) + curPrompt + progress.completionTokens,
      cachedTokens: (completedUsage?.cachedTokens ?? 0) + curCached,
    });
  };
  reportLive({ completionTokens: 0 });
  const chatHandlers = {
    onText,
    onToolCall,
    onProgress: reportLive,
    onRetry: (retry: { attempt: number; nextAttempt: number; waitMs: number; code: string }) => {
      emitTrace('model_retry', {
        model: requestModel,
        provider,
        attempt: retry.attempt,
        nextAttempt: retry.nextAttempt,
        waitMs: retry.waitMs,
        code: retry.code,
      });
      // 退避最长可到 30s、最坏累计数分钟。只写 trace 的话用户看到的就是「卡住不动」,
      // 与「直接报错终止」一样不可解释 —— 所以同时转达给宿主做可见反馈。
      hooks.onModelRetry?.(retry);
    },
  };
  const runChatOnce = async (): Promise<ChatResult> => {
    // buildRequestHistory 还包含策略/步骤/恢复提醒，不能只取 memory/session 两段。
    const appended = requestHistory.length > history.length ? requestHistory[requestHistory.length - 1] : undefined;
    requestEphemeral = appended?.role === 'system' && typeof appended.content === 'string' ? appended.content : '';
    requestHistoryLen = requestEphemeral ? requestHistory.length - 1 : requestHistory.length;
    requestBaseRaw = estimatePromptTokens(requestHistory, activeTools);
    // 让共享快照与真实请求使用同一份完整临时上下文，实测锚点才会命中。
    runtimeContextState.ephemeralText = requestEphemeral || undefined;
    try {
      return await modelRunner.run({ history: requestHistory, handlers: chatHandlers, tools: activeTools }, signal);
    } catch (error) {
      const errorValue =
        error && typeof error === 'object'
          ? (error as { status?: number; code?: string; name?: string; message?: string; cause?: unknown })
          : undefined;
      emitTrace('model_end', {
        model: requestModel,
        provider,
        status: signal?.aborted ? 'aborted' : 'error',
        code:
          typeof errorValue?.status === 'number'
            ? `HTTP_${errorValue.status}`
            : // 构造器名优先于 `name`:SDK 的 APIError 家族 err.name 恒为 'Error'(无信息量),
              // 构造器名才分得出 APIConnectionError(建连失败)/ APIError(流内报错)。
              (errorValue?.code ??
              (error as { constructor?: { name?: string } } | undefined)?.constructor?.name ??
              errorValue?.name ??
              'MODEL_ERROR'),
        // 取证用:错误文案与 cause 链上的 errno。没有这两项时,trace 只留一个 'Error',
        // 事后无法判断到底是 DNS 失败、连接被拒还是 TLS 握手失败(实测踩过)。
        message: typeof errorValue?.message === 'string' ? errorValue.message.slice(0, 300) : undefined,
        causeCode: traceCauseCode(error),
        durationMs: Date.now() - modelStartedAt,
      });
      throw error;
    }
  };

  try {
    result = await runChatOnce();
  } catch (error) {
    if (
      signal?.aborted ||
      (error instanceof Error && (error.name === 'AbortError' || error.name === 'APIUserAbortError'))
    ) {
      cancellationLifecycle.restore();
      turnLifecycle.markAborted();
      return { kind: 'aborted', result: turnLifecycle.buildAbortedResult() };
    }
    // 字节拒收的学习 + 描述重试:token 估算远低于窗口却被判超长 → 上游限的是请求体字节数。
    // 记下这次失败请求的字节数作为上限(取历史最小值),再按 0.8 线把图描述成文字卡后重试一次。
    let byteResult: ChatResult | undefined;
    if (!overflowRetried && isContextLengthError(error)) {
      const winTokens = ctx.config.contextWindowTokens;
      const tokenEst = estimatePromptTokens(requestHistory, activeTools);
      if (!(winTokens > 0 && tokenEst >= winTokens * 0.5)) {
        const failingBytes = estimateRequestBytes(requestHistory, activeTools);
        const learned = learnRequestByteLimit(requestBaseURL, failingBytes);
        let reliefAnnounced = false;
        const relief = await relieveRequestBytes({
          historyManager,
          tools: activeTools,
          limitBytes: learned,
          extraBytes:
            requestHistory.length > history.length ? failingBytes - estimateRequestBytes(history, activeTools) : 0,
          includeScreenFrames: true,
          signal,
          describe: createImageDescriber(modelRunner),
          onStart: (info) => {
            reliefAnnounced = true;
            hooks.onImageRelief?.({ phase: 'start', ...info });
          },
        });
        if (reliefAnnounced) {
          hooks.onImageRelief?.({
            phase: 'done',
            replaced: relief.replaced,
            described: relief.described,
            bytesBefore: relief.bytesBefore,
            bytesAfter: relief.bytesAfter,
          });
        }
        emitTrace('compact', {
          source: 'overflow_retry',
          reason: 'request_bytes',
          compacted: false,
          limit: learned,
          relief: relief.reason,
          replaced: relief.replaced,
          described: relief.described,
          estimateBefore: failingBytes,
          durationMs: Date.now() - modelStartedAt,
        });
        if (relief.replaced > 0) {
          rebuildHistoryIndexes();
          readDedup.markContextChanged();
          requestHistory = buildRequestHistory();
          stepPromptEst = estimatePromptTokens(requestHistory, activeTools, runtimeContextState.correction);
          try {
            byteResult = await runChatOnce();
          } catch (retryError) {
            // 去图后仍被判超长:说明还有文本压力,回落到下面的摘要路径(图已换成卡片)。
            if (signal?.aborted || !isContextLengthError(retryError)) throw retryError;
          }
        }
      }
    }
    // 上游按请求体字节数拒收(而非 token):本地估算远低于窗口、history 里却有大图 → 病因是图。
    // 字节 governor 已先把旧图(含旧屏幕帧)换成卡片；若仍超限，继续落到下方的文本 compact，
    // 不能因历史上已有占位就放弃恢复，否则会话会永久卡死。
    const oversizedImages =
      !byteResult && !overflowRetried && isContextLengthError(error) ? countOversizedImages(history) : 0;
    const overflowLocalEstimate = oversizedImages > 0 ? estimatePromptTokens(requestHistory, activeTools) : 0;
    const overflowWindow = ctx.config.contextWindowTokens;
    if (byteResult) {
      // 已由上面的字节预算路径重试成功。
      overflowRetried = true;
      result = byteResult;
    } else if (oversizedImages > 0 && !(overflowWindow > 0 && overflowLocalEstimate >= overflowWindow * 0.5)) {
      overflowRetried = true;
      const stripped = historyManager.stripOversizedImages();
      emitTrace('compact', {
        source: 'overflow_retry',
        reason: 'strip_oversized_images',
        compacted: false,
        stripped,
        estimateBefore: overflowLocalEstimate,
        durationMs: Date.now() - modelStartedAt,
      });
      if (stripped === 0) throw error;
      rebuildHistoryIndexes();
      readDedup.markContextChanged();
      requestHistory = buildRequestHistory();
      stepPromptEst = estimatePromptTokens(requestHistory, activeTools, runtimeContextState.correction);
      result = await runChatOnce();
    } else if (!overflowRetried && isContextLengthError(error)) {
      overflowRetried = true;
      // 第一道:摘要既压不掉保留区里的图,又白花一次 LLM 调用。先把除最新一张外的非屏幕帧图
      // 换成文字卡,直接重试;只有「去图后仍被判超长」才说明是文本本身的问题,再走摘要。
      let reliefResult: ChatResult | undefined;
      const relieved = historyManager.enforceImageBudget({ maxChars: 1 });
      if (relieved > 0) {
        emitTrace('compact', {
          source: 'overflow_retry',
          reason: 'relieve_images',
          compacted: false,
          stripped: relieved,
          durationMs: Date.now() - modelStartedAt,
        });
        rebuildHistoryIndexes();
        readDedup.markContextChanged();
        requestHistory = buildRequestHistory();
        stepPromptEst = estimatePromptTokens(requestHistory, activeTools, runtimeContextState.correction);
        try {
          reliefResult = await runChatOnce();
        } catch (retryError) {
          if (signal?.aborted || !isContextLengthError(retryError)) throw retryError;
        }
      }
      if (reliefResult) {
        result = reliefResult;
      } else {
        // 跨 step 断路器:runModelTurn 的 overflowRetried 每 step 重置,挡不住「每步 400 → 每步摘要」。
        // 同一用户轮(turnId)内摘要过一次仍被拒,说明摘要救不了,直接抛错,不再循环。
        const breakerTurnId = turnLifecycle.traceTurnId;
        if (breakerTurnId !== undefined) {
          const prior = runtimeContextState.overflowCompaction;
          const count = prior && prior.turnId === breakerTurnId ? prior.count : 0;
          if (count >= 1) {
            emitTrace('compact', {
              source: 'overflow_retry',
              reason: 'breaker_open',
              compacted: false,
              priorCompactions: count,
              durationMs: Date.now() - modelStartedAt,
            });
            throw error;
          }
          runtimeContextState.overflowCompaction = { turnId: breakerTurnId, count: count + 1 };
        }
        const rawEstimate = estimatePromptTokens(requestHistory, activeTools);
        if (rawEstimate > 1_000) {
          const calibration = ctx.updateTokenCalibration(
            requestBaseURL,
            requestModel,
            activeTools,
            rawEstimate,
            ctx.config.contextWindowTokens,
          );
          runtimeContextState.correction = calibration.correction;
          runtimeContextState.calibrationSamples = calibration.samples;
        }
        const overflowResult = await contextTrimmer.trim({
          mode: 'overflow',
          history: historyManager.snapshot(),
          step,
          tools: activeTools,
          ephemeralTokens: ephemeralTokenEstimate(),
          signal,
        });
        const overflowStats = overflowResult.kind === 'aborted' ? {} : overflowResult.stats;
        emitTrace('compact', {
          source: 'overflow_retry',
          reason: overflowStats.reason ?? 'noop',
          compacted: overflowStats.compacted === true,
          estimateBefore: overflowStats.estimateBefore,
          estimateAfter: overflowStats.estimateAfter,
          durationMs: Date.now() - modelStartedAt,
        });
        if (overflowResult.kind === 'none' || overflowResult.kind === 'aborted') throw error;
        if (overflowResult.kind === 'rebuild') {
          historyRebuilt = true;
          rebuildHistoryIndexes();
          hooks.onHistoryRebuilt?.();
        }
        requestHistory = buildRequestHistory();
        stepPromptEst = estimatePromptTokens(requestHistory, activeTools, runtimeContextState.correction);
        result = await runChatOnce();
      }
    } else {
      throw error;
    }
  }

  emitTrace('model_end', {
    model: requestModel,
    provider,
    status: 'success',
    durationMs: Date.now() - modelStartedAt,
    promptTokens: result.usage?.promptTokens,
    completionTokens: result.usage?.completionTokens,
    totalTokens: result.usage?.totalTokens,
    cachedTokens: result.usage?.cachedTokens,
    reasoningTokens: result.usage?.reasoningTokens,
  });
  runtimeContextState.lastUsage = result.usage;
  usageMeter.add(result.usage);
  // P1:per-step 用量落盘(失败静默,见 appendUsage)。estimatedTotal 用本次裸估算,
  // 供 /stats 校验估算偏差。
  const record = toUsageRecord(step, 'main', result.usage, stepPromptEst);
  const sessionId = getCurrentSessionId();
  if (record && sessionId) getActiveSessionStore().appendUsage(sessionId, record);
  // 全局跨工作空间账本(/usage 按天汇总);best-effort,见 global-usage.ts。
  if (result.usage && sessionId) {
    appendGlobalUsage({
      workspace: getWorkspaceRoot(),
      model: requestModel,
      phase: 'main',
      sessionId,
      input: result.usage.promptTokens,
      output: result.usage.completionTokens,
      cached: result.usage.cachedTokens,
      reasoning: result.usage.reasoningTokens,
      cacheCreation: result.usage.cacheCreationTokens,
    });
  }
  if (result.usage) {
    cacheState.lastStepPromptTokens = result.usage.promptTokens;
    if (result.usage.cachedTokens > 0) cacheState.providerCacheSeen = true;
  }
  if (result.usage?.promptTokens && result.usage.promptTokens > 100) {
    const estimated = requestBaseRaw;
    const updated = ctx.updateTokenCalibration(
      requestBaseURL,
      requestModel,
      activeTools,
      estimated,
      result.usage.promptTokens,
    );
    runtimeContextState.correction = updated.correction;
    runtimeContextState.calibrationSamples = updated.samples;
    // 钉住底栏用量条:此刻 requestHistory == 真实发出的请求,实测 promptTokens 是它的真实大小。
    // 记录基线裸估算/history 长度/工具集/ephemeral,供底栏对随后增长的消息做精确外推。
    runtimeContextState.promptAnchor = {
      measuredPromptTokens: result.usage.promptTokens,
      baseRaw: estimated,
      historyLen: requestHistoryLen,
      tools: activeTools,
      ephemeralText: requestEphemeral,
    };
  }
  if (!input.opening || !result.toolCalls.length) hooks.onChatDone?.();
  onContextUpdate?.();

  return { kind: 'result', result, stream };
}
