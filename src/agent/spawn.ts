// 子 agent 封装:runAgentCore + (TUI 激活时)实时渲染 hooks。
// 供 task 工具(主 agent 派生子任务)调用——子 agent 的最终摘要回灌主 history。
//
// 子 agent 与主 agent 完全同源(无任何能力裁剪):
//  - 同一份系统提示、同一份工具 schema、同一份对话前缀(delegation 命中前缀缓存);
//  - 写操作直接落在工作区,进入主 agent 当前轮次的同一回滚事务(spawn 不调 beginTurn);
//  - 步数默认与主 agent 相同,只作为无限循环保险,不以 token 配额提前终止有效任务;
//  - 中断透传:opts.signal 透传给 runAgentCore → chat/executeTool,主 Ctrl+C 树杀子 agent。
// 与主 agent 的唯一差别是渲染与 history 归属:
//  - 主屏渲染可选:TUI 激活时把子 agent 内部工具调用实时写入主内容区并复用 batch 折叠;
//    TUI 未激活(host 嵌入 / 非 TTY)时纯静默,中间过程只缓冲进 transcript。
//  - 独立 history 分支:子任务的工具噪声不回灌主对话,只有最终摘要回灌。

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type OpenAI from 'openai';
import { type ChatMessage, type ChatUsage } from '../llm/index.js';
import { buildMocodeCorePrompt, isSubAgentHardDisabled } from '../config/index.js';
import { getToolChatSchema } from '../tools/registry.js';
import { effectiveSystemPrompt } from '../skills/index.js';
import { ui } from '../ui/theme.js';
import * as layout from '../ui/layout.js';
import { isTuiActive } from '../ui/layout.js';
import * as batch from '../ui/batch.js';
import { isToolErrorOutput } from '../tools/result.js';
import { type AgentHooks } from './core.js';
import { createRuntime, getActiveRuntime, type Runtime } from '../runtime/index.js';
import { summarizeToolCall, summarizeToolResult, truncateDisplay } from '../ui/render.js';
import { t } from '../i18n/index.js';
import { createContextState } from '../session/compact.js';
import { appendCurrentSessionTraceEvent } from '../session/trace.js';
import { withNotesScope } from '../session/state.js';
import {
  defaultAgentRuntimeContext,
  getActiveAgentRuntimeContext,
  type AgentRuntimeContext,
} from './runtime-context.js';

const SUBAGENT_SILENT_WORK = 'Work silently until your final reply.';

/** 子 agent 系统提示后缀(仅 legacy 直接调用路径用;共享前缀路径的系统提示直接复用父 agent)。 */
const SUBAGENT_SUFFIX = `

## ⛯ SUB-AGENT MODE (you are a sub-agent)
You are a sub-agent spawned by the main agent to handle a delegated sub-task, with the same tools and full capabilities as the main agent.
- Focus on the assigned sub-task and see it through to completion.
- ${SUBAGENT_SILENT_WORK}
- When done, your final text reply is returned to the main agent as the result — concise and actionable: what you did, key findings, files changed, blockers.`;

const SUBAGENT_ROLE = `## Sub-agent execution
You are executing one delegated sub-task with the same engineering standards and full capabilities as the main agent.
- Treat Task context as authoritative facts already established by the main agent; do not rediscover them without evidence they are stale.
- Focus on the delegated scope, but continue until it is genuinely complete. Do not stop to save tokens.
- Return concise findings, changes, checks you chose to run, and blockers to the main agent.`;

/** 子 agent 运行选项。 */
export interface SpawnOptions {
  /** 子任务指令(作为子 agent 的 user 消息)。 */
  prompt: string;
  /** 附加系统提示(角色/约束),拼在 SUBAGENT_SUFFIX 后。 */
  systemPromptSuffix?: string;
  /** 调用方进一步缩小的工具白名单。undefined=不额外限制；显式 []=零工具。 */
  tools?: string[];
  /** 产生 sub-agent/run_skill 调用的父 step 不可变授权上限；子执行面只能与其求交。 */
  parentAllowedToolNames?: readonly string[];
  /**
   * 父 agent 委派前缀(官方 TUI/stdio 经 task 工具派发时由 core 注入)。提供后子 agent 的
   * 系统提示/工具 schema/对话历史前缀与父 step 逐字节一致,委派消息只追加在尾部——
   * 命中主 agent 已缓存的前缀缓存,子 agent 不再重复探索。缺省(直接调用/测试)回退紧凑上下文。
   */
  delegation?: import('../tools/types.js').ToolContext['delegation'];
  /** 步数上限；仍受 fast/standard profile cap 限制。 */
  maxSteps?: number;
  /** 主 agent 的 abort signal(可选)。透传给子 runAgentCore → chat/executeTool,
   *  主 Ctrl+C 树杀子 agent(chat 流式 abort + run_command/web_fetch 即时取消)。 */
  signal?: AbortSignal;
  /** Small coordinator-produced facts to reuse instead of rediscovering main-agent context. */
  context?: string;
  /** 主侧 sub-agent 调用的 tool_call id。实时渲染据此反查主侧批次,
   *  把本子 agent 的摘要行 + 工具明细挂到对应的调用行下面(并行派发时各归各行)。 */
  callId?: string;
  /** 显式父 Runtime facade；缺省通过 AsyncLocalStorage 自动继承当前父 runtime。 */
  runtime?: Runtime;
  /** 旧兼容：显式父 context；无 facade 时会围绕它创建 borrowed Runtime。 */
  runtimeContext?: AgentRuntimeContext;
  /** 静默模式(供 run_skill 等 opaque workflow 用):TUI 下不产可展开 batch,
   *  只写一行 spinner → 完成后替换为单行结果摘要。 */
  quiet?: boolean;
  /** quiet 模式的标签文字;缺省从 prompt 截取(通常不够好,建议调用方显式传)。 */
  quietLabel?: string;
  /**
   * 运行期进度回调——只在不具备 TUI 实时渲染的宿主里生效(host/GUI、headless)。
   *
   * 为什么需要:子 agent 内部工具调用的实时渲染原本只有 TUI 一条路(TUI 激活时写 batch)。
   * host 里 `isTuiActive()` 为 false,于是 GUI 上派了 3 个子 agent 后是一张静止的「执行中」
   * 卡片,用户无法区分「在跑」和「卡死」。这里把每次内部工具调用/结果压成一行文本回调出去,
   * 由宿主自己的通道(GUI 走 tool_output)展示。
   *
   * 回调文本有两种行:
   *  - 人类可读行 `▸ 工具名  对象`(纯文本,宿主可直接当日志铺开);
   *  - 机器行 `[sub-tool]{…}`(见 SUB_TOOL_LINE_PREFIX),每次调用吐 start / end 两条,
   *    带完整入参与该次调用的输出片段。宿主可据此把子 agent 的内部步骤渲染成可展开条目
   *    (GUI 现在就是这条路)。不认识的宿主忽略它们即可——两种行互不依赖。
   */
  progress?: (line: string) => void;
}

/** 子 agent 运行结果。自包含声明(原 `SubAgentResult` 基类随 overlay coordinator 一并删除)。 */
export interface SpawnResult {
  status: 'completed' | 'failed' | 'aborted';
  /** 子 agent 最终文本回复;中断或无回复为 null。 */
  summary: string | null;
  /** 正常完毕 true;中断 false。 */
  completed: boolean;
  /** 子 agent 中间过程的人类可读日志(工具调用 + 结果摘要 + 流式正文片段)。主 agent 通常不看,调试用。 */
  transcript: string;
  usage: ChatUsage;
  /** 本子 agent(含嵌套子 agent)实际改动的文件(P4 闸3 归属)。 */
  changedFiles?: string[];
}

/**
 * 派生一个子 agent 执行独立子任务。
 *
 * 行为:
 *  - 构造独立 history:[{system: 主系统提示 + SUBAGENT_SUFFIX + 自定义后缀}, {user: prompt}]
 *  - 工具子集:按 opts.tools 白名单过滤 chatTools;无白名单 = 全量。
 *  - 静默 hooks:流式正文 / 工具头 / 结果缓冲到 transcript;不写主屏(layout)。
 *  - 返回 { summary, completed, transcript }。summary 给 task 工具回灌主 history。
 *
 * 中断:opts.signal 透传给子 runAgentCore——主 Ctrl+C 树杀子 agent(chat abort + 工具 abort)。
 * 子 agent 跑在主 signal 下,主 abort 即子 abort;子 agent 的 abortRestore 还原子 history + 模式。
 */
/** 当前委派深度(P4 闸2):根 agent 无 store=0,每进一层 spawnAgent +1。 */
const spawnDepthScope = new AsyncLocalStorage<number>();
function currentSpawnDepth(): number {
  return spawnDepthScope.getStore() ?? 0;
}

export async function spawnAgent(opts: SpawnOptions): Promise<SpawnResult> {
  const activeRuntime = opts.runtime ?? getActiveRuntime();
  const runtimeContext =
    opts.runtimeContext ?? activeRuntime?.context ?? getActiveAgentRuntimeContext() ?? defaultAgentRuntimeContext;
  const runtime =
    activeRuntime?.context === runtimeContext ? activeRuntime : createRuntime({ context: runtimeContext });
  if (isSubAgentHardDisabled()) {
    return {
      summary: null,
      completed: false,
      transcript: 'Sub-agent execution is disabled by MOCODE_SUBAGENT_ENABLED=false.',
      status: 'failed',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, reasoningTokens: 0 },
    };
  }
  // 深度闸:达上限直接结构化失败(模型看到后会改用直接工具完成)。执行层拦截,不裁 schema。
  const depth = currentSpawnDepth() + 1;
  if (depth > runtimeContext.config.subAgentMaxDepth) {
    const msg =
      `Sub-agent depth limit ${runtimeContext.config.subAgentMaxDepth} reached ` +
      '(nested delegation blocked to prevent fork-style recursion); complete the task directly with your own tools.';
    return {
      summary: msg,
      completed: false,
      transcript: msg,
      status: 'failed',
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, reasoningTokens: 0 },
      changedFiles: [],
    };
  }
  const maxSteps = opts.maxSteps ?? runtimeContext.config.subAgentMaxSteps;
  const requested = opts.tools === undefined ? null : new Set(opts.tools);

  const shared =
    opts.delegation && opts.delegation.history.length > 0 && opts.delegation.history[0]?.role === 'system'
      ? opts.delegation
      : null;

  let toolsOverride: OpenAI.Chat.Completions.ChatCompletionTool[];
  let runtimeAllowedToolNames: Set<string> | undefined;
  let history: ChatMessage[];
  let userInput: string;

  if (shared) {
    // ── 共享前缀模式(官方 TUI/stdio 派发路径)──
    // 系统提示 = 父 history[0](含 skills 段),工具 schema = 父 step activeTools,
    // history = 父前缀(上游已去掉尾部「产生本次调用的 assistant tool_call 消息」)。
    // 整条前缀与主 agent 已发送内容逐字节一致 → 命中前缀缓存;子 agent 直接看到
    // 主 agent 已读过的文件与结论,不再重复探索。
    // 不做任何裁剪:子 agent 的工具面就是父 step 的工具面。
    let tools = [...shared.tools];
    if (requested) {
      // 显式 tools 白名单是调用方主动的特化收缩(skill allowed-tools),可裁 schema。
      tools = tools.filter((tool) => requested.has(tool.function.name));
    }
    toolsOverride = tools;
    // schema 即上限。显式给 runtimeAllowedToolNames 可让 core 跳过 legacy profile 防线,
    // 否则旧 profile 会误删父 policy 已授予的工具(如 memory-*)——子代理必须与父同源。
    runtimeAllowedToolNames = new Set(tools.map((tool) => tool.function.name));
    history = [...shared.history];
    userInput = [
      '[Sub-agent delegation] The main agent delegated a sub-task to you. The conversation above is the shared working context — treat facts already established there as ground truth; do NOT redo exploration that is already done.',
      opts.context?.trim() ? `Task context (authoritative; do not rediscover):\n${opts.context.slice(0, 4000)}` : '',
      `Sub-task:\n${opts.prompt}`,
      [
        "You have the same tools and the same full capabilities as the main agent. Your file writes land directly in the workspace and belong to the main agent's current rollback transaction.",
        // 只在新追加的委派消息里约束静默，保留父会话的缓存前缀。
        SUBAGENT_SILENT_WORK,
        'Your final text reply is returned to the main agent as the result — concise and actionable: what you did, key findings, files changed, blockers.',
      ].join('\n'),
      opts.systemPromptSuffix ?? '',
    ]
      .filter(Boolean)
      .join('\n\n');
  } else {
    // ── legacy 紧凑上下文(直接调用 / 未迁移嵌入 / 测试)──
    // 没有父前缀可复用时自建 worker 上下文;能力面仍以父 step 上限为准,不额外收缩。
    const systemPrompt = effectiveSystemPrompt(
      buildMocodeCorePrompt() +
        '\n\n' +
        SUBAGENT_ROLE +
        SUBAGENT_SUFFIX +
        (opts.systemPromptSuffix ? `\n\n${opts.systemPromptSuffix}` : ''),
    );
    // 子 worker 只能在父 step 的不可变 capability 上限内进一步缩小。没有父快照时以当前
    // chatTools 为 baseline；显式 tools:[] 必须保持零工具，不能误当成"未限制"。
    const parentNames = opts.parentAllowedToolNames
      ? [...new Set(opts.parentAllowedToolNames)]
      : runtimeContext.toolRuntime.tools.map((tool) => tool.name);
    const effectiveNames = parentNames.filter((name) => !requested || requested.has(name));
    toolsOverride = effectiveNames.flatMap((name) => {
      const schema = getToolChatSchema(name, runtimeContext.toolRuntime.tools);
      return schema ? [schema] : [];
    });
    runtimeAllowedToolNames = new Set(toolsOverride.map((tool) => tool.function.name));
    // 独立 history(子 agent 自己持有,不共享主对话)。
    // 只塞 system;user 消息由 runAgentCore 的 userInput 参数 push(与主 agent 一致)。
    history = [{ role: 'system', content: systemPrompt }];
    userInput = opts.context?.trim()
      ? `Task context (authoritative; do not rediscover):\n${opts.context.slice(0, 4000)}\n\nSub-task:\n${opts.prompt}`
      : opts.prompt;
  }

  // ── 结构化进度行(progress 通道的机器可读一半)──
  // 人类可读的 `▸ 工具名 对象` 只有一行、且不含工具输出,GUI 侧没有任何可展开的内容。
  // 这里对每次内部工具调用额外吐 start/end 两条**单行** JSON,宿主可据此把子 agent 的步骤
  // 渲染成可展开条目(GUI 现在就是这么做的)。单行是硬约束:宿主按 \n 累积,JSON.stringify
  // 会把内容里的换行转义掉;超长入参/输出裁到上限,避免一次 read_file 撑大 IPC 与恢复日志。
  //
  // 前缀常量在 packages/work-app/src/sub-agent-progress.ts 有一份同值拷贝:
  // 渲染层是浏览器环境、不能 import src 的模块,故由那个纯函数模块承载解析(两边注释互指)。
  const SUB_TOOL_PREFIX = '[sub-tool]';
  const SUB_TOOL_MAX_CHARS = 6000;
  const clipSubTool = (text: string): string =>
    text.length <= SUB_TOOL_MAX_CHARS
      ? text
      : `${text.slice(0, SUB_TOOL_MAX_CHARS)}\n… (${text.length - SUB_TOOL_MAX_CHARS} more chars)`;
  const emitSubTool = (payload: Record<string, unknown>): void => {
    if (live || !opts.progress) return;
    opts.progress(`${SUB_TOOL_PREFIX}${JSON.stringify(payload)}\n`);
  };
  /** 本子 agent 内部工具调用的单调序号:宿主按它对齐 start/end 两条(同一步并行调用时 tc.id 可能缺失)。 */
  let stepToolSeq = 0;

  // 静默 hooks:缓冲中间过程到 transcript,不写主屏。
  let transcript = '';
  const buf: string[] = [];
  const writeBuf = (s: string): void => {
    buf.push(s);
    transcript += s;
  };

  // 主屏实时渲染(子 agent 透明化):TUI 激活时把子 agent 内部步骤实时写入主内容区,
  // 复用 batch 折叠机制(mouse 点击摘要行可展开/收起)。TUI 未激活(host/非 TTY)时
  // 保持纯静默——只缓冲 transcript,不写屏,兼容嵌入宿主。
  //
  // quiet 模式(供 run_skill 等 opaque workflow 用):不产可展开 batch,
  // 只在首次工具调用时写一行「◐ 执行 skill…」,完成后替换为「● skill 完成: 摘要」。
  const live = isTuiActive() && !opts.quiet;
  const quiet = isTuiActive() && !!opts.quiet;
  let liveBatchId: string | null = null;
  const liveLayout = () => ({
    contentWrite: (s: string) => layout.contentWrite(s),
    contentReplaceLine: (absIdx: number, line: string) => layout.contentReplaceLine(absIdx, line),
    contentInsertAfter: (after: number, lines: string[], keepViewport?: boolean) =>
      layout.contentInsertAfter(after, lines, keepViewport),
    contentDeleteFrom: (startIdx: number, n: number) => layout.contentDeleteFrom(startIdx, n),
    totalRows: () => layout.totalRows(),
    repaintViewport: () => layout.repaintViewport(),
    isScrolled: () => layout.isScrolled(),
  });
  /** 本批是否挂在主侧调用行下(挂上了就由主侧负责分隔空行,自己不能往 buffer 末尾追加)。 */
  let nested = false;

  // quiet 模式:完全静默,不写任何行(连 spinner 都没有);
  // 子 agent 的执行过程与结果只回灌为主 agent 的 run_skill 工具结果。
  const ensureQuietLine = (_label: string): void => {
    if (!quiet) return; // 静默:什么都不输出
  };
  const replaceQuietLine = (_status: string, _detail: string): void => {
    if (!quiet) return; // 静默:什么都不输出
  };

  const ensureLiveBatch = (): void => {
    if (!live || liveBatchId) return;
    // 主侧 sub-agent 组容器批 = 父批;本子 agent 的工具批挂在其下并更深一层缩进,
    // 与同组其它子 agent 各归各的 └─ sub-agent 行(通过 groupChildIndex 定锚点)。
    const parentId = batch.batchIdForCall(opts.callId) ?? undefined;
    nested = parentId != null;
    const childIndex = parentId ? batch.getGroupChildIndex(opts.callId) : undefined;
    liveBatchId = batch.beginBatch(t('subagent.running'), {
      parentId,
      // 缩进由 beginBatch 按父层级自动推导:组容器批下 = 两层 entry 缩进;
      // 普通子 agent 批下再嵌套 = 父缩进 + 两层(树状逐层加深)。
      groupChildIndex: childIndex,
      running: true,
    });
    batch.showLiveBatch(liveBatchId, liveLayout());
    // 默认折叠:只显示一行「子 Agent 运行中 · glob X  read_file Y」,不展开明细;
    // 用户点击摘要行后才展开看具体工具调用。
  };
  const finishLiveBatch = (status?: 'complete' | 'failed' | 'aborted'): void => {
    if (!live || !liveBatchId) return;
    const id = liveBatchId;
    liveBatchId = null;
    if (status)
      batch.setBatchLabel(
        id,
        status === 'complete'
          ? t('subagent.complete')
          : status === 'failed'
            ? t('subagent.failed')
            : t('subagent.running'),
      );
    // 收尾:清除运行态标志,摘要行图标从「运行中 ◐」切回完成态 ●。
    batch.setBatchRunning(id, false);
    batch.endBatch(id, liveLayout());
    // 子 agent 完成后自动折叠:endBatch 登记了点击,但默认保持展开态;
    // 这里显式折叠回单行摘要,让执行完的批自动收起(用户可再点开)。
    if (status === 'complete' && batch.isExpanded(id)) batch.toggleBatch(id, liveLayout());
    // 嵌套批的分隔空行由主侧 flushToolBatch 统一补;这里再写会往 buffer 末尾插孤儿空行
    // (并行子 agent 各写一条,块尾堆出空白)。
    if (!nested) layout.contentWrite('\n');
  };

  let lastChar = '';

  // P4 闸3:只收集本 agent 树自己产生的改动(钩子按真实执行触发),不靠整轮全局快照。
  const nestedChangedFiles = new Set<string>();
  const hooks: AgentHooks = {
    onText: (s) => {
      writeBuf(s); // 缓冲流式正文(无 markdown 渲染,原始文本)
      if (s) lastChar = s[s.length - 1];
    },
    onToolCall: () => {
      // 不能在工具名到达时就给转写补 \n:网关可能交错下发 content / tool_calls,
      // 工具名先到、正文后补完,提前换行会在词中间断句。换行延迟到 onToolHeader(流已结束)。
      // 子 agent 静默:不启 spinner(name 参数仅主 agent 用)
    },
    onToolHeader: (tc) => {
      // 流末工具头落缓冲前补正文收尾换行(等价主 agent 的 onTextEnd)。
      if (lastChar && lastChar !== '\n') {
        writeBuf('\n');
        lastChar = '\n';
      }
      const summary = summarizeToolCall(tc.name, tc.arguments);
      writeBuf(`  ● ${tc.name}  ${summary}\n`);
      lastChar = '\n';
      // 无 TUI 的宿主(GUI/headless):把同一条信息经 progress 通道回吐。
      // 子 agent 的中间过程在 GUI 里原本完全不可见 —— 派了任务之后只有一张静止的
      // 「执行中」卡片,用户分不清在跑还是卡死。这里逐条吐出「工具名 + 对象」,
      // 宿主自己决定怎么展示(work-app 走 tool_output 累积到那张卡片里)。
      if (!live && opts.progress) {
        opts.progress(`▸ ${tc.name}  ${summary}\n`);
      }
      // 结构化一条 start:带完整入参,宿主展开时能看到真实命令/替换片段。
      emitSubTool({
        phase: 'start',
        seq: stepToolSeq++,
        id: tc.id ?? '',
        name: tc.name,
        summary,
        args: clipSubTool(tc.arguments ?? ''),
      });
      // 实时写入主内容区:子 agent 的每次工具调用累计到摘要行计数。
      ensureQuietLine(opts.quietLabel ?? t('skill.executing', { name: opts.prompt.slice(0, 40) }));
      ensureLiveBatch();
      if (liveBatchId) {
        // 登记内部调用的 tool_call id:子 agent 嵌套派生时,孙 spawnAgent 据此反查到
        // 本子批,把孙批挂到对应的内部 sub-agent entry 下(而非游离到 buffer 末尾)。
        batch.bindCall(tc.id, liveBatchId);
        batch.recordCall(liveBatchId, tc.name, summary, tc.id);
        // 默认折叠,只刷新摘要行计数(glob/read_file 数量),不展开明细列表。
        batch.showLiveBatch(liveBatchId, liveLayout());
      }
    },
    onToolResult: (tc, output) => {
      const preview = summarizeToolResult(tc.name, output);
      if (preview) writeBuf(`  ↳ ${preview}\n`);
      // 结构化一条 end:带该次调用的输出(截断)。这是 GUI 展开子 agent 步骤时唯一的数据来源——
      // 在此之前子 agent 的工具输出从未离开子进程。
      emitSubTool({
        phase: 'end',
        id: tc.id ?? '',
        name: tc.name,
        summary: preview || t('toolSummary.noOutput'),
        failed: isToolErrorOutput(output),
        output: clipSubTool(output),
      });
      if (liveBatchId) {
        // 子 agent 批不展示 diff(其写入已直接落工作区,由主 agent 的当前回滚事务统一追踪);
        // 空 preview 用占位标记 entry 已完成,避免折叠后摘要仍显示"运行中"。
        batch.recordResult(
          liveBatchId,
          tc.name,
          preview || t('toolSummary.noOutput'),
          null,
          output,
          isToolErrorOutput(output),
          tc.id,
        );
        batch.showLiveBatch(liveBatchId, liveLayout());
      }
    },
    onTextEnd: () => {
      if (lastChar && lastChar !== '\n') {
        writeBuf('\n');
        lastChar = '\n';
      }
    },
    onToolBatchEnd: () => {
      writeBuf('\n');
      // 子 agent 一轮工具调用结束:仍在运行(可能还有后续轮次),仅推进实时摘要,
      // 不折叠——等 onDone 整体完成才自动收起。
      if (liveBatchId) batch.showLiveBatch(liveBatchId, liveLayout());
    },
    onNoReply: () => writeBuf(`${ui.dim}(无回复)${ui.reset}\n`),
    onMaxSteps: () => {
      writeBuf(`  ● 达到最大步数(${maxSteps}),子 agent 停止。\n`);
      finishLiveBatch('failed');
      if (quiet) replaceQuietLine('failed', t('skill.maxSteps', { max: String(maxSteps) }));
    },
    onDone: (elapsedMs, usage) => {
      const tok =
        usage && usage.totalTokens
          ? `  · ${usage.totalTokens} tokens${usage.cachedTokens ? ` ↻${usage.cachedTokens} cached` : ''}`
          : '';
      writeBuf(`  ✻ 子 agent 耗时 ${(elapsedMs / 1000).toFixed(1)}s${tok}\n`);
      finishLiveBatch('complete');
      if (quiet) {
        replaceQuietLine('complete', `${t('skill.complete')}  ${(elapsedMs / 1000).toFixed(1)}s${tok}`);
      }
    },
    onAbort: () => {
      // 中断:子 agent 未完成,收尾批(不折叠——用户可能想看中断前做了什么)。
      finishLiveBatch('aborted');
      if (quiet) replaceQuietLine('aborted', t('skill.aborted'));
    },
    // onStepStart / onChatDone / onToolStart / onToolDone:子 agent 静默,无需 spinner 渲染。
    // abort 还原(history 还原 + 模式还原)由 core 的 abortRestore 处理,hooks 只管展示。
  };

  // 每个子 agent 独享统计/预算状态。不能保存再恢复模块级单例：多个 task 并发时
  // save/restore 会竞态，且 lastEstimate / schedulerLog 仍会污染主 agent。
  const localContextState = createContextState();
  // 计划、笔记和压缩快照写子目录；父会话 history/trace/rollback 身份保持不变。
  // 每个子代理一个隔离目录，并行 plan_update 不会覆盖主代理或兄弟子代理。
  // 目录用本次 spawn 的 UUID：嵌套子代理可能重复模型生成的 callId，
  // callId 只负责 trace 关联，不承担存储唯一性。
  const notesScope = `sub-agents/${randomUUID()}`;
  // 与主 agent 完全同源:写操作直接落在工作区,进入主 agent 当前轮次的同一回滚事务
  // (spawn 不调 beginTurn)。没有 overlay 拷贝/ChangeSet 合并这一步——那是旧 read/write
  // 双模式的产物,子 agent 不再受限,也就不需要"先隔离再合并"。
  const runResult = () =>
    withNotesScope(notesScope, () =>
      runtime.run({
        turn: 'inherit',
        history,
        userInput,
        signal: opts.signal,
        hooks,
        maxSteps,
        toolsOverride,
        runtimeAllowedToolNames,
        contextState: localContextState,
        // 只复用父代理本轮已筛选的记忆，不做第二次全库召回或投递计数。
        memoryTail: opts.delegation?.memoryTail,
        memoryRecall: opts.delegation?.memoryRecall,
        onTraceEvent: opts.delegation?.onTraceEvent ?? appendCurrentSessionTraceEvent,
        subAgentCallId: opts.callId,
        // 共享路径的 userInput 有委派包装；精确完成判断仍只看原始子任务。
        shortPathInput: opts.context || opts.systemPromptSuffix ? undefined : opts.prompt,
        // P4 闸3:run-coordinator 只消费顶层 onToolOutcome(非 hooks),在此收集本树真实改动。
        onToolOutcome: (_tool, _args, outcome) => {
          for (const f of outcome.changedFiles ?? []) nestedChangedFiles.add(f);
        },
        subAgentMode: true, // 每步末尾重申最短可靠路径，避免长委派中重复探索或扩大改动面
        // 仅关闭用户开场白；Answer-first、输出纪律、静默纪律和精确完成路径与主线同源。
        suppressOpeningAnalysis: true,
        // session state 由 notesScope 指向子代理自己的计划与压缩快照，而非主代理工作面。
      }),
    );
  // 深度 scope:子 agent 内再派生子 agent 时 ALS 读到此 depth。
  const result = await spawnDepthScope.run(depth, runResult);

  const status: SpawnResult['status'] =
    opts.signal?.aborted || result.terminationReason === 'aborted'
      ? 'aborted'
      : result.completed
        ? 'completed'
        : 'failed';

  return {
    summary: result.finalText,
    completed: result.completed && status === 'completed',
    transcript: truncateDisplay(transcript, 20000), // 防过大;调试用,回灌主 history 的是 summary 不是 transcript
    status,
    usage: {
      promptTokens: result.usage?.promptTokens ?? 0,
      completionTokens: result.usage?.completionTokens ?? 0,
      totalTokens: result.usage?.totalTokens ?? 0,
      cachedTokens: result.usage?.cachedTokens ?? 0,
      reasoningTokens: result.usage?.reasoningTokens ?? 0,
    },
    changedFiles: [...nestedChangedFiles],
  };
}
