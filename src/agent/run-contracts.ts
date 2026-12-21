import type OpenAI from 'openai';
import type { ChatMessage, ChatUsage, ToolCallRef } from '../llm/index.js';
import type { PermissionCheckOptions } from '../permissions/index.js';
import type { CompactProgressEvent, ContextState } from '../session/compact.js';
import type { AgentTraceEvent, AgentTurnTrace } from '../session/trace.js';
import type { ToolOutcome } from '../tools/registry.js';
import type { AgentRuntimeContext } from './runtime-context.js';
import type { AgentPipeline, AgentStageImplementation, AgentStageName } from './stages/contracts.js';

/** 工具调用渲染所需的稳定视图。 */
export interface ToolCallView {
  name: string;
  arguments: string;
  id: string;
}

/** Agent 循环的展示副作用接缝；所有方法均可选。 */
export interface AgentHooks {
  onText?: (delta: string) => void;
  onToolCall?: (name: string) => void;
  onStepStart?: () => void;
  /**
   * 上下文压缩导致 history 被原地重建后触发(每个 step 至多一次,overflow 重试重建时也会触发)。
   * 展示层据此收口压缩前的工具调用批次,使压缩后的工具调用另起新批,
   * 而不是并入压缩行之前那个仍未 flush 的 currentBatch。
   */
  onHistoryRebuilt?: () => void;
  /**
   * 上下文压缩的生命周期(start → done),自动路径与手动 /compact 都经此上报。
   *
   * 终端此刻已有自己的「压缩中」spinner 与压缩行(contentWrite),这个钩子是给
   * 无 layout 的宿主(stdio host → work-app)用的:它们看不到 layout 输出,
   * 没有这条钩子就只能靠上下文百分比莫名其妙地掉一截去猜发生过压缩。
   */
  onCompactProgress?: (event: CompactProgressEvent) => void;
  onLiveUsage?: (usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cachedTokens?: number;
  }) => void;
  onChatDone?: () => void;
  /** 一次 chat 失败后即将退避重试(429/5xx/网络错/流中途故障)。宿主可据此给出可见反馈,
   *  否则用户面对的是长达数十秒的「无解释等待」。 */
  onModelRetry?: (info: { attempt: number; nextAttempt: number; waitMs: number; code: string }) => void;
  /** 请求体字节预算触发的「图片 → 文字卡」压缩。start 在描述请求发出前,done 在替换完成后(replaced=0 表示未改动)。 */
  onImageRelief?: (
    info:
      | { phase: 'start'; images: number; bytes: number }
      | { phase: 'done'; replaced: number; described: number; bytesBefore: number; bytesAfter: number },
  ) => void;
  onTextEnd?: () => void;
  onToolHeader?: (tc: ToolCallRef) => void;
  onToolStart?: (name: string) => void;
  onToolOutput?: (tc: ToolCallRef, chunk: string) => void;
  onToolDone?: () => void;
  onToolResult?: (
    tc: ToolCallRef,
    output: string,
    parsed: Record<string, unknown> | null,
    preWriteOld: string | null,
    editStartLine: number,
    /** edit_file replacements[] 模式:每个替换段一个 diff hunk;缺省按单段 old/new 渲染。 */
    multiHunks?: ReadonlyArray<{ oldStr: string; newStr: string; startLine: number }>,
    /**
     * 本次调用的结构化结局。展示层（尤其 host → GUI）需要 status/code/changedFiles 才能
     * 准确表达「成功 / 失败 / 被拒 / 已中断」与「改了几个文件」——没有它就只能靠在 output
     * 上做字符串前缀嗅探（'错误:' / 'CHANGE_CONFLICT'），既漏判又会误判。可选参数，旧调用点不受影响。
     */
    outcome?: ToolOutcome,
  ) => void;
  onToolBatchEnd?: () => void;
  /** D3: after each committed tool batch, checkpoint full history for resume. */
  onCheckpoint?: (history: ChatMessage[]) => void;
  onNoReply?: () => void;
  onMaxSteps?: () => void;
  /** 同一失效参数连续五次出现在相邻模型步，harness 熔断收口；宿主据此显示可见原因。 */
  onStalled?: (info: { tool: string; code: string }) => void;
  onAbort?: () => void;
  onDone?: (elapsedMs: number, usage?: ChatUsage) => void;
}

/** OpenAI content array 的受支持子集；name/attachment 仅供会话回放，transport 发送前剔除。 */
export type ContentPart =
  | { type: 'text'; text: string; name?: string; attachment?: boolean; truncated?: boolean }
  | { type: 'image_url'; name?: string; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } };

/**
 * 'stalled':同一组确定失效的工具参数连续五次出现在相邻模型步，harness 主动收口。
 * 它既不是完成也不是用户中断——本轮没推进,但也不能再花钱重试。
 */
export type AgentTerminationReason = 'completed' | 'aborted' | 'max_steps' | 'stalled';

export interface AgentRunResult {
  completed: boolean;
  terminationReason: AgentTerminationReason;
  finalText: string | null;
  usage?: ChatUsage;
  changedFiles?: string[];
  /**
   * 本轮**显式编辑**过的文件（write_file/edit_file，op 以 `changeset:` 开头）。
   *
   * 与 `changedFiles` 的区别：后者含 run_command/MCP 触发的工作区差量——打一次包就是
   * 几千个产物。界面「本轮改动」只该列前者；编排治理、trace、headless JSON 仍用后者，
   * 因为那里关心的是「工作区到底变了什么」。
   */
  editedFiles?: string[];
}

export interface AgentRunOptions {
  history: ChatMessage[];
  /** Drain live user updates at model/tool boundaries; coordinator preserves tool-call/result adjacency before appending them. */
  drainUserMessages?: () => Array<string | ContentPart[]>;
  pipeline?: AgentPipeline;
  stageOverrides?: Partial<Record<AgentStageName, AgentStageImplementation>>;
  userInput: string | ContentPart[];
  signal?: AbortSignal;
  onContextUpdate?: () => void;
  hooks: AgentHooks;
  maxSteps?: number;
  toolsOverride?: OpenAI.Chat.Completions.ChatCompletionTool[];
  runtimeAllowedToolNames?: ReadonlySet<string>;
  contextState?: ContextState;
  /** D3: resume — do not append userInput as a new user turn; loop starts from existing history. */
  continueFromHistory?: boolean;
  runtimeContext?: AgentRuntimeContext;
  permissionPrompt?: PermissionCheckOptions['prompt'];
  onTrace?: (trace: AgentTurnTrace) => void;
  onTraceEvent?: (event: AgentTraceEvent) => void;
  traceContext?: { sessionId?: string; turnId?: number };
  onToolOutcome?: (tool: string, args: Record<string, unknown>, outcome: ToolOutcome) => void;
  /** 仅关闭面向用户的开场与正文展示；通用执行纪律仍由 subAgentMode 保留。 */
  suppressOpeningAnalysis?: boolean;
  /** 仅在消费最新消息后读取，允许文字引导恢复普通模式。 */
  isCapsuleVoice?: () => boolean;
  /** 宿主为本轮懒构建 Live 系统提示，不写入共享历史。 */
  liveSystemPrompt?: () => string;
  suppressSessionState?: boolean;
  /** 子代理使用同一内核、独立工作面；每一步末尾重申最短可靠路径。 */
  subAgentMode?: boolean;
  /** 委派包装存在时，仍以原始子任务文本判断精确完成路径。 */
  shortPathInput?: string;
  /** 子 trace 写入父会话时携带的调用关联标识。 */
  subAgentCallId?: string;
  /**
   * R17:会话内记忆尾注。由调用方每个用户轮现算一次(基线差分),作为 ephemeral
   * system 段追加在 history 末尾——**绝不重建 history[0]**,否则整段对话的前缀缓存每轮失效。
   * 空串/undefined 时零注入。
   */
  memoryTail?: string;
  /**
   * R18:每轮静默召回段,由调用方按本用户轮文本现算(见 memory/turn-recall.ts)。
   *
   * 与 memoryTail 同一形态(调用方算、core 只负责拼),而不是在 core 里现算:
   * ① core 不读记忆库 —— 否则每个 agent 单测都会去读真实的 `~/.mocode/memory.jsonl`,
   *    测试失去隔离性,而且测试断言会被本机记忆内容污染;
   * ② spawn 经 delegation 复用父 agent 已筛好的记忆，不重复检索；无 delegation 的
   *    直接调用天然零注入，避免每个嵌入调用都读全库。
   * 空串/undefined 时零注入。
   */
  memoryRecall?: string;
  /**
   * 短路径优化:已知名文件提示,由 core 入口从本用户轮文本**确定性提取**(见
   * mentioned-files.ts)后传入,作为 ephemeral 段拼接。任务内近因提示对弱指令遵循
   * 模型比系统提示中段规则更有效(eval trace 实测:冷启动首改前 3 请求 → 2)。
   * 空串/undefined 时零注入。
   */
  mentionedFilesReminder?: string;
}
