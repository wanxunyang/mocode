import { emitKeypressEvents, type Key } from 'node:readline';
import { stdin } from 'node:process';
import { config, isModelConfigured, isMemoryEnabled, pinSessionModel, pinSessionEffort } from '../config/index.js';
import { buildSystemMessage as buildSystemPrompt, syncSystemMessage } from '../prompt/system-prompt.js';
import { t } from '../i18n/index.js';
import { listPresets, migrateCurrentToPreset } from '../config/presets.js';
import { runAgent } from '../agent/index.js';
import { defaultRuntime } from '../runtime/index.js';
import { getAgentMode, setAgentMode, onModeChange } from '../agent/mode.js';
import { sendState } from '../pet/bridge.js';
import { setSandboxRoot } from '../sandbox/root.js';
import { registerWorkspace } from '../workspace/registry.js';
import { ui, setTheme } from '../ui/theme.js';
import { bannerLines } from '../ui/render.js';
import * as layout from '../ui/layout.js';
import * as mouse from '../ui/mouse.js';
import { promptWithSlashMenu, promptTurnPicker, promptRevertChoice, type SessionPickerItem } from '../ui/prompt.js';
import { promptIntervention } from '../ui/intervention.js';
import { registerToolsExtension } from '../tools/registry.js';
import { startPrewarm, defaultWorkerUrl } from '../startup/prewarm.js';
// 装配官方默认工具包:registry 不再顶层 import builtins(破模块循环),REPL 入口须显式装配。
import '../tools/builtins/index.js';
import { initializeAllMcp, getMcpTools, getMcpToolSurfaceStats, closeAllMcp } from '../mcp/index.js';
import { refreshChatTools, classifyChatError, type ChatMessage, type ChatUsage } from '../llm/index.js';
import { renderChip, type ImageAttachment } from '../attachments/image.js';
import { readClipboardAsAttachment } from '../attachments/clipboard.js';
import { modelSupportsVision } from '../llm/capabilities.js';
import type { ContentPart } from '../agent/core.js';
import { contextState, appendCurrentSessionRuntimeEvent } from '../session/index.js';
import {
  createTerminalTranscript,
  createTerminalTurn,
  rollbackTerminalTranscript,
  terminalCompactionMarker,
  type TerminalTurnTranscript,
} from '../session/terminal-transcript.js';
import { skillsChangedSinceLastObserve } from '../skills/index.js';
import { clearSkillActivation } from '../skills/activation.js';
import {
  initPersona,
  gcMemories,
  kickoffReflection,
  kickoffConsolidation,
  reflectOnExit,
  getLastReflectResult,
  clearLastReflectResult,
  snapshotTranscript,
  formatReflectResult,
  flushRecallStats,
  flushProactiveStats,
  flushTurnRecallStats,
  flushAdoptionSuppressions,
  pruneAdoptionLedger,
  writeMemoryHealth,
  resetProactiveTurn,
  captureMemoryBaseline,
  buildMemoryTailSnapshot,
  loadAll,
} from '../memory/index.js';
import { finalizeCurrentEpisode } from './episode-finalize.js';
import { collectQueryHistory } from '../session/query-history.js';
import { ToolPolicyController } from '../tools/policy.js';
import { routeToolGroups } from '../tools/router.js';
import type { ToolRouteGroupName } from '../config/profiles.js';

// ── 已拆分的子模块 ──
import { PROMPT, buildSlashCommands, LLM_ERROR_HINT_KEYS, isCommandShape, suggestCommand } from './commands.js';
import { dispatchCommand } from './commands/registry.js';
import { settlePlanStatus, refreshStatusBase, runningStateFor } from './status-bar.js';
import { messageAttachments, textOf, queryHistoryFromMessages, renderHistory } from './message-format.js';
import {
  startRunningListener,
  stopRunningListener,
  getRunningInput,
  clearRunningInput,
  waitForRunningComposer,
  drainSteeringMessages,
  takeQueuedTurn,
} from './running-input.js';
import { beginTurnSuggestions, offerNextSteps } from './suggestions.js';

// ── 斜杠命令树已移到 ./commands.ts ──
// ── 状态栏已移到 ./status-bar.ts ──
// ── 运行中输入已移到 ./running-input.ts ──
// ── 消息格式化已移到 ./message-format.ts ──

// ── buildInitPrompt(/init 指令)已随 system 命令组搬到 ./commands/system.ts ──

/** stdin 的 keypress 事件接口(emitKeypressEvents 后发,不在 ReadStream 类型里)。 */
interface KeypressEmitter {
  on(event: 'keypress', listener: (str: string, key: Key) => void): this;
  off(event: 'keypress', listener: (str: string, key: Key) => void): this;
}
const emitter = stdin as unknown as KeypressEmitter;

// ── 运行态交互已移到 ./running-input.ts ──
// ── pendingPrefill / pendingTimer / pendingAttachments 保留在此(awaitPendingRecall / echoInput 用)
let pendingPrefill: string[] | null = null; // /rollback 选中后预填的 user 输入(下轮 INPUT 态消费)
// ── pending send 撤回窗口(用户按 Enter 后、agent 真发请求前)──
// 500ms 内 Ctrl+C / Esc → 整条用户气泡从内容区擦掉 + 原行 prefilled 回输入框(可改可再发);
// 期间再按 Enter 立即推进 / 时间到自然推进 → 走原流程 enterRunningMode + runTurn。
// attachmentsCount 记 pendingAttachments 当时长度——撤回时 attachments 保留(用户意图未变,只是改字)。
// 短单行:500ms(不拖慢日常)。长文本:MOCODE_RECALL_MS,默认 2000ms —— 人发现"误发了"通常要 1-3 秒,
// 500ms 根本来不及反应,只能事后 /rollback。
const PENDING_RECALL_MS = 500;
const PENDING_RECALL_LONG_MS = 2000;
/** 长输入阈值:与 prompt.ts 的二次确认阈值保持一致(≥2 行 或 ≥120 码点)。 */
const LONG_INPUT_CHARS = 120;

/** 按输入长度决定撤回窗口:长 prompt 给更宽的补救时间,短单行仍走 500ms。 */
function recallWindowMs(input: string[]): number {
  const joined = input.join('\n');
  const long = input.length >= 2 || [...joined].length >= LONG_INPUT_CHARS;
  if (!long) return PENDING_RECALL_MS;
  // 空串必须显式回落:Number('') === 0 且能通过下面的 >= 0 校验,
  // 结果是撤回窗口变成 0(等于没有撤回窗口),而用户只是想清空这个配置。
  const rawEnv = process.env.MOCODE_RECALL_MS;
  if (rawEnv === undefined || rawEnv.trim() === '') return PENDING_RECALL_LONG_MS;
  const env = Number(rawEnv);
  return Number.isFinite(env) && env >= 0 ? env : PENDING_RECALL_LONG_MS;
}
let pendingTimer: NodeJS.Timeout | null = null;
// agent 模式状态已提到 src/agent/mode.ts（共享叶子；仅用户面可切换，agent 每步读取）。

/** 多模态 user 输入的附件状态。pending = 本轮尚未提交的待发图片;messageAttachments = 已 push 进 history 的图片元数据
 *  (供 renderHistory 复显文件名——base64 不可逆地塞进 history 后,只能从侧 channel 拿原文件名)。
 *  messageAttachments 已移到 ./message-format.ts (共享 Map,renderHistory 与 runTurn 都用)。 */
let pendingAttachments: ImageAttachment[] = [];

/**
 * 把待发附件同步到脚栏「虚拟空行」(spinner 行上方,不进内容缓冲):
 * chip 后挂降采样 badge(↓WxH,黄色);当前模型不支持视觉时行尾再拼短预警。
 * 提交/撤回/清空/附加后都调一次;真正的归属与完整降采样说明在 echoInput 气泡下显示。
 */
function syncPendingAttachChips(): void {
  if (pendingAttachments.length === 0) {
    layout.setPendingAttachChips([], '');
    return;
  }
  const chips = pendingAttachments.map((a) => {
    const badge = a.downscaledFrom
      ? `${ui.yellow} ${t('prompt.imageDownscaledBadge', {
          width: a.downscaledFrom.width,
          height: a.downscaledFrom.height,
        })}${ui.dim}`
      : '';
    return `${renderChip(a)}${badge}`;
  });
  const warning = modelSupportsVision(config.model)
    ? ''
    : `${ui.yellow}${t('prompt.imageVisionWarningShort', { model: config.model })}${ui.reset}`;
  layout.setPendingAttachChips(chips, warning);
}

// ── onRunningKey / onRunningMousePaste / startRunningListener / stopRunningListener 已移到 ./running-input.ts ──

/** 把多行提交输入回显进内容区(❯ 首行,续行按 prompt 宽度缩进)。仅 TUI 态回显(非 TTY 由 readline 自带回显)。 */
function echoInput(text: string, trailingBlank = true): () => number {
  if (!layout.isActive()) return () => 0;
  const rowsToRewind = layout.contentWriteUserMessage(text, PROMPT, trailingBlank);
  // 多模态附件:每张一行 chip 跟在 user bubble 后(原 /rollback /resume 复显一致);
  // 被降采样的图下一行给完整说明(脚栏只有 ↓WxH badge,正式归属处要说清原图尺寸)。
  for (const a of pendingAttachments) {
    layout.contentWrite(`  ${ui.dim}${renderChip(a)}${ui.reset}\n`);
    if (a.downscaledFrom) {
      // 文件附件(/image <path>)磁盘原图还在;剪贴板附件原图不落盘——措辞分开,避免误导。
      const msg = a.path.startsWith('clipboard:')
        ? t('prompt.imageDownscaled', { width: a.downscaledFrom.width, height: a.downscaledFrom.height })
        : t('prompt.imageDownscaledFile', { width: a.downscaledFrom.width, height: a.downscaledFrom.height });
      layout.contentWrite(`  ${ui.yellow}${msg}${ui.reset}\n`);
    }
  }
  // 有附件时气泡的尾空行落在 chip 之前(气泡→空行→chip),chip 与 agent
  // 正文之间还需补一个空行,否则回复紧贴截图 chip(无附件时尾空行本就是分隔,不用补)。
  if (pendingAttachments.length > 0) layout.contentWrite('\n');
  // chip 已在气泡下正式回显 → 清脚栏 pending 提示(不清 pendingAttachments:路由未完成,
  // flush 在 runTurn 里;若 500ms 撤回窗口内被 recall,rewindContent 后会重新 sync 回来)。
  if (pendingAttachments.length > 0) layout.setPendingAttachChips([], '');
  return rowsToRewind;
}

/**
 * Ctrl+Y:从系统剪贴板抓截图 → 构造附件 → push 待发队列 → 同步脚栏。
 *
 * 成功(含重复图去重)返回 null——chip / ↓WxH 降采样 badge / 非视觉模型短预警都在脚栏
 * 虚拟空行,不写内容缓冲;剪贴板无图返 {kind:'empty'}(黄提示),图太大/格式不支持返
 * {kind:'error'}(红提示,透传 reason)。
 */
async function pasteImageFromClipboard() {
  const r = await readClipboardAsAttachment();
  if (!r.ok) return 'empty' in r ? { kind: 'empty' as const } : { kind: 'error' as const, reason: r.reason };
  if (!pendingAttachments.some((a) => a.id === r.att.id)) pendingAttachments.push(r.att);
  syncPendingAttachChips();
  return null;
}

/**
 * 等待 pending 撤回窗口(用户 Enter 后、agent 真发请求前的 500ms 兜底)。
 * 返 true=应 commit(走原 enterRunningMode + runTurn);false=应 recall(主循环 rewindContent 擦气泡 + prefill 回输入框)。
 *
 * 监听:
 *   - Esc / Ctrl+C → recall(shouldCommit=false)
 *   - Enter / Return → 立即 commit(shouldCommit=true)
 *   - 其它键忽略(不进 paste 路径、不挂 timer)
 *   - 500ms 定时器到 → 自动 commit(shouldCommit=true)
 *
 * 视觉:状态行 spinner 位临时改 '发送中…  (Esc / Ctrl+C 撤回)';commit 后
 * runAgent.onStepStart 会 setStatus('思考中') 接管,无需手动还原。
 *
 * 降级:非 TTY(setRawMode 抛错)直接 commit,window=0 —— CI / 管道回放路径不退化。
 */
function awaitPendingRecall(input: string[]): Promise<boolean> {
  layout.setStatus(t('agent.sending'), '●');

  // 非 TTY:setRawMode 抛错 → window=0 直返 true(向后退化,不走 raw + 不挂监听)。
  let ttyReady = false;
  try {
    stdin.setRawMode(true);
    ttyReady = true;
  } catch {
    ttyReady = false;
  }
  if (!ttyReady) {
    return Promise.resolve(true);
  }

  stdin.resume();
  emitKeypressEvents(stdin);

  return new Promise<boolean>((resolve) => {
    let done = false;
    const finalize = (shouldCommit: boolean): void => {
      if (done) return;
      done = true;
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      emitter.off('keypress', onPendingKey);
      resolve(shouldCommit);
    };
    const onPendingKey = (_str: string, key?: Key): void => {
      if (!key || done) return;
      // 鼠标报表:吞(与 prompt.ts / onRunningKey 风格一致)
      if (mouse.swallow(key.sequence ?? '')) return;
      // 撤回
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        finalize(false);
        return;
      }
      // 确认立即发送:Enter / Return
      if (key.name === 'enter' || key.name === 'return') {
        finalize(true);
        return;
      }
      // 其它任何键 → 撤回。
      // 旧实现把非 Enter 键"忽略"掉:误按 Enter 后人的第一反应是狂敲键盘 / 按空格 / 按退格,
      // 这一串输入被静默丢弃,白白错过补救窗口。撤回窗口期间输入框尚未接管键盘,
      // 这些键本来也不会进输入框,吞掉它们没有任何收益 —— 全部当作撤回信号更有用。
      finalize(false);
    };
    emitter.on('keypress', onPendingKey);
    pendingTimer = setTimeout(() => finalize(true), recallWindowMs(input));
    pendingTimer.unref?.();
  });
}

// ── textOf / queryHistoryFromMessages / renderHistory 已移到 ./message-format.ts ──

/**
 * 把 REPL 接到外部输入源 / 外部观察者上（supervise 派活的 lane 用）。
 *
 * 三条约束决定了它是「钩子」而不是「模式」：
 *   1. 人仍然是第一输入源——外部投喂只在输入框为空时取出，绝不抢人正在打的字；
 *   2. UI 完全不变——这里没有任何画屏代码，同一个 startRepl 跑出来的就是手敲 mocode 的样子；
 *   3. 不传就等于不存在——既有调用点（`mocode` / `--resume`）行为一个字都不变。
 */
export interface ReplHooks {
  /**
   * 空闲输入框里取一条外部派来的话（supervise 派活 / 插话）。返回 null 表示暂时没有。
   * 取到就当作用户按了 Enter 直接发送，不需要任何人再确认。
   */
  takeExternalTurn?: () => string | null;
  /**
   * 外部请求关窗（supervise 收工 / 取消）。返回 true 时 REPL 按 Ctrl+D 正常退出，
   * 于是 alt screen / raw mode / 鼠标追踪都会被正确复原。
   *
   * 为什么不能用 `process.kill`：Windows 上它是 TerminateProcess，目标进程的
   * `exit` / `SIGTERM` 处理器一个都不跑，`exitAltScreen()` 永远执行不到——终端就烂在
   * alt screen 里（画面还在、滚轮翻不动、点哪都没反应）。
   */
  externalExitRequested?: () => boolean;
  /** 一轮跑完（真实用户轮与外部轮都算）。`finalText` 是本轮最后一条 assistant 文本。 */
  onTurnFinished?: (info: { ok: boolean; finalText: string | null }) => void;
  /** TUI 起好了、会话 id 已确定（外部据此判断「这个 lane 可以接活了」）。 */
  onReady?: (info: { sessionId?: string; workspacePath: string }) => void;
}

/**
 * 交互式 REPL:全屏 TUI(alt screen + 固定底栏)。INPUT 态底栏=状态行+输入框(raw mode 等按键);
 * 提交后 enterRunningMode(底栏改 dim 占位、光标回内容续写位),命令分发与 runAgent 的流式输出经
 * contentWrite 落入内容区(滚动区域内自动滚动,底栏不动)。history 由本模块持有,在轮次间持久;
 * agent 只读取并追加(+ 经 session/ 压缩)。每轮成功结束后自动落盘,退出后可用 --resume / /resume 续接。
 */
export async function startRepl(
  initialHistory?: ChatMessage[],
  sessionId?: string,
  sandboxRootOverride?: string,
  initialQueryHistory?: readonly string[],
  initialLastToolGroups?: readonly ToolRouteGroupName[],
  hooks: ReplHooks = {},
): Promise<void> {
  // 模式重置:agentMode 不落盘,每个 REPL 会话从 auto 开始(/resume / --resume 亦重置)。
  setAgentMode('auto');
  // 钉死本会话模型：之后运行中 agent 一律用此值，其它窗口的 /model switch 不会影响本窗口。
  pinSessionModel();
  pinSessionEffort();
  // 沙箱根:文件操作边界。优先级 --sandbox-root > SANDBOX_ROOT env > process.cwd()。
  // 纯边界记录(不 chdir),jail.ts 内部 resolve。子 agent 同进程继承全局 root。
  setSandboxRoot(sandboxRootOverride ?? config.sandboxRoot ?? process.cwd());
  // 全局工作区溯源登记:启动(新会话与 --resume 同路径都算)留一条轻量记录,供历史回填扫描。
  registerWorkspace(sandboxRootOverride ?? config.sandboxRoot ?? process.cwd());
  const runtime = defaultRuntime;
  await runtime.start();
  const runtimeContext = runtime.context;
  // MCP 异步并行连接(不阻塞首帧):旧序「await initializeAllMcp() → banner」在
  // npx/stdio 类 server 上把 REPL 首屏卡住数秒(黑屏等待)。现在 banner/欢迎块先画,
  // MCP 在后台连;完成后注册工具 + refreshChatTools + 在内容区补连接结果行。
  // runTurn 前 mcpReady barrier 兜底:用户在连接完成前就发消息时等它就绪(见 runTurn)。
  const mcpReady = (async () => {
    const report = await initializeAllMcp();
    registerToolsExtension('mcp', getMcpTools());
    refreshChatTools();
    return report;
  })();
  void mcpReady.catch(() => undefined); // 连接失败不产生 unhandledRejection;报告行由 then 写
  // --resume:读回该会话的轮次/快照;无文件则从 history 重建 turns(无快照→旧轮次文件改动不可撤销)
  let currentSessionId: string | undefined = sessionId;
  if (!currentSessionId) currentSessionId = runtime.session.create();
  else runtime.session.resume(currentSessionId);

  // 构造系统提示:auto 用 base;plan 在 base 后追加按当前开关现拼的 plan suffix。
  // 切模式时 applyMode 重算 history[0](history[0] 恒 system,compaction 保它,不破坏)。
  // 活跃 plan 摘要拼在 memory 段后(systemPrompt 的尾段),todo 工具变更后 listener 重写 history[0]。
  //
  // 与开关联动:① base 用 buildBasePrompt() 取代 config.systemPrompt(后者是启动时一次性
  // 求值的常量,运行时 /memory_switch 不会刷新);② plan suffix 走 getPlanModeSuffix() 现拼;
  // ③ AGENTS.md 存在工作区根时由 base 无条件自动导入正文(超长截断，与 memory 开关无关)；④ Memory Index 按开关注入。
  // 启动期一次性身份归一(幂等,best-effort):把全局图里的用户指称碎片并入
  // person-primary,随后 About you 段才能渲染出完整画像。
  initPersona(isMemoryEnabled());
  // 遗忘 GC 与反思解耦:启动时跑一次(30 天衰减/90 天清除/封顶),
  // 不再依赖 AUTO_REFLECT 是否开启。静默容错——GC 失败绝不拖垮 REPL 启动。
  if (isMemoryEnabled()) {
    try {
      gcMemories();
    } catch {
      // best-effort
    }
  }
  // R17:会话内记忆尾注的基线在**会话边界**拍一次(启动 / /clear / /resume)。
  // 放在 gcMemories 之后:GC 归档的条目刚落定,基线应以「会话真正开始时」的库为准。
  captureMemoryBaseline();
  // 开关现读:运行时 /memory_switch 重建 history[0] 时,About you 与 Memory Index 同步显隐。
  // 段组合的唯一事实源在 src/prompt/system-prompt.ts —— stdio host 走同一个函数,
  // 两端口径不会再分叉(host 曾漏拼 5 段,导致记忆开关打开却不进上下文)。
  const buildSystemMessage = (planMode: boolean): string =>
    buildSystemPrompt({ sessionId: currentSessionId, planMode });
  // 有预加载(--resume)则用它,并把 history[0] 刷成当前 system prompt(config 可能已变);
  // 否则新会话只塞 system 提示(默认 auto)。
  const history: ChatMessage[] =
    initialHistory && initialHistory.length ? initialHistory : [{ role: 'system', content: buildSystemMessage(false) }];
  let transcriptSessionId: string | undefined = currentSessionId;
  const loadTerminalTranscript = () => {
    if (!currentSessionId) return;
    const transcript = runtimeContext.sessionStore.loadTerminalTranscript(currentSessionId);
    const latest = transcript?.turns.at(-1);
    const lastRollbackId = runtime.rollback.list().at(-1)?.turnId ?? 0;
    if (transcript && latest && latest.turnId > lastRollbackId) {
      // 归档恢复或重建快照后，模型侧可能重新编号。保留所有显示内容，但旧编号不能用于回滚。
      return { base: transcript.base.concat(transcript.turns.flatMap((turn) => turn.messages)), turns: [] };
    }
    return transcript;
  };
  let terminalTranscript = loadTerminalTranscript();
  const syncTerminalTranscript = (): void => {
    if (transcriptSessionId === currentSessionId) return;
    transcriptSessionId = currentSessionId;
    terminalTranscript = loadTerminalTranscript();
  };
  const visibleHistory = (): ChatMessage[] => {
    syncTerminalTranscript();
    return terminalTranscript
      ? terminalTranscript.base.concat(terminalTranscript.turns.flatMap((turn) => turn.messages))
      : history;
  };
  const renderTranscript = (): void => {
    const visible = visibleHistory();
    renderHistory(visible, visible === history);
  };
  const saveTerminalTranscript = (): void => {
    if (!currentSessionId || !terminalTranscript) return;
    try {
      runtimeContext.sessionStore.saveTerminalTranscript(currentSessionId, terminalTranscript);
    } catch {
      // 独立回放记录写失败时，仍保留核心模型会话。
    }
  };
  const recordCompaction = (before: ChatMessage[]): void => {
    syncTerminalTranscript();
    terminalTranscript ??= { base: before, turns: [] };
    const last = terminalTranscript.turns.at(-1)?.messages ?? terminalTranscript.base;
    last.push(terminalCompactionMarker());
    saveTerminalTranscript();
  };
  // 新 session 使用独立输入历史；旧 session 没有该字段时从 user 消息兼容回填一次。
  let queryHistory: string[] = initialQueryHistory ? [...initialQueryHistory] : queryHistoryFromMessages(history);
  /** 上一真实用户 turn 的最终工具簇；仅作为下一次 LLM 路由失败/续接时的回退。 */
  let lastToolGroups: ToolRouteGroupName[] = [...(initialLastToolGroups ?? [])];
  if (initialHistory && initialHistory.length && history[0]?.role === 'system') {
    syncSystemMessage(history, buildSystemMessage(false));
  }
  // 反思 cadence 计数:每 reflectEveryN 轮 fire-and-forget 一次后台反思 pass。
  let turnCount = 0;
  // 本轮 token 累计:runAgent 返回后写入,供底栏模式 chip 右边显示。undefined=无实测
  // (后端不开 include_usage / 后端失败时)。
  let lastTurnUsage: ChatUsage | undefined;

  const banner = () => ({
    model: config.model,
    baseURL: config.baseURL,
    cwd: process.cwd(),
    tools: new ToolPolicyController({
      groups: lastToolGroups,
      maxExpansions: 0,
      tools: runtimeContext.toolRuntime.tools,
    })
      .snapshot(getAgentMode() === 'plan')
      .tools.map((tool) => tool.function.name)
      .join(' · '),
    memoryEnabled: isMemoryEnabled(),
  });

  /**
   * 欢迎引导块:新会话开场写在内容区(banner 之下),教用户怎么开始 / 能做什么。
   * 首次提交任何输入(消息或斜杠命令)前由 layout.dismissWelcomeBlock 整块撤掉——
   * 「一打开就能看见,开始干活就消失」。/clear 清空后重新写一次(回到空会话状态)。
   */
  // 这里只产出**逻辑行**(带色、不带缩进);整块按终端宽度居中由 layout.writeWelcomeBlock
  // 按写入当时的列宽现算,并把逻辑行源记入 layout state——resize 后按新列宽重新居中/折行,
  // 否则块停留在启动宽度,缩窄后被截断成「…」(「提示不随窗口变化」bug)。
  const welcomeLines = (): string[] => {
    const ideNotice = `⚠ ${t('welcome.ideNotice')}`;
    return [
      '',
      `${ui.yellow}${ui.bold}${ideNotice}${ui.reset}`,
      '',
      `${ui.accent}${ui.bold}${t('welcome.gettingStarted')}${ui.reset}`,
      `${ui.dim}· ${t('welcome.start1')}${ui.reset}`,
      `${ui.dim}· ${t('welcome.start2')}${ui.reset}`,
      `${ui.dim}· ${t('welcome.start3')}${ui.reset}`,
      '',
      `${ui.accent}${ui.bold}${t('welcome.capabilities')}${ui.reset}`,
      `${ui.dim}· ${t('welcome.cap1')}${ui.reset}`,
      `${ui.dim}· ${t('welcome.cap2')}${ui.reset}`,
      `${ui.dim}· ${t('welcome.cap3')}${ui.reset}`,
      '',
      `${ui.dim}${t('welcome.try')}${ui.reset}`,
      '',
    ];
  };

  // 开场:按 config.theme 切主题(横幅 / 状态行 / 后续渲染皆用新色),再进 alt screen + 状态基线 + 清内容区。
  // --resume 有历史则渲染对话,否则横幅。
  setTheme(config.theme);
  layout.enterAltScreen();
  refreshStatusBase(history);
  layout.clearContent();
  layout.contentMode();
  if (history.some((m) => m.role === 'user')) {
    // --resume 锚点:先给一行会话摘要(id/消息数/当前模型),新手对恢复状态有定位感,
    // 再铺历史对话。renderHistory 之后不再追加,锚点恒为恢复内容的第一行。
    const anchorCount = visibleHistory().filter((m) => m.role !== 'system').length;
    layout.contentWrite(
      `${ui.dim}${t('repl.resumeAnchor', { id: currentSessionId, count: anchorCount, model: config.model })}${ui.reset}\n`,
    );
    renderTranscript();
    // 强制回尾:同 /resume 命令,renderHistory 展开详情会设 scrollOffset>0,需复位避免闪烁。
    layout.resetScroll();
    layout.repaintViewport();
  } else {
    layout.writeBanner(bannerLines(banner()));
  }
  // 首帧已渲染(banner / 恢复历史)。立刻后台预热重依赖(openai/fast-glob/cli-highlight/ajv/…):
  // 占满用户阅读 banner / 思考 / 打字的时间窗,Worker 冷编译不冻结 TUI,主线程随后分块热加载,
  // 让首次真实请求(首 token)不再付冷加载成本。fire-and-forget,失败静默。
  startPrewarm(defaultWorkerUrl());

  // MCP 连接结果在就绪后补写(后台并行连接,不再阻塞上方首帧);用户已滚动时仍
  // 落在内容区尾部,与启动期其它提示行为一致。
  void mcpReady.then((mcpReport) => {
    if (mcpReport.connected.length > 0) {
      const surface = getMcpToolSurfaceStats();
      const trimmedNote = surface.trimmed > 0 ? `,已裁 ${surface.trimmed} 个维护类工具` : '';
      layout.contentWrite(
        `${ui.dim}  ↳ 已连接 MCP: ${mcpReport.connected.join(', ')} (${surface.registered} 个工具${trimmedNote};外部工具每次均需授权)${ui.reset}\n`,
      );
    }
    for (const warning of mcpReport.warnings) {
      layout.contentWrite(`${ui.yellow}  ⚠ ${warning}${ui.reset}\n`);
    }
  });
  if (!isModelConfigured()) {
    // 未配置 baseURL/apiKey:醒目提示引导 /model(不退出,REPL 仍可用;发消息会失败但不崩)。
    layout.contentWrite(
      `${ui.yellow}  ⚠ 未配置大模型。输入 ${ui.cyan}/model${ui.yellow} 配置 baseURL / apiKey / model(即时生效),或退出后运行 ${ui.cyan}mocode config${ui.yellow} 走向导。${ui.reset}\n`,
    );
  } else {
    // 老用户兜底:若 ~/.mocode/models/ 空,自动把 ~/.mocode/config 的当前 LLM 四键迁成 'default' 预设。
    // 这样 /model list / switch 立即可见,无需手动 /model 重存一遍。幂等:重启只生效一次。
    if (listPresets().length === 0) {
      try {
        const migrated = migrateCurrentToPreset({
          provider: config.provider,
          baseURL: config.baseURL,
          apiKey: config.apiKey,
          model: config.model,
          contextWindow: config.contextWindowTokens,
          anthropicPromptCache: config.anthropicPromptCache,
        });
        if (migrated) {
          layout.contentWrite(
            `${ui.dim}  ↳ 检测到老配置,已自动迁为预设 “${migrated}”(${ui.cyan}/model list${ui.dim} 查看 · /model switch 切换)${ui.reset}\n`,
          );
        }
      } catch {
        // 迁移失败不阻塞启动;用户后续 /model 时仍能手动配。
      }
    }
  }
  // 新会话开场:banner 之后写欢迎引导块(--resume 有历史时不写,历史本身就是上下文)。
  if (!history.some((m) => m.role === 'user')) {
    layout.writeWelcomeBlock(welcomeLines());
  }
  // 外部观察者（supervise 派活的 lane）：画面已就绪、会话 id 已确定，可以接活了。
  // 放在首帧渲染之后而不是函数入口：否则 supervisor 会以为「已经能派」，
  // 派来的话却要等人把那圈启动流程跑完才被消费，中间的空窗看起来像卡死。
  hooks.onReady?.({ sessionId: currentSessionId, workspacePath: sandboxRootOverride ?? process.cwd() });
  // R9.4 空库提示:记忆开着但一条 active 都没有 → 说清「怎么让它有」,而不是让用户
  // 对着空库空转。只在启动时提示一次(不是每轮),且不给 UI 常驻噪音:
  // 「零感知」路线要求的是**行为**里有记忆,不是界面上反复提醒记忆的存在。
  if (isMemoryEnabled()) {
    try {
      const hasActive = loadAll().some((e) => e.status === 'active');
      if (!hasActive) layout.contentWrite(`${ui.dim}  ${t('memory.emptyHint')}${ui.reset}\n`);
    } catch {
      // 读库失败不阻塞启动(与 gcMemories 同口径)
    }
  }
  // 启动时限频自动 GC(24h 闸门,归档+purge 全做):fire-and-forget,
  // 不阻塞进入主循环;runRetention 内部归档本地秒完、reflection 后台跑。可用 MOCODE_AUTO_GC=false 关闭。
  void runtime.session.autoGc().catch(() => undefined);
  /**
   * 切换 agent 模式(Shift+Tab 触发,经 prompt.ts 的 onCycleMode 回调)。
   * cycleMode 翻 agentMode + applyMode 重写 history[0] + refreshStatusBase 设状态行 modeTag;
   * 随后 prompt.ts 自调 redraw() 经 paintInput 把 chip 画出来(光标留输入框,不调 drawStatusBar)。
   */
  const applyMode = (planMode: boolean): void => {
    syncSystemMessage(history, buildSystemMessage(planMode));
  };
  const cycleMode = (): void => {
    const prev = getAgentMode();
    setAgentMode(prev === 'plan' ? 'auto' : 'plan'); // listener 接手 applyMode + refreshStatusBase
    // Shift+Tab 只有 chip 变化,新手可能没感知:内容区补一行确认(与 /plan / /auto 同文案,复用不新造键)。
    layout.contentWrite(`${ui.dim}${t(prev === 'plan' ? 'repl.autoChanged' : 'repl.planChanged')}${ui.reset}\n`);
  };
  // 注册模式变更监听器：cycleMode、/plan、/auto 与 runTurn 调 setAgentMode 时同步触发，
  // 重写 history[0] 系统提示（切 plan 追加 PLAN_MODE_SUFFIX）并刷新状态行 modeTag。
  // 不调 drawStatusBar：INPUT 态由 prompt.ts redraw 画 chip，RUNNING 态由 200ms turnTimer 兜底。
  onModeChange((m) => {
    applyMode(m === 'plan');
    refreshStatusBase(history);
  });

  /**
   * 回滚子流程(由 /rollback 触发):菜单(↑/↓)选轮次 → 选中第 X 轮 = 删第 X 轮及之后 + 预填第 X 轮 user 输入
   * (Enter 重新跑该轮);被删轮次的文件改动走二选一菜单(promptRevertChoice:
   * 撤销文件 / 只撤销消息)。选轮 + 方式菜单均走 raw mode。预填经 pendingPrefill 注入下轮 INPUT。
   */
  const rollbackFlow = async (): Promise<void> => {
    const turnList = runtime.rollback.list();
    if (turnList.length < 1) {
      layout.contentWrite(`${ui.dim}(没有可回滚的轮次)${ui.reset}\n`);
      return;
    }
    const items = turnList.map((t) => ({ firstLine: t.firstLine }));
    let picked: number | null;
    try {
      picked = await promptTurnPicker(items);
    } catch {
      return; // Ctrl+C(SIGINT)→ 取消回滚
    }
    if (picked === null) return; // Esc 取消
    // picked(0-based)= 第 (picked+1) 轮:删该轮及之后(planRollback(picked) 保前 picked 轮),
    // 预填该轮 user 输入。必须经 store 按"尾部对齐的真实用户轮消息"定位——直接按 history 里
    // role==='user' 数下标会把工具附件的合成 user 消息/被剪枝老轮算进去,预填错轮。
    const pickedMessage = runtime.rollback.turnUserMessage(picked, history);
    const firstDiscardedTurnId = runtime.rollback.list()[picked]?.turnId;
    const prefillText = pickedMessage ? textOf((pickedMessage as { content?: unknown }).content) : '';
    const plan = runtime.rollback.plan(picked, history);
    // 清屏(擦选轮菜单 + /rollback 回显)+ 复位 lastView(dim 空),给文件询问一个干净、resize 安全的画面
    layout.clearContent();
    layout.paintInput({
      prompt: '❯ ',
      lines: [''],
      cursorLine: 0,
      cursorCol: 0,
      menu: null,
      dim: true,
    });
    const revertPaths = new Set<string>();
    // 文件撤销:二选一菜单(1=撤销文件改动 / 2=只撤销消息保留文件)
    // 返回 true=撤销文件(把 changes 里所有可撤销的路径加入 revertPaths);
    // false/null(取消/非 TTY/Ctrl+C)=只撤销消息,保留文件改动。
    const changes = plan.changes;
    const revertable = changes.filter((c) => c.snapshotAvailable);
    let revertFiles = false;
    if (changes.length > 0) {
      try {
        const choice = await promptRevertChoice(revertable.length);
        revertFiles = choice === true;
      } catch {
        revertFiles = false; // Ctrl+C(SIGINT)→ 保留文件,只撤销消息
      }
    }
    if (revertFiles) {
      for (const c of revertable) revertPaths.add(c.path);
    }
    const rolledBackFromTurnId = runtimeContext.getCurrentTurnId();
    const turnCountBeforeRollback = runtime.rollback.list().length;
    const rollbackResult = runtime.rollback.apply(plan, history, revertPaths);
    syncTerminalTranscript();
    if (terminalTranscript) {
      terminalTranscript = rollbackTerminalTranscript(terminalTranscript, firstDiscardedTurnId, history);
      saveTerminalTranscript();
    }
    // 被撤销轮次的最终 route 无法再作为可靠 continuation 基线；下一真实 turn 重新由 LLM 选择。
    lastToolGroups = [];
    if (!currentSessionId) currentSessionId = runtime.session.create();
    appendCurrentSessionRuntimeEvent(
      'rollback',
      {
        status: 'applied',
        rolledBackFromTurnId,
        cutoffTurnId: plan.cutoffTurnId,
        retainedTurns: plan.n,
        rolledBackTurns: Math.max(0, turnCountBeforeRollback - plan.n),
        deletedMessages: rollbackResult.deletedMsgs,
        revertedFiles: rollbackResult.revertedFiles,
        conflictedFiles: rollbackResult.conflictedFiles,
        requestedFileCount: revertPaths.size,
      },
      plan.cutoffTurnId,
    );
    try {
      runtime.session.save(history, currentSessionId, queryHistory);
    } catch {
      // 落盘失败不阻断
    }
    // 复显剩余对话(无提示行),输入框预填该轮 user 输入 → 下轮 Enter 重新跑
    layout.clearContent();
    renderTranscript();
    if (rollbackResult.conflictedFiles.length > 0) {
      layout.contentWrite(
        `${ui.yellow}  ⚠ rollback conflict: ${rollbackResult.conflictedFiles.join(', ')} 已在 Agent 提交后变化，未覆盖。${ui.reset}\n`,
      );
    }
    // 末尾补空行:与后续用户消息(❯ bubble)之间分隔。runTurn 在每个 agent 轮结束后
    // contentWrite('\n') 做轮次分隔,/resume 后接 \n\n,/theme·/model 后接 \n;
    // rollbackFlow 原本漏了这一行,renderHistory 末尾的 batch 摘要行 / assistant 文本
    // 收口后,续写位未稳到新空行,下一次 echoInput 的 ❯ 气泡会黏在最后一条输出后面。
    layout.contentWrite('\n');
    // 回滚后强制回尾:确保 scrollOffset=0，避免后续 showLiveBatch 在冻结视口下
    // 调用 repaintViewport 导致工具信息闪烁/滚动消失（rollback 后用户继续输入触发新 agent
    // 运行时，若 scrollOffset 意外 >0，contentWrite 只喂缓冲不物理写，showLiveBatch 的
    // repaintViewport 画出不含新摘要的冻结窗口 → 工具信息"闪现后消失"）。
    layout.resetScroll();
    pendingPrefill = prefillText.split('\n');
  };

  /**
   * 跑一轮 agent(enterRunningMode 已由调用方完成):startRunningListener → runAgent → autosave / reflect。
   * plan 模式传 planMode=true(runAgent 用 planChatTools 只读子集)。返 ok=正常结束(未中断 / 未抛错),
   * 供调用方决定是否弹审批面板。execute 轮的合成输入也走这里。
   *
   * routedCancel=true 表示 LLM 预路由阶段被 Ctrl+C 撤回(路由还没跑完、runAgent 未启动):
   * 不报错不落盘,主循环擦气泡 + pendingPrefill 回填输入框(与 500ms 撤回窗口同语义)。
   *
   * 多模态:路由完成后才把 pendingAttachments flush 进 userInput(延迟到路由之后——路由阶段
   * 撤回保留附件且 side channel 不错位);有图时构造 ContentPart[] 数组,无图时保持 string
   * (向后兼容,且 messageTokens 走 estimateTokens 不走 IMAGE_TOKEN_COST)。
   * side channel 记录本轮 msg 在 history 的 index → attachments,供 renderHistory 复显文件名。
   */
  const runTurn = async (
    input: string,
    planMode: boolean,
    placeholder: string,
    inheritedToolPolicy?: ToolPolicyController,
  ): Promise<{ ok: boolean; toolPolicy?: ToolPolicyController; routedCancel: boolean }> => {
    let ok = false;
    let routedCancel = false;
    let signal: AbortSignal | undefined;
    let toolPolicy = inheritedToolPolicy;
    let initialToolRoute: Record<string, unknown> | undefined;
    /** 本轮最后一条 assistant 正文（外部观察者要在轮末拿它当交接摘要）。 */
    let finalText: string | null = null;
    /** 本轮结束方式与显式编辑文件:轮末「下一步」候选(A 档规则)要用。 */
    let finalTermination: 'completed' | 'aborted' | 'max_steps' = 'completed';
    let finalEditedFiles: string[] = [];
    let terminalTurn: TerminalTurnTranscript | undefined;
    const priorTurnId = runtimeContext.getCurrentTurnId();
    // 继承 toolPolicy 的合成执行轮没有独立路由;真实用户轮在 await routeToolGroups 完成后置 true。
    // 路由完成前 Ctrl+C = 撤回本轮消息(routedCancel),之后才是"中断 agent 执行"(原 abort 语义)。
    let routingDone = toolPolicy != null;
    try {
      beginTurnSuggestions();
      signal = startRunningListener(placeholder);
      // MCP 后台连接兜底:启动后在连接完成前就发消息的极端窗口,先等就绪再路由,
      // 保证路由看到的工具表含 MCP 工具(否则本 turn 工具簇不含 mcp__,模型路由失真)。
      await mcpReady.catch(() => undefined);
      // 入口设定本轮初始模式（合成执行轮传 false→auto；用户轮传当前 mode）。
      // setAgentMode 触发 listener 重写 history[0]；模式只由用户面切换，runAgent 每步读取当前值。
      setAgentMode(planMode ? 'plan' : 'auto');
      // 会话中途新增/修改 skill 后,普通对话轮也刷新系统提示,使新 skill 立即可见于模型,
      // 不必等切模式 / /cd / /clear / 重启。listSkills 内部按签名热重载,此处只触发重建。
      if (!inheritedToolPolicy && skillsChangedSinceLastObserve()) {
        applyMode(getAgentMode() === 'plan');
      }
      // 仅真实用户轮清除上一轮 inline skill 激活态。plan 审批后的合成执行轮继承
      // 同一 controller 与 skill deny，避免审批边界意外扩权。
      if (!inheritedToolPolicy) clearSkillActivation();
      // 每个真实用户 turn 强制由轻量 LLM 选择最小工具簇。plan 审批后的合成执行轮
      // 传 inheritedToolPolicy，复用同一个 controller/version，不做第二次路由。
      // 路由 await 期间 Ctrl+C（signal.aborted=true）→ 撤回本轮。两条路径都覆盖:
      //   (a) routeToolGroups 抛 abort(流读取中途 abort)→ 下方 catch 分支;
      //   (b) OpenAI 流式在响应接近读完时 abort 会正常 resolve 而非 reject
      //       (trace 实测:Ctrl+C 后 8ms 路由仍返回)→ 返回后必须显式查 signal.aborted。
      if (!toolPolicy) {
        const previousGroups = [...lastToolGroups];
        const decision = await routeToolGroups({
          input,
          previousGroups,
          planMode,
          attachmentNames: pendingAttachments.map((image) => image.name),
          signal,
          transport: runtimeContext.modelTransport,
          tools: runtimeContext.toolRuntime.tools,
        });
        // 路由期间用户按了 Ctrl+C（signal 已 abort）→ 撤回,丢弃路由结果。
        // 关键:即使 routeToolGroups 因流已读完而"成功"返回,也必须据此撤回,
        // 否则 routingDone 被误置 true → 进 runAgent → 普通 abort(不回填)。
        if (signal?.aborted) {
          routedCancel = true;
          return { ok: false, toolPolicy: undefined, routedCancel: true };
        }
        routingDone = true; // 路由完成且未被中断 → Ctrl+C 回归"中断执行"语义
        toolPolicy = new ToolPolicyController({
          groups: decision.groups,
          reason: decision.reason,
          confidence: decision.confidence,
          tools: runtimeContext.toolRuntime.tools,
        });
        lastToolGroups = toolPolicy.groupNames;
        initialToolRoute = {
          policyId: toolPolicy.id,
          groups: toolPolicy.groupNames,
          previousGroups,
          inheritPrevious: decision.inheritPrevious,
          confidence: decision.confidence,
          reason: decision.reason,
          latencyMs: decision.latencyMs,
          fallback: decision.fallback,
          planMode,
        };
      }
      // 路由完成后才 flush 附件:路由阶段撤回(routedCancel)保留 pendingAttachments,
      // 回填后用户再发随消息一起带走;side channel 也不会在未 push user msg 时错写 index。
      const imgs = pendingAttachments;
      pendingAttachments = [];
      syncPendingAttachChips(); // 已随消息提交:清脚栏 pending chip(归属显示在 echoInput 的气泡下)
      const userInput: string | ContentPart[] =
        imgs.length === 0
          ? input
          : [
              { type: 'text' as const, text: input },
              // detail 故意不设(留 undefined,JSON.stringify 时被丢弃):OpenAI 认 'auto'/'low'/'high',
              // 但 MiniMax 只认 'low'/'default'/'high'——'auto' 不是合法枚举值,某些后端会 400。
              // 不传 detail 让各 provider 用自己的默认值(OpenAI 默认视为 auto,MiniMax 默认 default),
              // 是唯一在两边都不出错的写法。
              ...imgs.map((a) => ({
                type: 'image_url' as const,
                image_url: { url: a.dataUrl },
              })),
            ];
      const msgIndex = history.length; // runAgent push 后 = 这个 index
      if (imgs.length) messageAttachments.set(msgIndex, imgs);
      // 运行中每步 chat() 返回后刷新状态行 context 用量条(用 fresh lastUsage / 估算),
      // 否则整轮冻结在轮首 refreshStatusBase 的值,「执行 grep」时 2k/1000k 不动。
      // 前摄通道的每轮限额在此重置(R3.4):按进程计会让常驻 REPL 几轮后永久静默。
      resetProactiveTurn();
      syncTerminalTranscript();
      terminalTranscript ??= createTerminalTranscript(history);
      terminalTurn = createTerminalTurn(
        userInput,
        imgs.map((image) => image.name),
      );
      const result = await runAgent(
        history,
        userInput,
        signal,
        () => {
          refreshStatusBase(history);
          layout.drawStatusBar();
        },
        toolPolicy,
        initialToolRoute,
        // R17:每用户轮现算一次「本会话内新增/更新的记忆」。走 ephemeral 尾注,不重建
        // history[0](否则整段对话的前缀缓存每轮失效)。基线无变化时返回空串 → 零注入。
        buildMemoryTailSnapshot(isMemoryEnabled()),
        runtime,
        () =>
          drainSteeringMessages().map((text) => {
            echoInput(text);
            queryHistory.push(text);
            terminalTurn?.addUser(text);
            return text;
          }),
        terminalTurn,
      );
      // 撞限 salvage 摘要要在 TUI 落地:runAgent 只把 finalText 带回不渲染,主线撞限的
      // 收尾摘要若不打印,这笔收尾请求的 token 就白花(用户只看到「达到最大步数」一行)。
      if (result.terminationReason === 'max_steps' && result.finalText) {
        layout.contentWrite(result.finalText.endsWith('\n') ? result.finalText : `${result.finalText}\n`);
        terminalTurn.addText(result.finalText);
      }
      finalText = result.finalText;
      finalTermination = result.terminationReason;
      finalEditedFiles = result.editedFiles ?? [];
      if (toolPolicy) lastToolGroups = toolPolicy.groupNames;
      // 本轮 token 累计(底栏模式 chip 右边显示)。undefined = 后端不开 include_usage。
      // 状态栏统一在 finally 刷新，确保正常、中断、异常都经过同一 plan 收尾路径。
      lastTurnUsage = result.usage;
      ok = !signal.aborted; // 中断(Ctrl+C)→ runAgent 已还原 history,ok=false 不弹审批
      // 成功轮次自动落盘(崩溃也保住上一轮);新会话首轮分配 id
      if (!currentSessionId) currentSessionId = runtime.session.create();
      try {
        runtime.session.save(history, currentSessionId, queryHistory, lastToolGroups);
      } catch {
        // 落盘失败不阻断 REPL
      }
      // 后台反思:每 reflectEveryN 轮 fire-and-forget 一次(与下一轮 agent 并发,不阻塞)。
      // 已有在飞任务 / autoReflect 关 → kickoff 内部自守卫。快照同步取(避免下一轮 mutate history 竞态)。
      // 召回计数脏集在此统一落盘:搜索本身不再写盘(纯读语义),一轮一次即可。
      flushRecallStats();
      // R4.1:前摄计数同样是内存累计(每次工具调用都写盘会变成写放大热点),
      // 与召回计数一起在轮末落一次。健康快照仍只由 /memory health 与退出路径写,
      // 因为它要读全库 + 算 stale,不该每轮付这个成本。
      flushProactiveStats();
      // R18:每轮静默召回的计数同样在内存累计,轮末落一次。
      flushTurnRecallStats();
      // R19:抑制事件按 (session, memoryId, channel, reason) 在内存聚合成一行,
      // 轮末落一次。逐条落盘实测一周 14 MB,其中 99% 是重复的 already_fired/per_turn_limit。
      flushAdoptionSuppressions();
      turnCount++;
      if (turnCount % config.reflectEveryN === 0) {
        kickoffReflection(snapshotTranscript(history, 20));
      } else {
        // R11:非反思轮才轮到情节巩固。两者共用同一个在飞槽位(后台 LLM 任务串行,
        // 不并压两条请求给后端),所以放在 else 里而不是紧跟其后 —— 否则反思刚占住
        // 槽位,巩固这一轮必然被静默跳过,实际 cadence 会漂移成"只有反思没命中时才跑"。
        // 无候选时它是纯本地计算,零成本返回。
        kickoffConsolidation();
      }
    } catch (e) {
      ok = false;
      if (toolPolicy) lastToolGroups = toolPolicy.groupNames;
      // 路由阶段 Ctrl+C = 撤回本轮消息(非"中断执行"):query 未进 queryHistory、无 user msg
      // 进 history,故不报错不落盘;finally 结算状态栏后早退,主循环擦气泡 + pendingPrefill
      // 回填输入框(与 500ms 撤回窗口同语义)。e 为 routeToolGroups rethrow 的 abort,不消费、不打印。
      if (!routingDone && signal?.aborted) {
        routedCancel = true;
        return { ok: false, toolPolicy: undefined, routedCancel: true };
      }
      // 请求失败也保存已确认提交的 query，确保立即退出后仍可通过 ↑ 或 resume 找回。
      if (!currentSessionId) currentSessionId = runtime.session.create();
      try {
        runtime.session.save(history, currentSessionId, queryHistory, lastToolGroups);
      } catch {
        // 落盘失败不覆盖原始请求错误
      }
      // 多模态相关错误友好提示:OpenAI/Anthropic 等会报 "does not support image" / "vision" / "multimodal" 等关键词,
      // 直接给原文对中文用户不友好。这里翻译成中文 + 提示 /model 换视觉模型。
      const msg = e instanceof Error ? e.message : String(e);
      const lower = msg.toLowerCase();
      // 只有明确的「能力不支持」才显示换模型提示。不能仅因错误里出现 image/vision
      // 就下结论:例如 MiniMax 会因 `image_url.detail=auto` 返 400 invalid params，
      // 模型本身仍支持视觉。参数/格式错误应保留原始 provider 诊断，方便准确修复。
      const isImageParameterError =
        /\b(?:invalid|unsupported)\s+(?:image\s+)?(?:detail|parameter|param|format|url)\b/i.test(lower);
      const isVisionUnsupportedError =
        !isImageParameterError &&
        (/\b(?:does not support|doesn't support|not supported|unsupported)\b.{0,48}\b(?:image|vision|multimodal|media)\b/i.test(
          lower,
        ) ||
          /\b(?:image|vision|multimodal|media)\b.{0,48}\b(?:is not supported|not supported|unsupported)\b/i.test(
            lower,
          ) ||
          /(?:不支持|不具备).{0,12}(?:视觉|图片|图像|多模态)|(?:视觉|图片|图像|多模态).{0,12}(?:不支持|不可用)/.test(
            msg,
          ));
      if (isVisionUnsupportedError) {
        layout.contentWrite(
          `${ui.red}${t('repl.errorLabel')}${ui.reset} ${t('repl.visionUnsupported', { model: `${ui.accent}${config.model}${ui.reset}` })}${ui.dim}${t('repl.originalError', { message: msg })}${ui.reset}\n`,
        );
        layout.contentWrite(`${ui.dim}${t('repl.visionHint')}${ui.reset}\n`);
      } else {
        // 常见错误翻译:认证 / 限流 / 超时 / 网络 / 上下文超长 → 中文引导(新手第一堵墙);
        // 认不出的错误保留原始 provider 诊断,不瞎猜。
        const kind = classifyChatError(msg);
        if (kind) {
          const key = LLM_ERROR_HINT_KEYS[kind];
          layout.contentWrite(
            `${ui.red}${t('repl.errorLabel')}${ui.reset} ${t(key, { base: config.baseURL, model: config.model })}\n`,
          );
          layout.contentWrite(`${ui.dim}${t('repl.originalError', { message: msg })}${ui.reset}\n`);
        } else {
          layout.contentWrite(`${ui.red}${t('repl.errorLabel')}${ui.reset} ${msg}\n`);
        }
      }
    } finally {
      const turnId = runtimeContext.getCurrentTurnId();
      if (terminalTurn && terminalTranscript && turnId !== undefined && turnId !== priorTurnId) {
        terminalTranscript.turns.push({ turnId, messages: terminalTurn.messages });
        saveTerminalTranscript();
      }
      stopRunningListener();
      // 纯 plan 轮正常结束后仍需等待审批/细化，继续展示；其余终态统一结算。
      // 结算只隐藏当前 fingerprint，不修改 notes；后续内容或 mtime 变化会自动重新显示。
      const waitingForPlanApproval = ok && planMode && getAgentMode() === 'plan';
      if (!waitingForPlanApproval) settlePlanStatus();
      layout.setLiveUsage(undefined); // 轮末清实时 chip,回 INPUT 态不再显示
      refreshStatusBase(history, lastTurnUsage);
      layout.drawStatusBar();
    }
    if (!routedCancel) layout.contentWrite('\n'); // 轮次之间空行(路由撤回由主循环 rewindContent 擦除,不补空行)
    // 「下一步」候选:轮末在内容区尾部写一段可点击候选(A 档规则零 token 先出,
    // LLM 档结果异步到达后原地重写)。失败/中止的轮次同样有价值(「修一下刚才的报错」),
    // 故不按 ok 过滤;路由撤回的轮次什么都没发生,跳过。
    if (!routedCancel) {
      offerNextSteps(input, history, {
        finalText,
        terminationReason: finalTermination,
        editedFiles: finalEditedFiles,
      });
    }
    // 外部观察者（supervise 派活的 lane）：这一轮跑完了，交出结论。
    // 撤回的轮次不算一轮——它什么都没执行，报上去会让控制面误判任务已完成。
    if (!routedCancel) hooks.onTurnFinished?.({ ok, finalText });
    return { ok, toolPolicy, routedCancel };
  };

  /** 把 picker 选中的会话加载进 REPL(刷 history + 重建 snapshots + 重画)。/resume / /sessions 共用。 */
  async function resumeFromPick(pick: SessionPickerItem | null): Promise<void> {
    if (!pick) return; // Esc / Ctrl+D 取消
    // R6.1:切换前把**当前**会话落成情节记忆——下面 history.length=0 之后内容就没了。
    // 幂等,重复切换只会刷新同一条。
    finalizeCurrentEpisode(currentSessionId, history, queryHistory);
    const loaded = runtime.session.resume(pick.id);
    if (!loaded || !loaded.history.length) {
      layout.contentWrite(`${ui.yellow}${t('repl.loadFailed')}${ui.reset}\n`);
      return;
    }
    // Bind before rebuilding the prompt, or it can retain the previous session's notes path.
    currentSessionId = loaded.id;
    if (loaded.history[0]?.role === 'system') {
      syncSystemMessage(loaded.history, buildSystemMessage(false));
    }
    history.length = 0;
    history.push(...loaded.history);
    queryHistory = loaded.queryHistory ? [...loaded.queryHistory] : queryHistoryFromMessages(loaded.history);
    // R17:换会话是会话边界,尾注基线重拍——否则被切换掉的那段会话里写的条目,
    // 会在续接会话的第一轮被当成「新学到的」重复播报。
    captureMemoryBaseline();
    lastToolGroups = [...(loaded.lastToolGroups ?? [])];
    setAgentMode('auto'); // 续接重置为 auto(mode 不落盘;listener 重写 history[0] 回 auto,与 loaded 幂等)
    contextState.lastUsage = undefined;
    contextState.lifecycleStats = undefined;
    contextState.ephemeralText = undefined;
    contextState.activeTools = undefined;
    contextState.promptAnchor = undefined; // 续接:旧会话的实测锚点不得外推到新 history
    lastTurnUsage = undefined; // 续接:旧会话的 token 累计已无意义,清空等下轮覆写
    layout.clearContent();
    // 锚点行:会话 id / 消息数 / 当前模型,给续接的会话一个定位起点(与 --resume 启动路径同文案)。
    const anchorCount = visibleHistory().filter((m) => m.role !== 'system').length;
    layout.contentWrite(
      `${ui.dim}${t('repl.resumeAnchor', { id: loaded.id, count: anchorCount, model: config.model })}${ui.reset}\n\n`,
    );
    renderTranscript();
    // 强制回尾:renderHistory 展开 mutation 工具详情会经 contentInsertAfter 设置 scrollOffset>0;
    // 先把"已续接会话"提示写入缓冲，再统一回尾重画，避免切换后视口停留在历史顶部。
    layout.resetScroll();
    layout.repaintViewport();
  }

  let hasSubmittedInput = false;
  while (true) {
    // 运行态 Ctrl+G 打开的输入面板可能在 agent 结束时仍开着:等它关闭再进 INPUT 态,
    // 否则面板与 promptWithSlashMenu 两个 keypress 监听抢键;面板确认的内容随后经 getRunningInput 预填。
    await waitForRunningComposer();
    refreshStatusBase(history);
    // 后台反思若已完成(上轮 fire-and-forget),在安全点 flush 一行 dim 摘要:
    // 不在 RUNNING 态写——防与正在跑的 agent 争屏(contentWrite / 状态行)。
    const reflectRes = getLastReflectResult();
    if (reflectRes) {
      layout.contentWrite(`  ${ui.gray}↳ ${formatReflectResult(reflectRes)}${ui.reset}\n`);
      clearLastReflectResult();
    }

    let input: string[];
    // 所有斜杠命令和 Agent 轮次共用同一个输出→输入边界，避免某条命令漏写第二个 \n
    // 后下一条 ❯ 气泡紧贴确认文案；已有多余空行也会收敛为恰好一行。
    if (hasSubmittedInput) layout.normalizeInputBoundary();
    layout.enterInputMode(t('repl.idle'));
    // 运行中按 Tab 排队的轮次排在最前：它就是「下一轮」，不该再等用户敲一遍。
    // 取走即消费（takeQueuedTurn 是 shift），本轮结束前用户再按 Tab 排的会排到下下轮。
    const queuedTurn = takeQueuedTurn();
    if (queuedTurn) {
      input = [queuedTurn];
    } else
      try {
        const picked = await promptWithSlashMenu({
          prompt: PROMPT,
          commands: buildSlashCommands(),
          onCycleMode: cycleMode,
          onPasteImage: pasteImageFromClipboard,
          hasPendingAttachments: () => pendingAttachments.length > 0,
          clearPendingAttachments: () => {
            pendingAttachments = [];
            syncPendingAttachChips();
          },
          // 第二输入源（supervise 派活 / 插话）：只在空闲输入框里取，人正在打字时不抢。
          // 不传就是零行为变化——手敲 mocode 永远走不到这支分支。
          ...(hooks.takeExternalTurn ? { takeExternalTurn: hooks.takeExternalTurn } : {}),
          ...(hooks.externalExitRequested ? { externalExitRequested: hooks.externalExitRequested } : {}),
          // Ctrl+R / Ctrl+P 历史搜索候选源:惰性工厂——当前会话内存 queryHistory + 最近落盘会话,
          // 聚合要读盘,只有面板真正打开(Ctrl+R/P)才求值,平常轮次零开销
          history: () => collectQueryHistory(queryHistory).map((e) => e.text),
          // /rollback 预填优先;否则上一轮运行中 typeahead 打的字 → 预填进输入框,用户可改可发
          ...(pendingPrefill
            ? { initialLines: pendingPrefill }
            : getRunningInput()
              ? { initialLines: [getRunningInput()] }
              : {}),
        });
        if (picked === null) break; // 空 prompt Ctrl+D
        input = picked;
      } catch {
        break; // Ctrl+C(SIGINT)/ 异常 → 退出
      }
    pendingPrefill = null; // 预填已消费,清空
    clearRunningInput(); // 预填已消费,清空(下轮运行态从空开始)

    let joined = input.join('\n');
    const line = joined.trim();
    if (!line) continue;
    hasSubmittedInput = true;
    if (line === '/exit' || line === '/quit') break;

    // 首次提交任何输入(消息或斜杠命令)→ 撤掉欢迎引导块,不让它出现在工作画面里。
    layout.dismissWelcomeBlock();

    // RUNNING 态:回显输入 → 底栏改 dim 占位、光标回内容续写位
    const cmd = line.split(/\s+/)[0];
    // 命令被刻意改写成别的内容后转发给 agent(如 /init)。这类不算"未知命令"。
    let forwardToAgent = false;
    // 语言命令把视觉分隔放在确认文案之后；避免回显后先空一行、下一条命令却紧贴确认。
    const rowsToRewind = echoInput(joined, cmd !== '/language');
    const state = runningStateFor(cmd);
    const placeholder = state.placeholder;
    refreshStatusBase(history);
    layout.enterRunningMode(state.status, placeholder);

    // ── 斜杠命令分发(repl/commands/)──
    // dispatchCommand 按 registry 顺序问每个 handler;handler 自判 line 是否归它管,
    // 不归返回 unhandled 继续往下问。全部 unhandled = 没有这条命令,落到下方未知命令兜底。
    // /exit /quit 例外:它们在 dispatch 之前 break(见上),不进 registry。
    {
      const outcome = await dispatchCommand({
        line,
        cmd,
        inputLines: input,
        history,
        contextState,
        runtime,
        // 访问器暴露闭包 `let`:命令会写它们(/clear 换 session id、/resume 换整个会话),传值会丢写回。
        state: {
          get currentSessionId() {
            return currentSessionId;
          },
          set currentSessionId(v) {
            currentSessionId = v;
          },
          get lastTurnUsage() {
            return lastTurnUsage;
          },
          set lastTurnUsage(v) {
            lastTurnUsage = v;
          },
          get turnCount() {
            return turnCount;
          },
          set turnCount(v) {
            turnCount = v;
          },
          get queryHistory() {
            return queryHistory;
          },
          set queryHistory(v) {
            queryHistory = v;
          },
          get lastToolGroups() {
            return lastToolGroups;
          },
          set lastToolGroups(v) {
            lastToolGroups = v;
          },
        },
        attachments: {
          list: () => pendingAttachments,
          clear: () => {
            pendingAttachments = [];
            syncPendingAttachChips();
          },
          push: (att) => {
            pendingAttachments.push(att);
            syncPendingAttachChips();
          },
        },
        buildSystemMessage,
        banner,
        welcomeLines,
        renderTranscript,
        recordCompaction,
        refreshStatusBase,
        applyMode,
        cycleMode,
        runTurn,
        resumeFromPick,
        rollbackFlow,
      });
      switch (outcome.kind) {
        case 'next':
          continue;
        case 'exit':
          break;
        case 'forward':
          // 改写输入后当普通消息发给 agent(/init)。不 continue:fall through 到发送路径。
          joined = outcome.input;
          forwardToAgent = true; // 不是"没匹配上",别被下方未知命令兜底拦掉
          break;
        case 'unhandled':
          break; // 没有这条命令:落到下方未知命令兜底
      }
      // switch 的 break 只跳出 switch;'exit' 需要跳出 while,用显式二次判断。
      if (outcome.kind === 'exit') break;
    }

    // ── 斜杠命令分发到此为止:除 /exit /quit(dispatch 之前 break)外,全部命令已搬到
    // repl/commands/ 下,由上方 dispatchCommand 按 registry 顺序处理。
    // unhandled 落到下面的未知命令兜底。

    // 未知斜杠命令兜底:拼错的 /hepl 会一路走到这里——只拦「长得像命令」的输入
    // (单个前导 / + 词字符),像 /tmp/foo/bar、/src/index.ts:12:5 这类路径
    // (在编码 agent 里很常见,且同样以 / 开头)必须放行,不能当成拼错的命令。
    if (isCommandShape(cmd) && !forwardToAgent) {
      const suggestion = suggestCommand(cmd);
      layout.contentWrite(`${ui.yellow}${t('repl.unknownCommand', { value: cmd })}${ui.reset}\n`);
      if (suggestion) {
        layout.contentWrite(`${ui.dim}${t('repl.didYouMean', { value: suggestion })}${ui.reset}\n`);
      }
      layout.contentWrite(`${ui.dim}${t('repl.unknownCommandHint')}${ui.reset}\n`);
      continue; // 与其他命令一致:回 INPUT 态由循环顶部的 normalizeInputBoundary + enterInputMode 负责
    }

    // 排队消息入队时即已确认 → 跳过 500ms 撤回窗口,直接发送。
    const shouldCommit = await awaitPendingRecall(input);
    if (!shouldCommit) {
      // 撤回:气泡从内容区擦掉 + 行放回输入框(下轮 promptWithSlashMenu 经 initialLines 消费)+ 切回 INPUT 视觉。
      // pendingAttachments **保留** —— 撤回的是输入文本不是意图,再发时随消息一起带走
      // (runTurn 入口的 pendingAttachments.flush 仍按现有逻辑把附件塞进 userInput)。
      layout.rewindContent(rowsToRewind());
      pendingPrefill = input;
      syncPendingAttachChips(); // 撤回:echoInput 清掉的脚栏 chip 按保留的 pendingAttachments 恢复
      layout.enterInputMode(t('repl.idle'));
      continue;
    }
    // 只记录已过撤回窗口的真实用户 query；slash 命令和合成执行轮不会走到这里。
    queryHistory.push(joined);
    // 排队消息沿用「入队那一刻」的模式(用户在运行中预加载时选的模式);普通消息读当前模式。
    const initialPlan = getAgentMode() === 'plan';
    const turn = await runTurn(joined, initialPlan, placeholder);
    if (turn.routedCancel) {
      // 路由阶段 Ctrl+C 撤回:与 500ms 撤回窗口同语义——气泡擦掉 + 行回填输入框
      // (下轮 promptWithSlashMenu 经 initialLines 消费)+ 切回 INPUT 视觉。
      // queryHistory 在 runTurn 前已 push,撤回的 query 未真正执行,撤销;
      // pendingAttachments 保留(路由完成前未 flush),再发时随消息一起带走。
      queryHistory.pop();
      layout.rewindContent(rowsToRewind());
      pendingPrefill = input;
      syncPendingAttachChips(); // 撤回:脚栏 chip 按保留的 pendingAttachments 恢复
      layout.enterInputMode(t('repl.idle'));
      continue;
    }
    // plan 轮正常结束(未中断 / 未抛错)→ 看轮末模式决定:
    //  - 仍 plan:模型只产计划就 STOP(模型已无 switch_mode 工具)→ 弹审批面板(原行为)。
    //  - 已 auto:本轮被切到 auto 模式(用户用 /auto 触发的合成执行轮)→ 跳过审批,不重复打扰。
    if (initialPlan && turn.ok && getAgentMode() === 'plan') {
      // 桌宠:计划审批面板弹出期间广播 waiting_human(红灯闪烁);面板不在 runAgent/hooks 体系内,
      // 需在此单独广播——用户响应后由下一次 /pet 状态事件(或 idle 兜底)覆盖。
      sendState('waiting_human');
      const executePlanOption = t('plan.execute');
      const res = await promptIntervention({
        type: 'choice',
        title: t('plan.ready'),
        detail: t('plan.approvalDetail'),
        options: [executePlanOption, t('plan.refine')],
      });
      sendState('idle');
      if (res.action === 'selected' && res.value === executePlanOption) {
        // setAgentMode('auto') 由 runTurn 入口做(listener 重写 history[0] 回 auto);这里只切运行态 + 合成执行轮。
        layout.enterRunningMode(t('plan.running'), t('plan.executing'));
        await runTurn(t('plan.executePrompt'), false, t('plan.executing'), turn.toolPolicy);
      }
    }
  }

  // R6.1:退出前落情节(纯本地、零 LLM,毫秒级;放在反思之前——反思能从本轮情节里
  // 读到「这个会话干了什么」,顺序反了就少一段素材)。
  finalizeCurrentEpisode(currentSessionId, history, queryHistory);
  // R4.1:退出时写一份健康快照。放这里而不是每轮:它要读全库 + 算 stale,
  // 每轮付这个成本不值当。
  // 注意:healthPath() 是**固定路径**(.mocode/memory-health.json),每次都是覆盖写,
  // 所以磁盘上只有「最后一次生成」的那份,不构成历史趋势线。想留存历史需自行按时间戳
  // 复制出去。快照只在退出与 /memory health 时生成,而 /memory health 是现场重算的,
  // 因此读这个文件判断现状前先看它的 generatedAt。
  // 退出兜底反思:短会话(1–2 轮)永远到不了 cadence,退出是唯一能确保发生的边界。
  // reflectOnExit 内部已含 drain(等在飞收尾),所以不必再单独调 drainMemoryBackground。
  // 放在写健康快照**之前**:这样快照能看到本轮新增的条目与计数,不会留下"刚反思完、
  // 快照却还是旧数字"的错位。
  await reflectOnExit(snapshotTranscript(history, 20));
  flushProactiveStats();
  flushTurnRecallStats();
  flushAdoptionSuppressions();
  pruneAdoptionLedger();
  writeMemoryHealth(isMemoryEnabled());
  await runtime.close();
  await closeAllMcp();
  layout.exitAltScreen();
}
