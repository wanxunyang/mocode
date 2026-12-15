/** 工具执行时收到的运行时上下文(可选)。不用的工具可忽略。 */
import type OpenAI from 'openai';

/** add_tool_groups 的参数：groups/tools 都可以混放簇名或单个工具名。 */
export interface ToolActivationRequest {
  groups?: readonly string[];
  tools?: readonly string[];
}

export interface ToolActivationResult {
  added: string[];
  already: string[];
  rejected: string[];
  activated: string[];
}

export type ToolActivationCallback = (request: ToolActivationRequest) => ToolActivationResult;

export interface ToolContext {
  /** add_tool_groups 激活本会话按需工具；由 agent coordinator 注入。 */
  activateTools?: ToolActivationCallback;
  /** agent 循环的 abort signal(用户 Ctrl+C 中断当前轮)。长任务工具(run_command/web_fetch)
   * 挂监听:abort 即取消(杀子进程 / 取消 fetch),让中断跟手而非等命令跑完或超时。
   * 子 agent 透传主 signal:主 Ctrl+C 树杀子 agent(经 task→spawnAgent→runAgentCore→executeTool)。 */
  signal?: AbortSignal;
  /** 本次调用的 tool_call id(编排型工具用,如 sub-agent 把主侧批次与子 agent 关联渲染)。 */
  callId?: string;
  /** 可选的工具实时输出观察者(用于 run_command 等流式输出工具)。 */
  onOutput?: (chunk: string) => void;
  /**
   * 产生本次 tool_call 时的 effective allow-list（step policy/父上限/skill deny 的交集）。
   * 编排器/skill 只能据此缩小子执行面，不能读取后来扩容后的全局状态。未由 Agent 调用时缺省 undefined。
   */
  allowedToolNames?: readonly string[];
  /**
   * 委派给编排工具的父 agent 前缀上下文：调用 sub-agent/run_skill 那一刻主 agent 的完整
   * 消息历史（含首条 system，尾于产生本次调用的 assistant tool_call 之前）+ 父 step 的
   * 不可变工具 schema。子 agent 直接以它为前缀、只在尾部追加委派消息，使命中前缀缓存、
   * 不再重复探索。仅在 Agent 调用编排工具时注入；普通工具忽略。
   */
  delegation?: {
    history: readonly OpenAI.Chat.Completions.ChatCompletionMessageParam[];
    tools: readonly OpenAI.Chat.Completions.ChatCompletionTool[];
    /** 父代理已经为本轮筛选过的记忆，子代理不重新检索或投递计数。 */
    memoryTail?: string;
    memoryRecall?: string;
    /** 子代理模型/工具/压缩事件沿用父会话 sink，保留同一追踪面。 */
    onTraceEvent?: (event: import('../session/trace.js').AgentTraceEvent) => void;
  };
  /** 当前用户 turn 的重复读 scope(#token-efficiency P2);非 agent 直接调用时缺省。 */
  readDedup?: import('./read-dedup.js').ReadDedup;
}

/** 工具风险等级(权限系统用)。 */
export type ToolRisk = 'safe' | 'confirm' | 'dangerous';

/** 工具对外部状态的主要影响；unknown 必须按最保守策略调度。 */
export type ToolEffect = 'read' | 'write' | 'process' | 'network' | 'unknown';
export type ToolConcurrency = 'parallel' | 'serial' | 'resource-locked';

/** Agent scheduling, rollback capture, and resource coordination metadata. */
export interface ToolCapabilities {
  effect: ToolEffect;
  concurrency: ToolConcurrency;
  /** 返回该调用会访问的逻辑资源键；用于细粒度锁与冲突诊断。 */
  resources?: (args: Record<string, unknown>) => string[];
  /** 编排器本身不持锁；其嵌套工具调用负责获取真实资源锁，避免父子自锁。 */
  delegatesResourceLocks?: boolean;
  /** 编排类工具(如 sub-agent)：同一轮内按 subAgentConcurrency 成批并行，而非逐个串行。 */
  parallelOrchestration?: boolean;
  supportsAbort?: boolean;
  /**
   * 声明本工具**可安全重复执行**:当一次调用返回 retryable 的瞬时失败(429/5xx/超时/网络抖动)时,
   * runtime 会在退避后自动重发,不产生重复副作用。仅对 effect 为 read/network 的幂等操作置真
   * (web_fetch GET、web_search);任何有写入/进程副作用的工具绝不能置真 —— 否则重试会重复下单、
   * 重复起进程。缺省(false)= 永不自动重试,retryable 仅作为给模型的提示信号。
   */
  idempotent?: boolean;
}

export type ToolOutcomeStatus = 'success' | 'error' | 'denied' | 'aborted';
export type ToolOutcomeCode =
  | 'OK'
  | 'UNKNOWN_TOOL'
  | 'INVALID_JSON'
  | 'INVALID_ARGUMENTS'
  | 'INVALID_TOOL_SCHEMA'
  | 'SANDBOX_DENIED'
  | 'PERMISSION_DENIED'
  | 'TOOL_DISABLED'
  | 'MODE_DENIED'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'HTTP_ERROR'
  | 'NETWORK_ERROR'
  | 'PROCESS_FAILED'
  | 'EXECUTION_ERROR'
  | 'EDIT_CONFLICT'
  | 'CHANGE_CONFLICT'
  | 'PATCH_INVALID'
  | 'POSTCONDITION_FAILED'
  | 'MCP_ERROR';

/** 可由工具私下回灌给模型的多模态附件；不得拼进 output、日志或 TUI。 */
export interface ModelImageAttachment {
  type: 'image';
  name: string;
  mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  dataUrl: string;
  detail?: 'auto' | 'low' | 'high';
}

/** 框架内部的结构化工具结果；LLM/TUI 边界仍使用 output 文本。 */
export interface ToolOutcome {
  status: ToolOutcomeStatus;
  code: ToolOutcomeCode;
  retryable: boolean;
  output: string;
  /** 仅供下一轮模型请求使用，不进入文本 history / trace。 */
  modelAttachments?: ModelImageAttachment[];
  changedFiles?: string[];
  /** Paths whose previously observed content is known stale after a conflict. */
  staleFiles?: string[];
  /** The committed transaction; diff, rollback, tracing and freshness share this identity. */
  changeSet?: import('../changeset/types.js').ChangeSetSummary;
  /** edit_file 已提交的内容恰好等于一次字面量替换，保留其余字节。 */
  exactTextReplacement?: true;
  durationMs?: number;
  /** Timing after validation, including lock acquisition and rollback capture, for run_command. */
  commandTiming?: {
    totalMs: number;
    commandMs?: number;
    workspaceBeforeMs?: number;
    workspaceAfterMs?: number;
  };
  /** LLM usage incurred inside an orchestrating tool (for example sub-agent). */
  usage?: import('../llm/index.js').ChatUsage;
}

export type ToolExecuteResult = string | ToolOutcome;

/** 工具统一接口。旧工具可继续返回字符串，由 registry 兼容包装。 */
export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  risk?: ToolRisk;
  /**
   * 在 JSON Schema 校验前就地规范化模型参数。仅用于无损兼容已知的模型输出偏差；
   * 不应补造业务值或放宽必填参数。
   */
  normalizeArguments?: (args: Record<string, unknown>) => void;
  /** 缺省时按 unknown + serial + never 保守处理。 */
  capabilities?: ToolCapabilities;
  /**
   * 按调用参数动态给出风险等级,覆盖静态 `risk`。
   *
   * 只供「一个工具承载多个语义不同的子操作」的场景(如合并后的 memory:search/list 只读无副作用,
   * save/forget 会改持久状态)。**默认不要实现**——静态 `risk` 足以覆盖绝大多数工具,动态判定
   * 会让权限面板的语义随参数漂移,难以审计。
   */
  resolveRisk?: (args: Record<string, unknown>) => ToolRisk;
  /**
   * 按调用参数动态给出调度能力,覆盖静态 `capabilities`。理由同 `resolveRisk`:
   * 仅用于合并工具,让只读子操作仍能进入读锁并发,而写子操作照旧串行。
   */
  resolveCapabilities?: (args: Record<string, unknown>) => ToolCapabilities;
  /**
   * 该次调用是否允许在 plan 模式下执行(覆盖按工具名的 `PLAN_DISABLED_TOOLS` 判定)。
   * 同样只服务合并工具:plan 模式应放行其中只读的子操作。
   */
  planAllowed?: (args: Record<string, unknown>) => boolean;
  execute: (args: Record<string, unknown>, ctx?: ToolContext) => Promise<ToolExecuteResult>;
}
