/**
 * NDJSON Host 协议（work-app ⇄ mocode-agent-host 子进程）。
 *
 * 版本策略：**只做向后兼容的加法**。新增命令/事件/字段一律只增不改；
 * 老 host 收到不认识的 type 会在 parseCommand 里被拒（fail-closed），
 * 老客户端收到不认识的事件走现有 switch 的 default 分支忽略。
 * `HOST_PROTOCOL_VERSION` 由 host 在 `runtime_ready` 里回报，客户端据此提示不匹配，
 * 而不是靠猜。
 */
export const HOST_PROTOCOL_VERSION = 4;

/** 桌面机主图谱只读查询的语义候选。文档引用既有结果节点，事实留作结果摘要。 */
export interface OwnerGraphSearchHit {
  id: string;
  score: number;
  fact?: string;
}

export interface MemorySemanticDocument {
  id: string;
  text: string;
}

export interface OwnerGraphSearchDocument extends MemorySemanticDocument {
  fact?: string;
}

export interface HostMemorySemanticQuery {
  query: string;
  documents: MemorySemanticDocument[];
  budgetMs: number;
}

export interface HostAttachment {
  name: string;
  /** 图片走 dataUrl；文档已在客户端提取为 UTF-8 文本，两种通道互斥。 */
  dataUrl?: string;
  text?: string;
  truncated?: boolean;
}

/** agent 运行模式：auto=可写可执行；plan=只读探查并产出计划。 */
export type HostMode = 'auto' | 'plan';

/**
 * 运行中追加消息的投递方式（见 HostCommand 的 run.delivery）。
 * 与 Codex 的两档同义：steer 并入本轮，next-turn 排到下一轮。
 * 没有在跑的 run 时两者等价 —— 直接开一轮。
 */
export type HostRunDelivery = 'steer' | 'next-turn';

/**
 * 会话面板动作。list/search 只读；resume 切换当前会话；fork 不改当前会话。
 * workspaces 列出 mocode 用过的全部工作空间（~/.mocode/workspaces.jsonl），
 * 供 GUI 选择「看哪个工作空间的会话」——终端每进一个目录就登记一次，这份登记是跨端共享的。
 */
export type HostSessionAction = 'list' | 'search' | 'resume' | 'fork' | 'workspaces';

/**
 * 会话列表范围。current（默认）= 本 host 的工作空间，与终端 /sessions 一致；
 * all = 扫描全局工作空间注册表，把终端在别的目录里留下的会话也列出来。
 */
export type HostSessionScope = 'current' | 'all';

/**
 * 记忆面板动作。与终端的斜杠命令一一对应：
 *   overview = /memory、health = /memory health、audit = /memory audit、
 *   profile = /memory profile、confirm/drop = /memory confirm|drop <id>、
 *   search = memory op=search 的用户面、forget = /memory forget、reflect = /reflect、
 *   graph = 知识图谱只读快照(实体 + 当前有效边,供 GUI 画关系图)。
 * anchor_detail 读取条目和各锚点状态，refresh_anchor 仅更新用户复核过的一个锚点。
 * graph_orphans 列出孤岛边建议，resolve_graph_orphan 复核版本后逐条处置。
 * 修改记忆条目或关系的操作必须由客户端二次确认后带 confirm:true 发送。
 * graph 是纯加法：老 host 不认识它会 fail-closed 拒绝，老客户端不会发它。
 */
export type HostMemoryAction =
  | 'library' | 'note' | 'history_search' | 'context' | 'generate' | 'cancel_generation'
  | 'storage' | 'clean_storage' | 'restore_entry'
  | 'overview'
  | 'health'
  | 'anchor_detail'
  | 'refresh_anchor'
  | 'graph_orphans'
  | 'resolve_graph_orphan'
  | 'audit'
  | 'profile'
  | 'graph'
  | 'confirm'
  | 'drop'
  | 'search'
  | 'forget'
  | 'reflect';

/** 设置的取值域：字符串/数字/布尔，null 只在 set 里表示「清除该键」。 */
export type HostSettingValue = string | number | boolean | null;

/** 当前工作区可引用的 Skill 和 MCP 工具名。 */
export interface HostComposerCatalog {
  skills: string[];
  mcpTools: string[];
}

export type HostCommand =
  | {
      id: string;
      type: 'run';
      /** 仅来自桌面胶囊的语音消息，普通聊天不设置。 */
      capsuleVoice?: boolean;
      backgroundReviewId?: string;
      prompt: string;
      sessionId?: string;
      attachments?: HostAttachment[];
      /** 会话恢复后、本轮开始前应用，避免恢复历史把计划模式重置成 auto。 */
      mode?: HostMode;
      /** 本轮自动批准常规工具操作。 */
      autoApprove?: boolean;
      memorySemantic?: boolean;
      /**
       * 本轮已在运行时，这条消息怎么投递（缺省 steer，旧客户端行为不变）：
       *   steer     = 并入当前 run，在下一个 step 边界被消费（Codex 的运行中 Enter）。
       *   next-turn = 排到当前 run 之后，本轮收尾后自动开下一轮（Codex 的运行中 Tab）。
       * 没有在跑的 run 时两者等价：直接开一轮。
       */
      delivery?: HostRunDelivery;
    }
  | { id: string; type: 'live_hold' }
  | { id: string; type: 'cancel' }
  /**
   * 撤回一条排到下一轮的消息（`delivery: 'next-turn'`）。
   *
   * 这种消息还没被执行过，所以「撤回」只是把它从队列里摘掉 —— 不进 history、不动当前轮。
   * `index` 是队列下标（0 = 队首，也就是下一条要跑的那条）；越界当无事发生。
   */
  | { id: string; type: 'drop_next_turn'; index: number }
  | { id: string; type: 'memory_semantic_result'; hits: string[] }
  | { id: string; type: 'compact'; focus?: string; sessionId?: string }
  /**
   * 回答一次人工介入。`submitted` 是自由文本回答（ask_human 的 input 形态），
   * 与 `selected`（从给定选项里挑一个）区分开：两者回给模型的措辞不同。
   * 旧客户端只会发 selected / cancelled，新增的取值不影响它们。
   */
  | {
      id: string;
      type: 'approval';
      approvalId: string;
      action: 'selected' | 'submitted' | 'cancelled';
      value?: string;
    }
  /** 切换 agent 模式。host 重写 history[0] 并回 `mode_changed`。 */
  | { id: string; type: 'set_mode'; mode: HostMode }
  /** 运行中切换本轮自动批准开关；立即作用于后续权限检查，并放行挂起的权限审批。 */
  | { id: string; type: 'set_auto_approve'; autoApprove: boolean }
  /**
   * 会话面板。list/search 只读(顺带列出归档会话)；resume 会切换 host 内存里的当前会话；
   * fork 从 sessionId(缺省=当前会话)复制出一份新会话，**不**切换当前会话。
   */
  | {
      id: string;
      type: 'sessions';
      action: HostSessionAction;
      /** search 关键词。 */
      query?: string;
      /** list/search 的条数上限。 */
      limit?: number;
      /** resume / fork 的源会话 id；fork 缺省用当前会话。 */
      sessionId?: string;
      /**
       * list 的扫描范围（缺省 current）。all 会读全局工作空间注册表，
       * 把 mocode 终端在别的目录留下的会话一起列出来。
       */
      scope?: HostSessionScope;
    }
  /**
   * 回滚。list 只读(轮次 + 每轮改动文件)；apply 截断对话到第 turnIndex 轮之前，
   * 并**只**还原 revertFiles 里显式列出的文件——文件还原是危险操作，
   * 默认一个都不还原，调用方必须逐个列出。
   */
  | {
      id: string;
      type: 'rollback';
      action: 'list' | 'apply';
      /** 0-based 轮次下标（与 list 返回顺序一致）。 */
      turnIndex?: number;
      revertFiles?: string[];
    }
  /** 文件改动与 unified diff 文本；turn 缺省=最近一轮，path 缺省=全部文件。 */
  | { id: string; type: 'changes'; action: 'list' | 'diff'; turn?: number; path?: string }
  /**
   * 用量：session = 某个会话的 usage.jsonl；global = 跨工作空间账本窗口（days 默认 7）。
   *
   * session 口径必须能指定 sessionId：面板命令由懒启动的 host 处理时进程内 sessionId
   * 还是空的（那字段只在 run 期间有效），不带就永远查不到。
   */
  | { id: string; type: 'usage'; scope: 'session' | 'global'; days?: number; sessionId?: string }
  /** 当前上下文占用快照；sessionId 指向未恢复的历史会话时按落盘 history 估算。 */
  | { id: string; type: 'context_usage'; sessionId?: string }
  | { id: string; type: 'composer_catalog' }
  /** 记忆面板。写操作需带 confirm:true。 */
  | {
      id: string;
      type: 'memory';
      action: HostMemoryAction;
      storageTokens?: string[];
      generation?: { kind: string; question: string; sources: Array<{ id: string; text: string }> };
      memorySemantic?: boolean;
      query?: string;
      entryId?: string;
      entryScope?: 'global' | 'project';
      anchorToken?: string;
      reviewToken?: string;
      limit?: number;
      confirm?: boolean;
    }
  /**
   * 运行时设置。get 返回当前快照；set 应用 patch 并持久化到 ~/.mocode/config，
   * 应答 `settings_state`。调用方负责重启 host 让启动期固化的项生效。
   */
  | { id: string; type: 'settings'; action: 'get' | 'set'; patch?: Record<string, HostSettingValue> }
  /** 独立提交信息生成；只消费调用方提供的暂存 diff，绝不进入任务 history 或执行 git。 */
  | {
      id: string;
      type: 'commit_message';
      diff: string;
      stat: string;
      files: string[];
      truncated?: boolean;
      language?: 'zh-CN' | 'en-US';
      /** 暂存改动所属的仓库（工作空间下可能存在多个仓库/工作树）。 */
      repo?: string;
      /** 该仓库当前检出的分支名；detached 时是短 sha。 */
      branch?: string;
    }
  /** 取消指定的独立提交信息请求；与任务 run 的 cancel 完全隔离。 */
  | { id: string; type: 'cancel_commit_message'; targetId: string }
  | {
      id: string;
      type: 'review';
      root: string;
      roots?: string[];
      fingerprint?: string;
      scope: 'all' | 'staged';
      action: 'preview' | 'start';
      language: 'zh-CN' | 'en-US';
      followUp?: { previousId: string; ignored: number[] };
    }
  | { id: string; type: 'cancel_background_review'; taskId: string }
  | { id: string; type: 'cancel_review'; targetId: string };

export interface HostEnvelope {
  type: 'event' | 'error';
  requestId?: string;
  event?: string;
  payload?: Record<string, unknown>;
  error?: string;
}

/** `runtime_ready` 载荷里与协议版本相关的最小形状（客户端类型提示用）。 */
export interface HostRuntimeReadyPayload {
  protocolVersion?: number;
  supportsComposerOptions?: boolean;
  supportsComposerCatalog?: boolean;
  projectRoot?: string;
  provider?: string;
  promptCache?: boolean;
  warnings?: string[];
  pid?: number;
  workerId?: string;
}
