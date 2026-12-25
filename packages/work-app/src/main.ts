import { isPetCharacter, normalizePetCharacter, type PetCharacterId } from './pet-characters.js';
import { DesktopPet } from './desktop-pet.js';
import { app, BrowserWindow, Menu, Notification, clipboard, dialog, ipcMain, nativeImage, nativeTheme, net, screen, session as electronSession, shell, type MenuItemConstructorOptions } from 'electron';
import { execFile } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import {
  normalizeWorkPresetDraft,
  readWorkPreset,
  reasoningCapabilityForPreset,
  writeWorkPreset,
  type EffortValue,
  type ReasoningCapability,
  type WorkPresetDraft,
  type WorkPresetFile,
} from './model-config.js';
import { ATTACHMENT_EXTENSIONS, configureAttachmentModulePath, historyAttachments, readAttachment } from './attachments.js';
import { readDocumentImage } from './document-images.js';
// 计划解析与渲染层共用同一份（renderer 走 ../plan.js），否则侧栏的 n/m 与面板会对不上。
import { parsePlan } from './plan.js';
// 右键菜单的「弹哪些项」是纯决策，抽成纯函数便于单测（Menu 在无头环境造不出来）。
import { contextMenuPlan } from './context-menu.js';
import {
  isRealUserMessage,
  forkFromTranscript,
  rollbackFromTranscript,
  type RawSessionRecord,
} from './truncate-session.js';
import { clampToWorkArea } from './window-fit.js';
import { SupervisorAgent, type SupervisorPanelState } from './supervisor-controller.js';
import { closeAllRecoveryLogs, compactRecoveryLogs, deleteRecoveryLog, mobileRecoveryPage, readRecoveryAsync, recoveryLog, type RecoveryAttachment, type RecoveryEnvelope, type RecoveryLog, type RecoverySnapshot } from './recovery-log.js';
import { compactedHistorySummary, seedBranchRecovery, type HistoryItem } from './transcript-view.js';
import { tMain } from './i18n/main.js';
import { DesktopActivityTracker } from './desktop-activity.js';
// 浏览器面板的分区名由主进程与渲染层共用，见 browser-panel.ts。
import { panelPartitionFor } from './browser-panel.js';
import { BrowserHost, denySessionPermissions, validatePanelUrl } from './browser-host.js';
import { TerminalHost } from './terminal-host.js';
import { MobileServer, type MobileTaskSummary } from '@mocode/mobile-app/server';
import { NgrokTunnel, loadRemoteConfig, saveRemoteConfig, validDomain } from './remote/ngrok.js';
import {
  cancelVoiceDownload,
  downloadVoiceModel,
  isDownloading,
  removeVoiceModel,
  transcribe,
  voiceModelStatus,
  warmUpRecognizer,
  type VoiceDownloadProgress,
} from './voice/asr.js';
import { VoiceSelection } from './voice/remote.js';
import {
  SESSION_DIR_RE,
  archiveProjectSession,
  countProjectSessions,
  isNoiseWorkspace,
  listArchivedSessions,
  listProjectSessions,
  readSessionHistory,
  readWorkspaceRegistry,
  restoreArchivedSession,
  sessionLastActiveAt,
} from './workspace-sync.js';
// 侧栏排序键的对账规则（纯函数）：修复历史上被写成 now 的 updatedAt。
import { planSortKeyRepair } from './task-order.js';
// 「点了 + 但一句话都没发」的空草稿判定（纯函数）：选中项离开它就丢弃，见 discardEmptyDrafts。
import { discardableDraftIds } from './task-draft.js';
import {
  deleteMcpServer,
  deleteSkill,
  importMcpJson,
  importSkillsFromFolder,
  importSkillsFromZip,
  installFromMarket,
  listInstalledSkills,
  listMcpServers,
  loadSkillMarket,
  mcpConfigPath,
  openSkillFolder,
  saveMcpServer,
  toggleMcpServer,
} from './extensions.js';
import {
  buildCatalogPick,
  catalogSnapshotPath,
  flattenSupportedEntries,
  filterEntries,
  hasCatalogSnapshot,
  readCatalogSnapshot,
  refreshCatalog,
} from './catalog.js';
// 提供商（端点 + 凭据）与「拉端点全部模型」。与 core 的 src/config/providers.ts、
// src/models/provider-models.ts 同契约、各持一份实现（work-app 不跨包 import core）。
import {
  countPresetsByProvider,
  deleteProvider,
  listPresetFiles,
  listProviders,
  maskProviderKey,
  migrateProvidersFromPresets,
  readProvider,
  saveProvider,
  summarizeProvider,
  syncPresetsToProvider,
} from './provider-store.js';
import { fetchProviderModels } from './provider-models.js';
import {
  AgentHostClient,
  resolveMocodeHostLaunchSpec,
  type HostCommand,
  type HostEnvelope,
} from '@mocode/runtime/host';
import { isUserConfigEnvKey } from '@mocode/protocol';
import { TREE_SKIP_DIRECTORIES, commitStaged, discardFiles, filterIgnoredPaths, gitCommitFile, gitCommitFiles, gitDiff, gitFileDiff, gitFileStats, gitLog, gitRepos, gitStatus, invalidateRepoDiscovery, listRepoFiles, reviewRepos, stageFiles, stagedDiff, unstageFiles, validateRepoRoot } from './git.js';
import { buildCheckGroups, parsePackage, workspaceDirs } from './checks.js';
import { compareProjectFilePaths, isToolPath } from './file-priority.js';
import { readGlobalUsage, summarizeGlobalUsage, summarizeSessionUsage } from './usage.js';
import { MemoryEmbeddingService } from './embedding/service.js';
import type { EmbeddingAction } from './embedding/models.js';
import { createScheduleStore, type DesktopSchedule } from './schedules.js';
import { cronMatches } from './schedules.js';
import { sendScheduleMail, testConfiguredMail } from './schedule-mail.js';
import { guessMailHosts, mailSettingsPatch, parseMailSettings, type MailSettingsView } from './mail-settings.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appIconPath = path.join(__dirname, 'assets', 'icon.png');
// 直接用 electron dist/main.js 启动时，Electron 不会从 package.json 读取产品名。
app.name = 'MoCode';
// 开发环境从 workspace/root node_modules 解析；安装版只读随包发布的独立资源目录。
if (app.isPackaged) configureAttachmentModulePath(path.join(process.resourcesPath, 'mocode-ai'));
/**
 * 不进文件树的目录：依赖、构建产物、缓存。
 * 名单本身在 git.ts 的 TREE_SKIP_DIRECTORIES —— git 清单与磁盘兜底遍历必须共用同一份，
 * 否则两边各自演化就会出现「磁盘那份漏了 .venv，整列表被它吃光」这类事故。
 * 背景：`target` 是 Cargo/Maven/Gradle 的产物目录（mocode 仓库里它一家就占 7200 个 .o/.rlib，
 * 不排除的话会把真实源码挤出列表——用户报「文件缺少」的真正大头）；`dist-tests` 同 `dist`，
 * 是 tsc 测试编译的输出。
 */
const IGNORED_DIRECTORIES = TREE_SKIP_DIRECTORIES;
/**
 * 定时任务统一存 userData/schedules。
 * 不按项目根目录分仓：任务可以「不绑定工作空间」，而往用户仓库里写 .mocode/schedules
 * 还会把仓库弄脏。绑定关系只是记录里的 projectId，不决定落盘位置。
 */
let desktopScheduleStore: ReturnType<typeof createScheduleStore> | null = null;
function scheduleStore(): ReturnType<typeof createScheduleStore> {
  desktopScheduleStore ??= createScheduleStore(app.getPath('userData'));
  return desktopScheduleStore;
}
let scheduleTimer: ReturnType<typeof setInterval> | null = null;
const scheduledTaskRuns = new Map<string, { store: ReturnType<typeof createScheduleStore>; runId: string; scheduleId: string }>();

/**
 * 复用 mocode 已配好的模型 / 沙箱 / 记忆 / 主题等配置。
 * 与 src/config/index.ts 的 loadEnvFiles() 行为一致:
 *   候选(后者覆盖前者,优先级升序):<projectRoot>/.env(兼容旧用法,最低)
 *     → ~/.mocode/config(全局,/model 与 mocode config 写此)
 *     → <projectRoot>/.mocode/config(项目级覆盖,最高)。
 * shell 里 export 的同名键不被回填(/model 写文件的优先级语义与 REPL 一致)。
 *
 * 过滤规则来自 @mocode/protocol 的 USER_CONFIG_ENV_KEYS —— 与 core 读取的 106 个键逐一对齐。
 * 此前这里是本文件内一份 30 键白名单,导致 MEMORY_ENABLED 之外的记忆子开关、
 * MOCODE_COMPUTER_USE_ENABLED / MOCODE_FRONTEND_TOOLS_ENABLED / MOCODE_REQUEST_MAX_KB /
 * MOCODE_ROUTER_* / HTTP(S)_PROXY 等写进配置文件后在 GUI 里完全不生效。
 * 白名单仍保留（不做「全部回填」）：一个 work-app 进程服务多个项目空间，
 * 不能把项目 A 的任意 .env 键漏给项目 B 的 host，也不能让它们被 run_command 子进程继承。
 */
function loadMocodeConfig(projectRoot?: string): { loaded: string[]; missing: string[] } {
  const candidates: string[] = [];
  if (projectRoot) candidates.push(path.join(projectRoot, '.env'));
  candidates.push(path.join(os.homedir(), '.mocode', 'config'));
  if (projectRoot) candidates.push(path.join(projectRoot, '.mocode', 'config'));
  const fromFiles: Record<string, string> = {};
  for (const p of candidates) {
    try { Object.assign(fromFiles, dotenv.parse(readFileSync(p, 'utf8'))); } catch { /* 文件不存在:跳过 */ }
  }
  const loaded: string[] = [];
  for (const [k, v] of Object.entries(fromFiles)) {
    if (!isUserConfigEnvKey(k)) continue;
    if (process.env[k] === undefined) { process.env[k] = v; loaded.push(k); }
  }
  const missing: string[] = [];
  if (!process.env.LLM_BASE_URL) missing.push('LLM_BASE_URL');
  if (!process.env.LLM_API_KEY) missing.push('LLM_API_KEY');
  return { loaded, missing };
}

type TaskStatus = 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
interface Project {
  id: string; name: string; root: string; branch: string;
  /**
   * true = 由全局工作空间注册表（~/.mocode/workspaces.jsonl）自动并入的空间，
   * 不是用户手动「添加项目」加进来的。手动加的空间为 undefined/false。
   */
  auto?: boolean;
  /** 该工作空间 `.mocode/sessions` 下的会话目录数（登记表统计口径，best-effort）。 */
  sessionCount?: number;
}
interface TaskRecord {
  // projectId 为空字符串 = 普通任务（不加入任何空间 / 项目文件夹），agent 在 scratch 目录运行
  id: string; projectId: string; title: string; status: TaskStatus; createdAt: string; updatedAt: string;
  sessionId?: string; changedFiles: string[]; lastError?: string;
  /**
   * 执行方式：`single`（默认）= 一个编码会话；`supervisor` = Super Agent 总控，派活给隔离 lane。
   * 首次发送后固定（见 work:agent-send）：两套 Host 不共享 history，交替续写会让会话错位。
   */
  executionMode?: 'single' | 'supervisor';
  /** Super Agent 绑定的 Run：首次派活由宿主回报，重开后用它 attach。 */
  runId?: string;
  /**
   * 最新一份执行计划的进度（由 plan_update 事件写入，见 updateTaskFromAgent）。
   * 只存侧栏一行需要的数字：完整步骤清单在会话区顶部的计划面板里，不进状态文件
   * （否则每步更新都要重写并广播整个 state）。
   */
  plan?: TaskPlanProgress;
}
/** 侧栏任务行显示的计划进度。 */
interface TaskPlanProgress {
  title: string;
  done: number;
  total: number;
  allDone: boolean;
}
interface StoredState {
  version: 1; projects: Project[]; selectedProjectId: string; tasks: TaskRecord[]; selectedTaskId?: string;
  /**
   * 用户显式移除过的「自动并入」空间（project id）。没有它的话，
   * `remove-project` 删掉的空间下次启动会被注册表同步又加回来。
   */
  hiddenProjects?: string[];
}
interface CommandResult { ok: boolean; stdout: string; stderr: string; }

/**
 * 应用内浏览器面板与 agent 共用同一个真浏览器：面板是主进程持有的 WebContentsView，
 * agent 通过 CDP（connectOverCDP）接管同一个视图（见 browser-host.ts 顶部说明）。
 * 端口交给 Chromium 自己挑（`--remote-debugging-port=0`），实际端口它写进 userData 下的
 * DevToolsActivePort —— 固定端口会和用户已有的 Chrome 调试实例/其它工具撞车。
 */
let browserCdpUrl: string | null = null;
// 必须在 app ready 之前追加：ready 后再设这个 switch 不生效。
app.commandLine.appendSwitch('remote-debugging-port', '0');

/** 等 Chromium 把真实调试端口写入 DevToolsActivePort（首行是端口，第二行是 ws 路径）。 */
async function resolveBrowserCdpUrl(timeoutMs = 5_000): Promise<string | null> {
  const file = path.join(app.getPath('userData'), 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  do {
    try {
      const port = Number(readFileSync(file, 'utf8').split(/\r?\n/)[0]);
      if (Number.isInteger(port) && port > 0) return `http://127.0.0.1:${port}`;
    } catch { /* 还没写出来：继续等 */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  return null;
}

/** 面板网页的权限一律拒绝：agent 可能打开任意站点，不能顺带拿到定位/通知/摄像头。 */
function denyPanelPermissions(projectId: string | undefined): void {
  denySessionPermissions(electronSession.fromPartition(panelPartitionFor(projectId)));
}

/**
 * 浏览器面板的原生视图宿主。窗口重建时随之重建（视图挂在 window.contentView 上），
 * 所以只保留一个引用 + 一个惰性 getter。
 */
let browserHost: BrowserHost | null = null;
function browserHostFor(): BrowserHost {
  if (browserHost) return browserHost;
  browserHost = new BrowserHost(
    () => windowRef,
    (viewState) => pushRenderer('work:browser-state', viewState),
  );
  return browserHost;
}

/**
 * 终端面板的 PTY 宿主。会话按空间缓存（同一空间来回切面板不重开 shell），
 * cwd 恒为该空间的根目录 —— 与 agent 的 run_command 起点一致。
 *
 * 只在主进程：node-pty 是原生模块，渲染进程开着 contextIsolation + sandbox，
 * 不该也不能 require 它。
 */
let terminalHost: TerminalHost | null = null;
function terminalHostFor(): TerminalHost {
  if (terminalHost) return terminalHost;
  terminalHost = new TerminalHost((projectId) => {
    // 空 projectId = 纯任务，落到 scratch（与 agent 的独立任务同一处）。
    if (!projectId) return scratchProject().root;
    return state.projects.find((item) => item.id === projectId)?.root ?? null;
  });
  terminalHost.on('data', (payload: { projectId: string; chunk: string }) => pushRenderer('work:terminal-data', payload));
  terminalHost.on('exit', (payload: { projectId: string; exitCode: number }) => pushRenderer('work:terminal-exit', payload));
  return terminalHost;
}

/**
 * 落盘用的「语言无关」错误标记。state 会写进 work-projects.json，
 * 一旦把本地化文案写进去，用户切语言后旧语言的错误就会永久留在文件里 ——
 * 所以这里只存稳定标识符，渲染层再按当前语言翻译（见 renderer 的 taskErrorText）。
 */
const STALE_RUN_MARKER = '__stale_run__';
const RUN_FAILED_MARKER = '__run_failed__';

let windowRef: BrowserWindow | null = null;
let appMenu: Menu | null = null;
let state: StoredState;
/**
 * 多任务并行：每个任务一个独立的 agent host 子进程（各自 cwd / 各自会话），
 * 互不干扰。renderer 随时切换查看的任务，后台任务的事件照常流入对应实例。
 */
const agents = new Map<string, LocalAgent>();
/**
 * Super Agent 实例：与 `agents` 并列而不是塞进去。
 *
 * 两边的 `send` 语义不同（一个收 HostCommand，一个收编排/控制命令），
 * 强行合成一个联合类型会让每个调用点都要窄化。任务用 `executionMode` 选边，互不混用。
 */
const superAgents = new Map<string, SupervisorAgent>();
/** 每个 Super Agent 任务最新的面板快照：打开任务时直接回放，不必等宿主再推一次。 */
const supervisorPanels = new Map<string, SupervisorPanelState>();
/**
 * 每个 host 的最后使用时刻 + 空闲回收参数。
 *
 * 为什么必须有回收：`agents` 只增不减 —— 只有删任务 / 回滚 / 切空间才会 stop（见各处
 * `agents.delete`）。一个跑完 96 条任务、每条都点开过的会话就是 96 个常驻 node + MCP 子进程，
 * 每个 host 还各自握着一份会话历史与工具栈；内存被它们吃掉之后，渲染进程就会先变得
 * 越来越卡、最后被 OOM 杀掉 —— 用户看到的就是「自己掉线、应用关掉了」。
 *
 * 取舍：只回收「终态 + 非当前选中 + 空闲超时」的实例。回收是安全的 —— 下一次 ensureAgent()
 * 会按会话懒启动，恢复成本就是一次 ~8s 的冷启动，用户点开时会看到状态行。
 */
const agentLastUsed = new Map<string, number>();
const AGENT_IDLE_TIMEOUT_MS = 10 * 60_000;
const AGENT_MAX_LIVE = 6;
const AGENT_REAP_INTERVAL_MS = 60_000;

/** 停掉一个任务实例并清掉所有跟踪表。当前选中的任务绝不回收（否则用户眼前的会话被重启）。 */
function reapAgent(taskId: string): void {
  const agent = agents.get(taskId);
  const supervisor = superAgents.get(taskId);
  if (!agent && !supervisor) return;
  agents.delete(taskId);
  superAgents.delete(taskId);
  agentLastUsed.delete(taskId);
  pendingPlanArgs.delete(taskId);
  void agent?.stop();
  void supervisor?.stop();
}

function reapIdleAgents(): void {
  const selected = state?.selectedTaskId;
  const now = Date.now();
  // 后台进程不属于前台轮次，但两种自动回收都不能切断其宿主。
  const reclaimable = (id: string) => id !== selected && !agents.get(id)?.isBusy
    && !agents.get(id)?.hasBackgroundWork && !superAgents.get(id)?.isBusy;
  const idle = [...new Set([...agents.keys(), ...superAgents.keys()])].filter(reclaimable);
  // 先按空闲超时收，再按常驻上限从最久未用开始收。
  for (const id of idle) {
    const used = agentLastUsed.get(id) ?? 0;
    if (now - used >= AGENT_IDLE_TIMEOUT_MS) reapAgent(id);
  }
  const live = [...new Set([...agents.keys(), ...superAgents.keys()])].filter(reclaimable);
  if (live.length <= AGENT_MAX_LIVE) return;
  live.sort((a, b) => (agentLastUsed.get(a) ?? 0) - (agentLastUsed.get(b) ?? 0));
  for (const id of live.slice(0, live.length - AGENT_MAX_LIVE)) reapAgent(id);
}

/** 面板取消与空间移除共用这张路由表；请求结束后由 host 回执清除。 */
interface PendingCommitMessage {
  projectId: string;
  agent: LocalAgent | null;
  sent?: Promise<boolean>;
}
const pendingCommitMessages = new Map<string, PendingCommitMessage>();

interface PendingReview extends PendingCommitMessage {
  key: string;
  resolve: (result: Record<string, unknown>) => void;
  timer: ReturnType<typeof setTimeout>;
}
const pendingReviews = new Map<string, PendingReview>();
function finishReview(id: string, result: Record<string, unknown>, cancel = false): void {
  const pending = pendingReviews.get(id);
  if (!pending) return;
  pendingReviews.delete(id);
  clearTimeout(pending.timer);
  pending.resolve(result);
  const agent = pending.agent;
  if (cancel && agent && pending.sent) {
    void pending.sent.then(sent => sent && agent.isRunning && !agent.isStopped
      ? agent.send({ type: 'cancel_review', id: `${id}-cancel`, targetId: id }) : false).catch(() => false);
  }
}
function failReviews(agent: LocalAgent): void {
  for (const [id, pending] of pendingReviews) {
    if (pending.agent === agent) finishReview(id, { ok: false, message: tMain('main.host.commFailed') });
  }
}
/**
 * 正在等待 host 回执的「复制会话」请求（work:fork-task）。
 *
 * 与面板请求的区别：面板把回执一路推给渲染层由它自己配对，这里**必须就地拦下** ——
 * fork 只是分叉流程的中间步，不是用户可见的事件，推到渲染层会冒出一句「会话已分叉」的
 * 无关事件，而且渲染层也没有对应的 pending 表。
 */
interface PendingFork {
  agent: LocalAgent | null;
  resolve: (result: ForkResult) => void;
  timer: ReturnType<typeof setTimeout>;
}
type ForkResult = { ok: boolean; sessionId?: string; message?: string };
const pendingForks = new Map<string, PendingFork>();
const FORK_TIMEOUT_MS = 30_000;

/** host 退出 / 被 stop 时，在等它回执的 fork 永远不会来 —— 就地失败，别让调用方等到超时。 */
function failPendingForks(agent: LocalAgent, message: string): void {
  for (const [id, pending] of pendingForks) {
    if (pending.agent !== agent) continue;
    pendingForks.delete(id);
    clearTimeout(pending.timer);
    pending.resolve({ ok: false, message });
  }
}
const recoveryLogs = new Map<string, RecoveryLog>();
const recoveryRoot = (): string => app.getPath('userData');
// 每个流式 token 都可能写日志；复用对象，避免每次都重读整份 JSONL 来恢复 seq。
const taskRecovery = (taskId: string): RecoveryLog => {
  let log = recoveryLogs.get(taskId);
  if (!log) { log = recoveryLog(recoveryRoot(), taskId); recoveryLogs.set(taskId, log); }
  return log;
};
const removeRecovery = (taskId: string): void => {
  // 保留墓碑：已停止 host 的迟到事件不能重新建出刚删除的任务日志。
  const discard = (): void => {};
  // 先收口旧句柄（flush 攒下的 text_delta），再换墓碑，否则删除前那 200ms 的文字会丢。
  recoveryLogs.get(taskId)?.close();
  recoveryLogs.set(taskId, { user: discard, event: discard, truncate: discard, regenerate: discard, dropUser: discard, close: discard });
  deleteRecoveryLog(recoveryRoot(), taskId);
};
const RECOVERED_EVENTS = new Set([
  'run_started', 'text_delta', 'tool_started', 'tool_output', 'tool_completed',
  'live_usage', 'no_reply', 'max_steps', 'stalled', 'approval_requested', 'run_aborted',
  'run_completed', 'run_failed', 'host_exit',
  // Super Agent 的编排事件：总控这一轮的正文与工具已经在通用事件里，
  // 这里只补「派了哪些活、谁在等人、什么时候可以验收」这类投影信息，
  // 不落盘就等于切走再回来面板变空白。
  'orchestration_snapshot', 'orchestration_activity', 'supervisor_notice', 'integration_report',
  // 本轮改动快照（run_completed 之后由主进程算好追加）：是对话内容的一部分，
  // 每条助手消息尾部的清单都靠它重放。
  'run_changed_files',
  // 压缩留下的系统行是**对话内容**：切走再回来、重启后打开会话都必须还在。
  // 只持久化完成事件；context_compacting 是纯瞬时状态，恢复时没有意义。
  'context_compacted',
  // 「下一步」候选：只留本会话最后一份（恢复日志侧按「后写的覆盖先写的」合并），
  // 关掉应用再打开，最后一个会话的推荐仍在。
  'suggestions',
]);

/** 持久化与 renderer 相同的事件语义；面板回执不属于任务对话，绝不混进恢复日志。 */
function recordRecoveryEvent(taskId: string, envelope: RecoveryEnvelope): void {
  if (envelope.type === 'error' || (envelope.type === 'event' && RECOVERED_EVENTS.has(envelope.event ?? ''))) {
    taskRecovery(taskId).event({ ...envelope, requestId: taskId });
  }
}

/** 每个任务「改动快照」的代号：只有最新一轮的那次 git 统计允许落盘与下发。 */
const changedFilesSeq = new Map<string, number>();

/**
 * 本轮改动清单：run_completed 之后立刻取一次快照，作为独立的 run_changed_files 事件下发 + 落盘。
 *
 * 为什么必须**现在**取，不能等渲染层需要时再算：清单要挂在**这一条**助手消息尾部，
 * 切走再回来看、重启后打开会话都得复现。而 gitFileStats 的基准是 HEAD —— 事后算出来的是
 * 「此刻 vs HEAD」的累计差异，历史轮次甚至可能因后续提交归零。所以这里抓住那一轮的瞬间值。
 *
 * 取不到统计（不是 git 仓库 / git 失败）时仍然发清单，只是不带 +N/-N：
 * 「这一轮动了哪些文件」本身仍然成立，行数缺失不该让整块消失。
 */
async function announceChangedFiles(taskId: string, payload: Record<string, unknown>, changeSnapshotId: string): Promise<void> {
  const listed = Array.isArray(payload.editedFiles)
    ? payload.editedFiles.filter((item): item is string => typeof item === 'string' && item !== '')
    : [];
  if (!listed.length) return;
  const task = taskById(taskId);
  const project = task ? workspaceForTask(task) : undefined;
  if (!project) return;
  const seq = (changedFilesSeq.get(taskId) ?? 0) + 1;
  changedFilesSeq.set(taskId, seq);
  // 兜底过滤：显式编辑也可能落在被忽略目录里（模型把临时文件写进 dist/），
  // 那种文件点开永远是一份空白 diff，列出来只会误导。
  const files = await filterIgnoredPaths(project.root, listed);
  if (!files.length) return;
  // 本轮行数由快照内的 diff 决定；这里只传过滤后路径，避免混入 HEAD 累计值。
  const result = Array.isArray(payload.editedFileDiffs) ? null : await gitFileStats(project.root, files);
  // 期间又开了新一轮（或任务被删）：这份快照已经不属于屏上那条消息了。
  if (changedFilesSeq.get(taskId) !== seq || !taskById(taskId)) return;
  const stats = result?.ok && result.stats.length
    ? result.stats
    : files.map((file) => ({ path: file, added: 0, removed: 0, untracked: false }));
  const envelope: RecoveryEnvelope = { type: 'event', event: 'run_changed_files', requestId: taskId, payload: { changeSnapshotId, files: stats } };
  recordRecoveryEvent(taskId, envelope);
  pushRenderer('work:agent-event', envelope);
}

function statePath(): string { return path.join(app.getPath('userData'), 'work-projects.json'); }
function modelsDir(): string { return path.join(os.homedir(), '.mocode', 'models'); }
function userConfigPath(): string { return path.join(os.homedir(), '.mocode', 'config'); }
function pushRenderer(channel: string, payload: unknown): void {
  // 退出竞态:window-all-closed 之后 agent 子进程还可能 flush 最后一段 stdout,
  // 此时 webContents 已 destroyed。`?.` 挡不住,必须显式判 isDestroyed。
  const w = windowRef;
  if (w && !w.isDestroyed() && !w.webContents.isDestroyed()) {
    w.webContents.send(channel, payload);
  }
  // 手机网页端与桌面吃同一份事件流：这里就是双向同步的「桌面→手机」半边。
  if (mobileServer) {
    if (channel === 'work:agent-event') mobileServer.broadcast('agent-event', payload);
    else if (channel === 'work:state') mobileServer.broadcast('state', payload);
    else if (channel === 'work:supervisor-state') mobileServer.broadcast('supervisor', payload);
  }
}
function broadcastState(): void { pushRenderer('work:state', state); desktopPet.update(state.tasks); capsule?.refresh(); }

/** 读取 ~/.mocode/config 的所有键(不写 process.env,仅作查询)。 */
function readUserConfig(): Record<string, string> {
  try { return dotenv.parse(readFileSync(userConfigPath(), 'utf8')); } catch { return {}; }
}

/** 写入 ~/.mocode/config —— 保留文件中其它键,只覆盖传入的。 */
function writeUserConfig(patch: Record<string, string | null>): void {
  const existing = readUserConfig();
  const merged: Record<string, string> = { ...existing };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  mkdirSync(path.dirname(userConfigPath()), { recursive: true });
  // 保持稳定顺序:patch 中声明的键排在最前
  const ordered: string[] = [];
  for (const k of Object.keys(patch)) if (merged[k] !== undefined) ordered.push(k);
  for (const k of Object.keys(existing)) if (!ordered.includes(k) && merged[k] !== undefined) ordered.push(k);
  const text = `${ordered.map((k) => `${k}=${merged[k] ?? ''}`).join('\n')}\n`;
  writeFileSync(userConfigPath(), text, 'utf8');
}

interface ModelDescriptor {
  name: string;          // 文件名(去掉 .json),用户标识 / 写入 config 的 LLM_MODEL
  label: string;         // 实际 API 的 model 名
  provider: 'openai' | 'anthropic' | 'google';
  promptCache: boolean;
  baseURL: string;       // 仅显示用(只返回 host,不泄漏完整 endpoint)
  providerHost: string;  // 归一化后的提供商标识(剥掉 api./www. 等前缀),renderer 按它分组
  contextWindow: number; // tokens
  maxTokens?: number;
  reasoningEffort: EffortValue;
  reasoning: ReasoningCapability;
  isActive: boolean;
  /** 归属的提供商 id；缺省 = 未归档（老预设）。renderer 按它归组。 */
  providerId?: string;
}

/**
 * 读 ~/.mocode/models/.active —— mocode 用来记录"当前激活预设"的指针文件。
 * 注意它存的是**预设文件名**，与 config 里的 LLM_MODEL（真实 API model 名）不是一回事：
 * 预设 deepseek-v4-1-flash 的 model 字段是 deepseek-v4.1-flash，两者拼写不同。
 * 判定"哪个预设是激活项"必须看这个指针，不能拿 LLM_MODEL 去比文件名。
 */
function readActivePreset(): string {
  try { return readFileSync(path.join(modelsDir(), '.active'), 'utf8').trim(); } catch { return ''; }
}

/**
 * 读取 .active 预设的 baseURL（masked）。唯一用途：给「当前配置」摘要兜底 ——
 * 老配置里 ~/.mocode/config 的 LLM_BASE_URL 可能为空，此时只能靠激活预设自己的 baseURL 填这一行。
 */
function activePresetBaseURL(): string {
  const name = readActivePreset();
  if (!name) return '';
  try {
    const raw = JSON.parse(readFileSync(path.join(modelsDir(), `${name}.json`), 'utf8')) as Record<string, unknown>;
    return typeof raw.baseURL === 'string' ? maskUrl(raw.baseURL) : '';
  } catch { return ''; }
}

/** 扫描 ~/.mocode/models/*.json,返回所有模型描述 + 当前激活标记。 */
function listModels(): ModelDescriptor[] {
  const activeName = readActivePreset();
  const activeModel = process.env.LLM_MODEL || readUserConfig().LLM_MODEL || '';
  const dir = modelsDir();
  let entries: string[] = [];
  try { entries = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
  const out: ModelDescriptor[] = [];
  for (const file of entries) {
    const preset = readWorkPreset(path.join(dir, file));
    if (!preset) continue;
    // 激活身份只看 .active 指针(它是 mocode 唯一的真相源);指针缺失时才退回比对真实 model 名。
    // 绝不能拿 baseURL 反推激活项 —— 同一家提供商的多个预设主机名相同,会把整组都标成"当前"。
    out.push(describePreset(preset, activeName ? preset.name === activeName : preset.model === activeModel));
  }
  // 激活项置顶,其余按名称字典序
  out.sort((a, b) => (a.isActive === b.isActive ? a.name.localeCompare(b.name) : a.isActive ? -1 : 1));
  return out;
}

/**
 * 让运行环境遵循 mocode 的「激活预设」语义:`.active` 指针指向哪个预设,就用哪个预设的
 * LLM 四键(config 里的裸键只在没有激活预设时才作数)。
 *
 * 为什么必须做:loadMocodeConfig 会把 ~/.mocode/config 的裸 LLM 键灌进 process.env,
 * 而 mocode core 的优先级规则是「shell 显式设的 env > .active 预设 > config 裸键」——
 * 一旦我们把 config 裸键提前塞进 process.env,host 进程就会把它当成"shell 设的"，
 * 从而**跳过 .active 预设覆盖**。此时若 config 里的 LLM_MODEL 是个过时/写错的值
 * (例如历史版本误写成预设文件名 deepseek-v4-1-flash,而非真实 model deepseek-v4.1-flash),
 * host 就会拿这个错值去请求,得到 `404 The model ... does not exist`。
 */
function applyActivePreset(): void {
  const name = readActivePreset();
  if (!name) return;
  const preset = readWorkPreset(path.join(modelsDir(), `${name}.json`));
  if (preset) applyPresetEnv(preset);
}

/**
 * 把指定模型切为当前激活:读目标 .json,把所有相关键写入 ~/.mocode/config 与 process.env。
 * host 子进程持有自己的一份 config 快照,所以要换代;但**正在跑的任务绝不能被打断**:
 * 那一轮继续用旧模型跑完,新模型只在它下一次 run 发出前重启 host 时才生效
 * (见 restartAllAgents / LocalAgent.deferRestart)。
 *
 * **关键**:LLM_MODEL 必须写预设里的真实 API model 名(如 deepseek-v4.1-flash),
 * 绝不能写预设文件名(deepseek-v4-1-flash)。两者拼写常常不同(点号 vs 连字符),
 * 写错会让 host 拿一个后端不存在的模型名去请求,得到
 * `404 The model ... does not exist`。真正"当前激活预设"的身份由 .active 指针文件承载。
 */
function switchModel(name: string): { ok: boolean; message: string; model?: ModelDescriptor } {
  if (!PRESET_NAME_RE.test(name)) return { ok: false, message: tMain('main.preset.nameInvalid') };
  const preset = readWorkPreset(path.join(modelsDir(), `${name}.json`));
  if (!preset) return { ok: false, message: tMain('main.switchModel.cannotRead', { name }) };
  const patch = presetConfigPatch(preset);
  try { writeUserConfig(patch); }
  catch (error) { return { ok: false, message: tMain('main.switchModel.writeFail', { msg: (error as Error).message }) }; }
  // 同步 .active 指针,否则下次启动 config/index.ts 会用指针指向的旧预设覆盖刚写的键。
  try { writeFileSync(path.join(modelsDir(), '.active'), `${name}\n`, 'utf8'); }
  catch { /* 指针写失败不阻断切换 */ }
  applyPresetEnv(preset);
  // 切模型 = 换 host 的 config 快照。在跑的任务原地继续用旧模型跑完（不能被取消/重启打断），
  // 新模型推迟到它下一次 run 前才换代生效。
  const deferred = anyTaskBusy();
  restartAllAgents();
  return {
    ok: true,
    message: tMain('main.switchModel.saved', { name, provider: preset.provider, cache: preset.anthropicPromptCache ? ' · cache on' : '' })
      + (deferred ? tMain('main.switchModel.deferred') : ''),
    model: describePreset(preset, true),
  };
}

/* ── 预设文件读写（新增 / 编辑 / 重命名 / 删除） ──────────────────────
 * 与 src/config/presets.ts 保持同语义：per-file JSON、name 只允许 [a-zA-Z0-9_-]{1,32}、
 * `.active` 指针指向的预设若被改名/删除要同步跟随，否则下次启动回退 config 裸键丢窗口。 */

/** 预设名规则与 core 的 config/presets.ts 一致（路径穿越防护的第一道）。 */
const PRESET_NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;

/** 磁盘上的完整预设（含 apiKey 明文）。只允许在主进程内流转，绝不整条发往 renderer。 */
type PresetFile = WorkPresetFile;

/** 用户可编辑的字段。name 单独处理（改名走 savePresetFromRenderer）。 */
type PresetDraft = WorkPresetDraft;

function presetPathFor(name: string): string {
  return path.join(modelsDir(), `${name}.json`);
}

function describePreset(preset: WorkPresetFile, isActive: boolean): ModelDescriptor {
  return {
    name: preset.name,
    label: preset.model,
    provider: preset.provider,
    promptCache: preset.anthropicPromptCache,
    baseURL: maskUrl(preset.baseURL),
    providerHost: providerHostOf(preset.baseURL),
    contextWindow: preset.contextWindow,
    ...(preset.maxTokens ? { maxTokens: preset.maxTokens } : {}),
    reasoningEffort: preset.reasoningEffort ?? 'auto',
    reasoning: reasoningCapabilityForPreset(preset),
    isActive,
    ...(preset.providerId ? { providerId: preset.providerId } : {}),
  };
}

function presetConfigPatch(draft: PresetDraft): Record<string, string | null> {
  return {
    LLM_PROVIDER: draft.provider ?? 'openai',
    LLM_BASE_URL: draft.baseURL,
    LLM_API_KEY: draft.apiKey,
    LLM_MODEL: draft.model,
    ANTHROPIC_PROMPT_CACHE: draft.anthropicPromptCache ? 'true' : 'false',
    CONTEXT_WINDOW_TOKENS: String(draft.contextWindow),
    REASONING_EFFORT: draft.reasoningEffort ?? 'auto',
    MAX_TOKENS: draft.maxTokens ? String(draft.maxTokens) : null,
  };
}

function applyPresetEnv(draft: PresetDraft): void {
  const patch = presetConfigPatch(draft);
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
}

/** 原子写预设（写 tmp 再 rename），与 core 的 savePreset 同策略。 */
function writePresetFile(name: string, draft: PresetDraft): void {
  writeWorkPreset(presetPathFor(name), { name, ...draft, provider: draft.provider ?? 'openai', anthropicPromptCache: draft.anthropicPromptCache ?? false });
}

/** 读一个预设文件为草稿；文件缺失/损坏返回 null。 */
function readPresetFile(name: string): PresetFile | null {
  return readWorkPreset(presetPathFor(name));
}

/** 预设名上限 32（与 core 的 NAME_RE 一致）。 */
const PRESET_NAME_MAX = 32;

/**
 * `<providerId>-<modelId>` → 不冲突的合法预设名。
 *
 * 必须先截断再查重：长模型名（gemini-3.1-pro-preview-11-2026）截到 32 字符后，
 * 同一家厂商的多个版本会撞成同一个名字，后写的静默覆盖先写的。
 */
function uniquePresetNameFor(providerId: string, modelId: string, taken: Set<string>): string {
  const base =
    `${providerId}-${modelId}`
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, PRESET_NAME_MAX)
      .replace(/-+$/, '') || 'preset';
  const safe = PRESET_NAME_RE.test(base) ? base : 'preset';
  if (!taken.has(safe)) return safe;
  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${safe.slice(0, PRESET_NAME_MAX - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${safe.slice(0, 20)}-${Date.now() % 100000}`;
}

/** 从端点返回的模型信息里挑出预设要保存的能力标记（与 core 的 addCatalogModel 同字段）。 */
function collectCapabilities(model: Record<string, unknown>): NonNullable<WorkPresetFile['capabilities']> {
  const caps: NonNullable<WorkPresetFile['capabilities']> = {};
  if (typeof model.reasoning === 'boolean') caps.reasoning = model.reasoning;
  if (Array.isArray(model.reasoningOptions)) {
    caps.reasoningOptions = model.reasoningOptions as NonNullable<WorkPresetFile['capabilities']>['reasoningOptions'];
  }
  if (typeof model.toolCall === 'boolean') caps.toolCall = model.toolCall;
  if (typeof model.attachment === 'boolean') caps.attachment = model.attachment;
  return caps;
}

/** 把一个预设激活（写 config + .active + process.env），供新建/编辑后自动生效使用。 */
function activatePreset(name: string, draft: PresetDraft): void {
  try { writeUserConfig(presetConfigPatch(draft)); } catch { /* 写 config 失败不阻断 .active */ }
  try { writeFileSync(path.join(modelsDir(), '.active'), `${name}\n`, 'utf8'); } catch { /* 指针写失败不阻断 */ }
  applyPresetEnv(draft);
}

/**
 * 保存（新建或覆盖）一个预设。
 * activate=true 时顺带切为当前 —— 新建模型后用户期待的下一步就是用它，
 * 否则还要再点一次「切换」。编辑非激活预设时不打扰当前运行环境。
 */
function savePresetFromRenderer(input: {
  name?: unknown;
  originalName?: unknown;
  draft?: unknown;
  activate?: unknown;
}): { ok: boolean; message: string; name?: string } {
  const name = String(input.name ?? '').trim();
  if (!PRESET_NAME_RE.test(name)) return { ok: false, message: tMain('main.preset.nameInvalid') };
  // 归属提供商时用 provider 的端点/协议/key 覆盖表单值：预设是冗余存储，但用户编辑的是
  // 「模型」而不是「端点」——表单在归属态下会把 URL/key 藏起来，这里必须从 provider 补齐，
  // 否则空字段会让 normalize 报错（或被旧值静默填回去）。
  const rawDraft = { ...(input.draft as Partial<PresetDraft> | undefined) };
  const providerId = typeof rawDraft?.providerId === 'string' && rawDraft.providerId ? rawDraft.providerId : '';
  if (providerId) {
    const owner = readProvider(providerId);
    if (!owner) return { ok: false, message: tMain('main.provider.missing', { id: providerId }) };
    rawDraft.provider = owner.protocol;
    rawDraft.baseURL = owner.baseURL;
    rawDraft.apiKey = owner.apiKey;
    rawDraft.anthropicPromptCache = owner.anthropicPromptCache;
  }
  const normalized = normalizeWorkPresetDraft(rawDraft as Partial<PresetDraft>);
  if (!normalized.ok) return { ok: false, message: tMain(normalized.message as Parameters<typeof tMain>[0]) };
  const draft = normalized.value;

  const originalName = String(input.originalName ?? '').trim();
  const renaming = !!originalName && originalName !== name;
  if (renaming) {
    if (!PRESET_NAME_RE.test(originalName)) return { ok: false, message: tMain('main.preset.nameInvalid') };
    if (existsSync(presetPathFor(name))) return { ok: false, message: tMain('main.preset.alreadyExists', { name }) };
    if (!existsSync(presetPathFor(originalName))) return { ok: false, message: tMain('main.preset.notExist', { name: originalName }) };
  }
  try {
    writePresetFile(name, draft);
    if (renaming) {
      // 先写新文件再删旧文件：中途失败也不会丢配置。
      try { unlinkSync(presetPathFor(originalName)); } catch { /* 旧文件已被手动删掉 */ }
      if (readActivePreset() === originalName) {
        try { writeFileSync(path.join(modelsDir(), '.active'), `${name}\n`, 'utf8'); } catch { /* 忽略 */ }
      }
    }
  } catch (error) {
    return { ok: false, message: tMain('main.preset.writeFail', { msg: (error as Error).message }) };
  }

  const wasActive = readActivePreset() === name || readActivePreset() === originalName;
  if (input.activate === true || wasActive) {
    activatePreset(name, draft);
    restartAllAgents();
  }
  return { ok: true, message: renaming ? tMain('main.preset.renamed', { name }) : tMain('main.preset.saved', { name }), name };
}

/** 删除一个预设；删的若是激活预设，顺带清掉指针（否则下次启动指向空文件）。 */
function removePreset(name: string): { ok: boolean; message: string } {
  if (!PRESET_NAME_RE.test(name)) return { ok: false, message: tMain('main.preset.nameInvalid') };
  if (!existsSync(presetPathFor(name))) return { ok: false, message: tMain('main.preset.notExist', { name }) };
  const wasActive = readActivePreset() === name;
  try { unlinkSync(presetPathFor(name)); }
  catch (error) { return { ok: false, message: tMain('main.preset.deleteFail', { msg: (error as Error).message }) }; }
  if (wasActive) {
    try { unlinkSync(path.join(modelsDir(), '.active')); } catch { /* 指针已不在 */ }
  }
  return { ok: true, message: tMain('main.preset.deleted', { name, active: wasActive ? tMain('main.preset.deletedActive') : '' }) };
}

/**
 * 配置类变更（模型 / 行为开关 / MCP）后统一走这里。
 *
 * 关键：**正在跑的任务（含等审批）不能被打断**。以前这里一律 cancel + 杀 host，
 * 于是「agent 跑着的时候切模型」会当场把这一轮打断（用户看到的就是报错）。
 * 现在只给这类实例记一个「下一轮生效」标记：这一轮用旧配置跑完，
 * 等下一次 run/compact 发出前才换代 host（LocalAgent.applyPendingRestart）。
 * 空闲实例照旧立刻重启，下次 send 按新配置冷启动。
 */
function restartAllAgents(): void {
  for (const [id, agent] of agents) {
    const task = taskById(id);
    // runActive 是 host 那一侧的真实忙碌态；task.status 另有涵义（等审批时是 waiting，
    // 而 run 刚发出时主进程已先把状态置成 running，所以两者取或才不漏。
    const busy = agent.isBusy || agent.hasBackgroundWork || (!!task && (task.status === 'running' || task.status === 'waiting'));
    if (busy) {
      agent.deferRestart();
      continue;
    }
    agent.restart();
  }
  // Super Agent 实例不参与配置换代：它的宿主握着一个或多个隔离工作树里的 Run，
  // 重启就切断控制通道（Run 还在跑，但 App 再也管不着）。下次冷启动自然读到新配置。
}

/**
 * 是否有任务正在跑或等审批 —— 切模型时据此决定要不要提示「下一轮生效」。
 * 与 restartAllAgents 同口径：agent 自己的 runActive 也算（host 那边真的有一轮在跑）。
 */
function anyTaskBusy(): boolean {
  if (state.tasks.some((task) => task.status === 'running' || task.status === 'waiting')) return true;
  for (const agent of agents.values()) if (agent.isBusy) return true;
  for (const agent of superAgents.values()) if (agent.isBusy) return true;
  return false;
}

/* ── 行为开关（设置浮层用，语义对齐 mocode 终端的斜杠命令） ──
 * 读取顺序：process.env（host 启动时的快照来源）→ ~/.mocode/config → mocode 默认值。
 *
 * 为什么开关写在主进程而不是走 host 的 `settings` 命令：主进程拥有 host 生命周期，
 * 改完必须 restartAllAgents() 才对新起的 host 生效（host 启动期就把 env 固化进 config 快照）。
 * host 侧那份 settings 命令是给无主进程的客户端（headless/CLI）用的，判定函数同源，
 * 但**只影响自己那个进程**，不适合 GUI。
 *
 * 默认值口径与 core 一一对齐：
 *   - AUTO_COMPACT / AUTO_REFLECT / MOCODE_ROUTER_ENABLED / MOCODE_MCP_ENABLED /
 *     MOCODE_MEMORY_* 子通道：默认开，只有 0/false/off/no 才关（!== 'false' 不够，
 *     因为 '0' 也是关，这里用 notOff 统一）。
 *   - MEMORY_ENABLED / MOCODE_SUBAGENT_ENABLED / MOCODE_FRONTEND_TOOLS_ENABLED /
 *     MOCODE_COMPUTER_USE_ENABLED：显式 'true' 才开（core 在 env 缺省时按 profile 决定，
 *     主进程看不到 profile，所以在未配置时显示"关"——写 'true' 即可打开，不会误关已开的项）。
 */
const notOff = (value: string | undefined): boolean =>
  value === undefined || !['0', 'false', 'off', 'no'].includes(value.trim().toLowerCase());
const exactlyTrue = (value: string | undefined): boolean => (value ?? '').trim().toLowerCase() === 'true';

const SETTING_TOGGLES = {
  autoCompact: { env: 'AUTO_COMPACT', on: notOff },
  memory: { env: 'MEMORY_ENABLED', on: exactlyTrue },
  autoReflect: { env: 'AUTO_REFLECT', on: notOff },
  // MCP 总开关（core 的 readMcpServers 认 MOCODE_MCP_ENABLED=false）。
  mcp: { env: 'MOCODE_MCP_ENABLED', on: notOff },
  // 记忆四条 push/后台通道（R3/R6/R11/R17）：默认开，各自可单独关。
  turnRecall: { env: 'MOCODE_MEMORY_TURN_RECALL', on: notOff },
  proactive: { env: 'MOCODE_MEMORY_PROACTIVE', on: notOff },
  episodic: { env: 'MOCODE_MEMORY_EPISODIC', on: notOff },
  consolidate: { env: 'MOCODE_MEMORY_CONSOLIDATE', on: notOff },
} as const;
type SettingKey = keyof typeof SETTING_TOGGLES;

/** 来回读一份配置（env 优先，其次 ~/.mocode/config）。 */
const desktopPet = new DesktopPet();

function settingsValue(env: string): string | undefined {
  return process.env[env] ?? readUserConfig()[env];
}

function readSettings(): Record<SettingKey, boolean> & { desktopPet: boolean; petCharacter: PetCharacterId } {
  const out = {} as Record<SettingKey, boolean>;
  for (const [key, def] of Object.entries(SETTING_TOGGLES)) {
    out[key as SettingKey] = def.on(settingsValue(def.env));
  }
  return Object.assign(out, { desktopPet: settingsValue('MOCODE_DESKTOP_PET') === 'true', petCharacter: normalizePetCharacter(settingsValue('MOCODE_PET_CHARACTER')) });
}


function runCommand(root: string, executable: string, args: string[]): Promise<CommandResult> {
  return new Promise((resolve) => execFile(executable, args, { cwd: root, windowsHide: true, maxBuffer: 1_024 * 1_024 }, (error, stdout, stderr) => {
    resolve({ ok: !error, stdout: String(stdout).trim(), stderr: String(stderr).trim() });
  }));
}

async function branchAt(root: string): Promise<string> {
  const result = await runCommand(root, 'git', ['branch', '--show-current']);
  // 空串 = 非 git 仓库 / 无分支，渲染层再按当前语言显示「本地」。
  // 这里绝不能存本地化文案 —— state 会落盘，切语言后旧文案会永久留在侧栏。
  return result.ok ? (result.stdout || 'detached') : '';
}

async function projectFor(root: string): Promise<Project> {
  const normalized = path.resolve(root);
  return { id: normalized.toLowerCase(), name: path.basename(normalized) || normalized, root: normalized, branch: await branchAt(normalized) };
}

/**
 * 把全局注册表里的工作空间并入侧栏「空间」。
 *
 * 只并入**还存在于磁盘且确实有历史会话**的目录：注册表里 49 条里大半是临时目录
 * （Electron/scratch、wt-xxxx 这类），全塞进侧栏只会把真正的项目挤下去。
 * 用户手动「移除」过的空间记在 `hiddenProjects` 里，不会被同步加回来。
 */
const REGISTRY_SYNC_DEBOUNCE_MS = 15_000;
let lastRegistrySyncAt = 0;

async function syncWorkspaceRegistry(force = false): Promise<boolean> {
  if (!force && Date.now() - lastRegistrySyncAt < REGISTRY_SYNC_DEBOUNCE_MS) return false;
  lastRegistrySyncAt = Date.now();
  const hidden = new Set((state.hiddenProjects ?? []).map((id) => id.toLowerCase()));
  let changed = false;
  for (const entry of readWorkspaceRegistry()) {
    const id = path.resolve(entry.root).toLowerCase();
    if (id === liveRoot().toLowerCase() || hidden.has(id) || !existsSync(entry.root)) continue;
    // 临时工作区（%TEMP%\mocode-ws-*、.mocode/worktrees/wt-*、lanes/*/copy）不占侧栏，
    // 否则十来个叫 copy / wt-xxxx 的空间会把真正的项目挤下去。
    if (isNoiseWorkspace(entry.root)) continue;
    const count = countProjectSessions(entry.root);
    const existing = state.projects.find((item) => item.id === id);
    if (existing) {
      if (existing.sessionCount !== count) { existing.sessionCount = count; changed = true; }
      continue;
    }
    if (count === 0) continue; // 没有历史会话的目录先不占位
    const project = await projectFor(entry.root);
    project.auto = true;
    project.sessionCount = count;
    state.projects.push(project);
    changed = true;
  }
  // 手动添加、且不在注册表里的空间也要算一次：它们同样可能是用户之前用终端跑过的工作区
  // （注册表里没有，但 `<root>/.mocode/sessions` 有会话）。不算的话这些空间永远展开不出历史。
  for (const project of state.projects) {
    const id = project.id.toLowerCase();
    if (hidden.has(id)) continue;
    const count = countProjectSessions(project.root);
    if (project.sessionCount !== count) { project.sessionCount = count; changed = true; }
  }
  if (changed) { saveState(); broadcastState(); }
  return changed;
}

function normalizeState(value: unknown): StoredState | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<StoredState>;
  if (!Array.isArray(raw.projects) || raw.projects.length === 0) return null;
  const projects = raw.projects.filter((item): item is Project => !!item && typeof item.id === 'string' && typeof item.root === 'string')
    .map((item) => ({
      ...item,
      name: item.name || path.basename(item.root),
      branch: typeof item.branch === 'string' ? item.branch : '',
      ...(item.auto === true ? { auto: true } : {}),
      ...(typeof item.sessionCount === 'number' ? { sessionCount: item.sessionCount } : {}),
    }));
  if (!projects.length) return null;
  const tasks = Array.isArray(raw.tasks) ? raw.tasks.filter((item): item is TaskRecord => !!item && typeof item.id === 'string' && typeof item.projectId === 'string')
    .map((item) => {
      const status = item.status || 'completed';
      // 上次会话结束时仍在 running/waiting 的任务，终态事件（run_completed/run_failed）不会落盘 ——
      // 进程退出即失联。重启后一律收敛为 failed，否则侧栏永远转圈。
      // draft 壳子（queued 且从未发过 run，pendingTask 依赖它）保留 queued。
      const stale = status === 'running' || status === 'waiting';
      return {
        ...item,
        changedFiles: Array.isArray(item.changedFiles) ? item.changedFiles : [],
        status: (stale ? 'failed' : status) as TaskStatus,
        lastError: stale && !item.lastError ? STALE_RUN_MARKER : item.lastError,
      };
    }) : [];
  return { version: 1, projects, tasks, selectedProjectId: projects.some((item) => item.id === raw.selectedProjectId) ? raw.selectedProjectId! : projects[0].id,
    selectedTaskId: typeof raw.selectedTaskId === 'string' ? raw.selectedTaskId : undefined,
    hiddenProjects: Array.isArray(raw.hiddenProjects) ? raw.hiddenProjects.filter((item) => typeof item === 'string') : undefined };
}

/**
 * 首次启动的默认项目根目录。
 *  - 开发态：仓库根(work-app/dist → ../../..)，方便直接拿 mocode 自己的源码开工。
 *  - 打包态：安装目录只读(Windows 在 Program Files/AppData\Programs 下)，往那儿写
 *    `.mocode/sessions` 会直接 EPERM。改用 userData 下的 workspace 目录，可写且稳定。
 */
function defaultProjectRoot(): string {
  if (!app.isPackaged) return path.join(__dirname, '..', '..', '..');
  const root = path.join(app.getPath('userData'), 'workspace');
  mkdirSync(root, { recursive: true });
  return root;
}

async function loadState(): Promise<StoredState> {
  try { const loaded = normalizeState(JSON.parse(readFileSync(statePath(), 'utf8'))); if (loaded) return loaded; } catch { /* First launch. */ }
  const project = await projectFor(path.resolve(process.env.MOCODE_DESKTOP_PROJECT ?? process.env.MOCODE_WORK_PROJECT ?? defaultProjectRoot()));
  return { version: 1, projects: [project], selectedProjectId: project.id, tasks: [] };
}

function saveState(): void {
  mkdirSync(path.dirname(statePath()), { recursive: true });
  writeFileSync(statePath(), JSON.stringify(state, null, 2), 'utf8');
}

/**
 * 启动时对账侧栏排序键（`updatedAt`）。
 *
 * 旧版接管历史会话一律把 `updatedAt` 写成 `now`，真机上还成批把老任务写成了同一个
 * 亚秒窗口，结果是「点开看一眼」就把几周前的会话顶到正在跑的任务上面、再也找不到自己
 * 在找的那条。规则本身在 task-order.ts（纯函数，可单测），这里只负责取磁盘证据并落盘：
 * 会话的最后活动时间以 `session.json` 的 mtime 为准，只在「明显对不上」且任务已终态时回退。
 *
 * 返回修正条数（0 表示无需落盘）。
 */
function repairTaskSortKeys(): number {
  const repairs = planSortKeyRepair(state.tasks, (task) => {
    if (!task.sessionId) return null;
    const record = taskById(task.id);
    if (!record) return null;
    const project = workspaceForTask(record);
    if (!project) return null;
    try { return sessionLastActiveAt(project.root, task.sessionId); } catch { return null; }
  });
  if (!repairs.length) return 0;
  for (const repair of repairs) {
    const task = taskById(repair.taskId);
    if (task) task.updatedAt = repair.to;
  }
  saveState();
  return repairs.length;
}
function selectedProject(): Project { return state.projects.find((item) => item.id === state.selectedProjectId) ?? state.projects[0]; }
function taskById(id?: string): TaskRecord | undefined { return state.tasks.find((item) => item.id === id); }
function allDesktopSchedules(): DesktopSchedule[] {
  return scheduleStore().list();
}
/**
 * 为一次触发建任务记录 + 运行记录，并登记终态收敛。tick 与「立即运行」共用。
 * 跑的目录由 task.projectId 决定（空串 → scratch），不需要另传 project。
 */
function launchScheduleRun(schedule: DesktopSchedule): { task: TaskRecord; busy: boolean } {
  const now = new Date().toISOString();
  const store = scheduleStore();
  const boundSession = schedule.sessionId?.trim() ?? '';
  // 绑定对话：触发时在那条对话里追加一轮，不新建任务、不新开会话 —— 用户要的是同一份
  // 上下文里持续追加的结论，而不是每天冒出一个新任务。
  const bound = boundSession
    ? state.tasks.find((item) => item.projectId === schedule.projectId && item.sessionId === boundSession)
    : undefined;
  const task: TaskRecord = bound ?? {
    id: randomUUID(), projectId: schedule.projectId, title: schedule.name, status: 'queued' as TaskStatus,
    createdAt: now, updatedAt: now, changedFiles: [],
    ...(boundSession ? { sessionId: boundSession } : {}),
  };
  // 同一条对话上一轮还没跑完：不开第二轮（host 会把两条 prompt 并进同一轮），也不重复
  // 登记运行记录 —— 交给调用方提示「正在运行」。
  if (scheduledTaskRuns.has(task.id) || task.status === 'running' || task.status === 'waiting') {
    return { task, busy: true };
  }
  // 这条 prompt 也要落进恢复日志：定时任务不经渲染层的 run 指令，user 记录没人写 ——
  // 于是重开这个任务时会话里没有用户气泡，而结果邮件的「本轮最后一段正文」也失去了
  // 「本轮从哪开始」的边界。与普通提交同源（见 work:agent-send 的 run 分支）。
  taskRecovery(task.id).user(schedule.prompt);
  if (bound) {
    // 复用已有任务：它已经在侧栏里，不能 unshift 第二份；状态与排序键按新一轮推进
    // （定时触发就是一次新的用户轮，侧栏把它顶到最近活动是符合直觉的）。
    task.status = 'running';
    task.updatedAt = now;
  } else {
    state.tasks.unshift(task);
  }
  const runId = randomUUID();
  store.saveRun({ id: runId, scheduleId: schedule.id, taskId: task.id, status: 'running', startedAt: now });
  scheduledTaskRuns.set(task.id, { store, runId, scheduleId: schedule.id });
  saveState();
  broadcastState();
  void ensureAgent(task).send({
    type: 'run', id: task.id, prompt: schedule.prompt,
    // 定时任务无人值守：一律自动批准，避免卡在权限确认弹窗上整晚不干活。
    autoApprove: true,
    // 带上会话 id，host 的 prepareSession 才会读回那条对话继续，而不是另开一个新会话。
    ...(boundSession ? { sessionId: boundSession } : {}),
  } as HostCommand);
  return { task, busy: false };
}

/**
 * 丢弃「点了 + 但一句话都没发」的空草稿任务（判定见 task-draft.ts）。
 *
 * 触发时机：**选中项要离开一条空草稿时**。点「+」会立刻落一条任务记录并预热一个 host
 * 子进程；用户若只是打开看一眼又切去别的会话，这条记录会永远挂在空间下面显示成
 * 「新任务」，还白占着一个闲置的 host —— 这正是一句没聊却在侧栏留下空任务的原因。
 *
 * `keepId` 是马上要被选中的那条（它自己也可能仍是空草稿，比如连点两次 +）：留着，
 * 否则界面会在用户敲第一个字之前闪一下空状态。它会在用户真正切走时被下一次调用收走。
 *
 * 只 saveState 不 broadcast：调用方紧接着就会改 selectedTaskId 并广播完整状态。
 */
function discardEmptyDrafts(keepId?: string): boolean {
  // 定时任务刚建出的那条记录**看起来**就是空草稿：status='queued'、没有 sessionId、
  // updatedAt === createdAt（要等 run_started 才改成 running）。而 host 冷启动是 8 秒级的，
  // 这期间用户从定时任务页跳到别的任务就会触发一次清理 —— 结果把正在启动的定时任务连同
  // 它的 host 与恢复日志一起删掉，run_completed 再也到不了，定时任务页那次运行永远停在
  // 「运行中」。它们由 scheduledTaskRuns 显式登记，不属于可丢弃的空壳。
  const ids = discardableDraftIds(state.tasks.filter((task) => !scheduledTaskRuns.has(task.id) && !capsule?.bound(task.id) && !task.id.startsWith('capsule-')), keepId);
  if (!ids.length) return false;
  for (const id of ids) {
    const agent = agents.get(id);
    if (agent) { agent.stop(); agents.delete(id); }
    const supervisor = superAgents.get(id);
    if (supervisor) { void supervisor.stop(); superAgents.delete(id); }
    supervisorPanels.delete(id);
    removeRecovery(id);
  }
  const doomed = new Set(ids);
  state.tasks = state.tasks.filter((task) => !doomed.has(task.id));
  if (state.selectedTaskId && doomed.has(state.selectedTaskId)) state.selectedTaskId = undefined;
  saveState();
  return true;
}

/**
 * 普通任务（无项目文件夹）的 pseudo-project：agent host 需要一个 cwd 跑子进程、
 * 会话历史也按 <root>/.mocode/sessions 存放，所以给它一个稳定的 scratch 目录。
 * 放在 userData 下，不污染用户的项目目录。
 */
let scratch: Project | null = null;
function scratchProject(): Project {
  if (scratch) return scratch;
  const root = path.join(app.getPath('userData'), 'scratch');
  mkdirSync(root, { recursive: true });
  scratch = { id: '__scratch__', name: tMain('main.task.standalone'), root, branch: '' };
  return scratch;
}
/** 任务实际运行的 project：普通任务落到 scratch，其余按 projectId 找。 */
function workspaceForTask(task: TaskRecord): Project | undefined {
  return task.projectId ? state.projects.find((item) => item.id === task.projectId) : scratchProject();
}

function readOwnerMemoryGraph(query?: string): Promise<Record<string, unknown>> {
  const task = taskById(state.selectedTaskId);
  const currentRoot = task ? workspaceForTask(task)?.root : state.projects.find((item) => item.id === state.selectedProjectId)?.root;
  const scratchRoot = path.join(app.getPath('userData'), 'scratch');
  const workspaces = state.projects.filter((project) => existsSync(project.root))
    .map(({ root, name }) => ({ root, name }));
  const hidden = new Set(state.hiddenProjects ?? []);
  const known = new Set(workspaces.map((item) => path.resolve(item.root).toLowerCase()));
  for (const { root, name } of readWorkspaceRegistry()) {
    const key = path.resolve(root).toLowerCase();
    if (known.has(key) || hidden.has(key) || isNoiseWorkspace(root) ||
        !existsSync(path.join(root, '.mocode', 'memory-graph.json'))) continue;
    known.add(key);
    workspaces.push({ root, name });
  }
  if (existsSync(path.join(scratchRoot, '.mocode', 'memory-graph.json'))) {
    workspaces.push({ root: scratchRoot, name: tMain('main.task.standalone') });
  }
  return new Promise((resolve, reject) => {
    const spec = resolveMocodeHostLaunchSpec();
    const child = execFile(spec.command, [...spec.args, '--owner-memory-graph'], {
      env: { ...process.env, ...spec.env }, windowsHide: true, timeout: 10_000, maxBuffer: 32 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) return reject(error);
      try { resolve(JSON.parse(stdout)); } catch (cause) { reject(cause); }
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify({ workspaces, currentRoot, query }));
  });
}

let embeddingService: MemoryEmbeddingService | undefined;
function memoryEmbedding(): MemoryEmbeddingService {
  // 保留已有安装路径和模型选择。
  return embeddingService ??= new MemoryEmbeddingService(path.join(app.getPath('userData'), 'models', 'graph-search'), {
    fetchFile: (url, options) => net.fetch(url, options),
    progress: (progress) => pushRenderer('work:embedding-progress', progress),
    // 向量子进程异常退出以前完全静默：用户看到的是「点了没反应」或「应用自己关了」，
    // 而 crash.log 里一行都没有。原生层崩溃不会触发 process.on('uncaughtException')，
    // 所以只能在这里把子进程退出码记进同一个文件。
    report: (detail) => recordCrash('embedding-worker', detail),
  });
}

function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((part) => part?.type === 'text' && part.attachment !== true && typeof part.text === 'string' ? part.text : '').join('');
  return value == null ? '' : JSON.stringify(value);
}

/**
 * 会话历史 → 渲染用的有序片段流。
 * 顺序即时间顺序:user 一条,assistant 正文一条,随后每个 tool 结果一条(带上工具名与入参,
 * 这样渲染端能把工具行折叠成「编辑文件 · src/foo.ts」这种一行摘要)。
 * assistant 消息里的 tool_calls 只登记 id → (name, arguments) 映射,真正的工具行在
 * 读到对应 role=tool 结果时才产出 —— 保证与真实执行顺序一致。
 */
function sessionHistory(project: Project, sessionId?: string): HistoryItem[] {
  if (!sessionId) return [];
  // readSessionHistory 除了活会话 / 旧版单文件，还会回退读 archive/<id>.json.gz——
  // 接管一条已被 retention 归档的终端会话时，不补这条分支聊天区会是一片空白。
  const messages = readSessionHistory(project.root, sessionId);
  return messages ? flattenHistory(messages) : [];
}

function flattenHistory(messages: Array<Record<string, unknown>>): HistoryItem[] {
  const items: HistoryItem[] = [];
  const calls = new Map<string, { name: string; arguments: string }>();
  for (const [index, message] of messages.entries()) {
    const summary = compactedHistorySummary(message, index);
    if (summary) {
      items.push(summary);
      continue;
    }
    const role = message.role;
    if (role === 'user' || role === 'assistant') {
      // 合成 user 消息不是用户发言,不能进片段流。
      // computer 每一步回灌屏幕帧都会注入一条 role:'user' 的附件消息(前言
      // `The read_file tool loaded the following visual input: `),被视觉窗口剪枝后
      // 变成 `[screenshot omitted: computer-result.png · step N]` 占位 —— 两者 role 都是
      // 'user' 但都不对应一次提问。不过滤的话,回放历史时每一步都 addMessage('user') +
      // finalizeTurn(),一轮电脑操作裂成几十个用户气泡(实测截图)。
      // 判 true 的纯图片消息(用户自己粘贴的图)照旧保留,见下方注释。
      if (role === 'user' && !isRealUserMessage(message)) continue;
      const text = contentText(message.content);
      const attachments = role === 'user' ? historyAttachments(message.content) : [];
      // 纯图片用户消息也必须保留：否则会丢轮次，后续助手回答并入上一轮。
      if (text || attachments.length) items.push({ role, text, ...(attachments.length ? { attachments } : {}) });
      if (role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
      for (const call of message.tool_calls) {
        const entry = call as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
        const id = typeof entry.id === 'string' ? entry.id : '';
        if (!id) continue;
        const rawArgs = entry.function?.arguments;
        calls.set(id, {
          name: String(entry.function?.name ?? 'tool'),
          arguments: typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {}),
        });
      }
      continue;
    }
    if (role !== 'tool') continue;
    const id = typeof message.tool_call_id === 'string' ? message.tool_call_id : '';
    const call = calls.get(id);
    items.push({
      role: 'tool',
      text: contentText(message.content),
      name: call?.name ?? 'tool',
      arguments: call?.arguments ?? '',
    });
  }
  return items;
}

/**
 * 会话落盘文件的位置 —— 与 core 的 SessionStore 同格式(见 src/session/store.ts):
 * `<root>/.mocode/sessions/<id>/session.json` 为主,`<id>.json` 只是读兜底(写一律落到新版位置)。
 */
function sessionFileFor(project: Project, sessionId: string): string | null {
  const dir = path.join(project.root, '.mocode', 'sessions');
  const modern = path.join(dir, sessionId, 'session.json');
  if (existsSync(modern)) return modern;
  const legacy = path.join(dir, `${sessionId}.json`);
  return existsSync(legacy) ? legacy : null;
}

/**
 * 回滚一段对话:会话历史截断到「第 userIndex 条用户消息之前」,这条用户消息本身与之后这一轮
 * 的正文 / 工具记录一起作废。截断规则在 truncate-session.ts(纯函数,可独立验证)。
 * 文件撤回只在用户明确选择时执行，等旧 host 停止后再应用。
 */
async function rollbackSession(task: TaskRecord, userIndex: number, confirm: boolean | { stamp: string; files: boolean } = false): Promise<{
  ok: boolean; message?: string; choice?: { stamp: string; paths: string[]; partial: boolean }; finish?: () => Promise<string | undefined>;
}> {
  const recovery = await readRecoveryAsync(recoveryRoot(), task.id);
  const project = workspaceForTask(task);
  if (!project) return { ok: false, message: tMain('main.rollback.noWorkspace') };
  if (!task.sessionId) return { ok: false, message: tMain('main.rollback.noSession') };
  const file = sessionFileFor(project, task.sessionId);
  if (!file) return { ok: false, message: tMain('main.rollback.noFile') };
  let record: RawSessionRecord;
  let original: string;
  try { original = readFileSync(file, 'utf8'); record = JSON.parse(original); } catch { return { ok: false, message: tMain('main.rollback.corrupt') }; }
  if (!Array.isArray(record?.history)) return { ok: false, message: tMain('main.rollback.corrupt') };
  const items = recovery?.items ?? [];
  const prompts = items.flatMap(item => item.kind === 'user' ? [item.text] : []);
  if (!prompts.length) prompts.push(...sessionHistory(project, task.sessionId).flatMap(item => item.role === 'user' ? [item.text] : []));
  const result = rollbackFromTranscript(record, userIndex, { noHistory: tMain('main.rollback.noHistory'), compacted: tMain('main.rollback.compacted') }, items);
  if (!result.ok) return result;
  const id = task.sessionId;
  let finish: (() => Promise<string | undefined>) | undefined;
  if (confirm) {
    const preview = await fileRollback(project.root, id, prompts, userIndex).catch(() => undefined);
    const paths = preview?.paths ?? [];
    const stamp = createHash('sha256').update(original).update(JSON.stringify([id, preview?.token, paths])).digest('hex');
    if (typeof confirm === 'object' && confirm.stamp !== stamp) return { ok: false, message: tMain('main.rollback.changed') };
    if (confirm === true && preview && paths.length) {
      return { ok: false, choice: { stamp, paths, partial: preview.partial || !!preview.skipped.length } };
    }
    if (task.sessionId !== id || readFileSync(file, 'utf8') !== original) return { ok: false, message: tMain('main.rollback.changed') };
    const files = typeof confirm === 'object' && confirm.files === true;
    if (preview) finish = async () => {
      const applied = await fileRollback(project.root, id, prompts, userIndex, preview.token, files ? paths : []).catch(() => undefined);
      if (files && !applied) return tMain('main.rollback.failed');
      if (files && applied?.skipped.length) return `${tMain('main.rollback.report', { n: applied.reverted.length })} ${applied.skipped.join(', ')}`;
      return undefined;
    };
  }

  // 原子写(tmp + rename):与 core 侧写 session 同策略,中途崩掉不会留下半个文件。
  const tmp = `${file}.rollback-tmp`;
  writeFileSync(tmp, JSON.stringify(record), 'utf8');
  renameSync(tmp, file);
  return { ok: true, finish };
}

/**
 * 目录树的文件清单（非 git 工作区的兜底路径）。
 * 上限只作安全阀，不作为产品限制：用户要看到全部文件，所以给到 200000 —— 百万级文件的项目
 * 才会碰到它，而此时真正的瓶颈是 IPC 负载而不是列表本身。渲染层用懒加载铺树（见
 * renderer/file-tree.ts），列表多大都不会一次性建 DOM。
 * 返回 `truncated` 让渲染层能明说「还有更多」，而不是静默截断。
 *
 * 只给 git 不可用的工作区用：磁盘遍历的顺序是 readdir 的原始顺序，预算一旦被排在前面的大目录
 * （`.venv`、缓存）吃满，源码目录就整个消失。git 仓库一律走 listRepoFiles。
 */
const FILE_LIST_LIMIT = 200_000;

function listFiles(root: string): { files: string[]; truncated: boolean } {
  const entries: string[] = [];
  // 两轮：第一轮只收非工具路径（`.xxx` 之外的），第二轮才收 `.xxx`。单轮做不到这件事 ——
  // 按 readdir 顺序走到 `.venv` 时预算已经被吃掉了，没机会「回头再给源码」。
  // 第二轮的目录一律下钻（`src/.eslintrc` 藏在非工具目录里），第一轮则跳过 `.xxx` 目录：
  // 那里面全是工具文件，第一轮扫它纯属白费。
  const walk = (directory: string, includeTool: boolean): void => {
    if (entries.length >= FILE_LIST_LIMIT) return;
    try {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (entries.length >= FILE_LIST_LIMIT) return;
        // git 备份目录（`.git-corrupted-backup` 之类）内部是 objects/hooks 的二进制碎块，属于噪音。
        // 只匹配 `.git` 本身与 `.git-<后缀>`：**不能**用 startsWith('.git')，那会把 `.github`
        // （CI 工作流，是真实项目内容）一起误杀。
        if (entry.isDirectory() && (IGNORED_DIRECTORIES.has(entry.name) || entry.name === '.git' || entry.name.startsWith('.git-'))) continue;
        const absolute = path.join(directory, entry.name);
        const relative = path.relative(root, absolute).replaceAll('\\', '/');
        const tool = isToolPath(relative);
        if (entry.isDirectory()) {
          if (includeTool || !tool) walk(absolute, includeTool);
        } else if (entry.isFile() && tool === includeTool) {
          // 不再逐个 statSync 量大小：十万级文件时那是十万次多余的系统调用，而预览侧本来就
          // 只读前 200000 字符（work:read-file），大文件不会因此拖跨面板。
          entries.push(relative);
        }
      }
    } catch { /* Unreadable directories are omitted. */ }
  };
  walk(root, false);
  const exhausted = entries.length >= FILE_LIST_LIMIT;
  if (!exhausted) walk(root, true);
  return { files: entries.sort(compareProjectFilePaths), truncated: entries.length >= FILE_LIST_LIMIT };
}

function resolvedProjectFile(project: Project, relativePath: string): string | null {
  const resolved = path.resolve(project.root, relativePath);
  return insideProjectRoot(project, resolved) ? resolved : null;
}

function insideProjectRoot(project: Project, target: string): boolean {
  const relative = path.relative(project.root, target);
  return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * 预览读文件的落点。
 *
 * 绝对路径原样接受：正文里的文件链接可能指向项目外（例如一份放在别处的总结稿），
 * 用户点它就是要看，没有理由拦。相对路径仍按项目根解析，并继续挡住 `../` 穿越 ——
 * 那是「猜错基准」的报错，不是用户本意。
 */
function previewTarget(project: Project, filePath: string): string | null {
  if (path.isAbsolute(filePath)) return path.resolve(filePath);
  return resolvedProjectFile(project, filePath);
}

/**
 * 预览读文件的上限。
 *
 * 超过 4MB 直接拒绝：预览正文最多只渲染 20 万字符，剩下的字节对用户没有任何价值，
 * 却要被 readFileSync 整个读进内存、由 IPC 序列化一遍。76MB 的文件实测 482ms + 188MB 堆，
 * 期间主进程完全阻塞（窗口跟着假死）。
 */
const FILE_READ_MAX_BYTES = 4 * 1024 * 1024;
/** 回给渲染层的正文字符上限（既有语义：超出只给头部）。 */
const FILE_READ_CHAR_LIMIT = 200_000;

function formatReadSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 有界读取：只读头部，绝不把整个文件读进来再切片。
 *
 * 以前是 `readFileSync(target, 'utf8').slice(0, 200_000)`：切片发生在读完之后，
 * 一个几百 MB 的 md 照样要被完整解码一遍才丢弃 99%。现在先 stat 定上限、
 * 再按「20 万字符最多需要 4 字节/字符」的量读固定字节数。
 *
 * 三种结果都显式返回，渲染层才有办法说清发生了什么：
 *  - `error`：读不了 / 不是文本 / 超出上限（`tooLarge: true`，附 size）
 *  - `truncated: true`：读到了，但只给了头部
 */
function readFileBounded(target: string, relativePath: string): {
  path?: string; content?: string; error?: string; tooLarge?: boolean; size?: number; truncated?: boolean;
} {
  let size: number;
  try { size = statSync(target).size; } catch { return { error: tMain('main.read.unreadable') }; }
  if (size > FILE_READ_MAX_BYTES) {
    return {
      error: tMain('main.read.tooLarge', { size: formatReadSize(size), limit: formatReadSize(FILE_READ_MAX_BYTES) }),
      tooLarge: true,
      size,
    };
  }
  // UTF-8 下一个字符最多 4 字节，按 4 倍读就不会因为多字节字符而少给内容。
  const budget = Math.min(size, FILE_READ_CHAR_LIMIT * 4);
  let text: string;
  try {
    const fd = openSync(target, 'r');
    try {
      const buffer = Buffer.alloc(budget);
      const read = readSync(fd, buffer, 0, budget, 0);
      text = buffer.toString('utf8', 0, read);
    } finally { closeSync(fd); }
  } catch { return { error: tMain('main.read.unreadable') }; }
  // 读到字节上限时末尾可能落在字符中间：丢掉那个残缺码点，别让正文末尾多一个 U+FFFD。
  if (text.endsWith('\uFFFD')) text = text.slice(0, -1);
  const truncated = text.length > FILE_READ_CHAR_LIMIT || size > budget;
  return { path: relativePath, content: text.slice(0, FILE_READ_CHAR_LIMIT), size, truncated };
}

async function projectOverview(project: Project): Promise<Record<string, unknown>> {
  // 只取文件树真正会用到的东西。原来这里还并发跑了 git status / diff --stat / log -1，
  // 渲染层一个都不读（只读 files / filesTruncated / project.root）—— 每次打开面板白扔约
  // 240ms 的子进程，大仓库上还要更久。
  const [branch, listing] = await Promise.all([
    branchAt(project.root),
    listRepoFiles(project.root, FILE_LIST_LIMIT).then((result) => result ?? listFiles(project.root)),
  ]);
  // 分支名会显示在侧栏，仍然刷新；但只在真的变了时落盘，别每次开面板都写一遍 state.json。
  if (project.branch !== branch) {
    project.branch = branch;
    saveState();
  }
  return { project, branch, files: listing.files, filesTruncated: listing.truncated };
}

/** 把仍在运行的任务就地收敛为 failed —— host 退出/启动失败时不会再有 run_completed 落盘，不收敛侧栏就永远转圈。 */
function failTask(taskId: string, message: string): void {
  const task = taskById(taskId);
  if (!task || (task.status !== 'running' && task.status !== 'waiting')) return;
  task.status = 'failed';
  markTaskActivity(task);
  task.lastError = message;
  saveState();
  broadcastState();
}

/**
 * 最近一次 plan_update 的入参，按任务缓存。
 * 必要性：tool_completed 的 payload 里没有 arguments（host 的 onToolResult 只带 output），
 * 侧栏要等「工具真的成功」才落账，就必须把 tool_started 的入参留到那一刻。
 * 只对 plan_update 这一个工具做，不值得给所有工具建通用暂存。
 */
const pendingPlanArgs = new Map<string, unknown>();

/* ── 需要人工介入的系统级提醒 ────────────────────────────────
 * 只在「用户根本没在看这个应用」时打扰：窗口失焦 / 最小化。窗口在前台时侧栏的琥珀色
 * 等待行、标题栏「N 个待处理」、会话区横条已经把话说清楚，再来一条系统通知纯属重复。
 * 同一任务的等待期只提醒一次（一个 agent 可能连续发好几个审批，不该连环弹窗）；
 * 它一旦重新跑起来（status / run_* ）就把记录清掉，下次卡住再提醒。
 */
const notifiedWaitingTasks = new Set<string>();
let attentionFlashTimer: ReturnType<typeof setTimeout> | null = null;

/** 任务栏闪烁。Windows 上 flashFrame(true) 会一直闪到窗口获得焦点，兜底 8s 自己收掉。 */
function flashTaskbar(): void {
  const win = windowRef;
  if (!win || win.isDestroyed()) return;
  try { win.flashFrame(true); } catch { /* 某些平台不支持，静默 */ }
  if (attentionFlashTimer) clearTimeout(attentionFlashTimer);
  attentionFlashTimer = setTimeout(() => {
    attentionFlashTimer = null;
    try { win.flashFrame(false); } catch { /* 同上 */ }
  }, 8000);
}

function notifyNeedsAttention(task: TaskRecord, detail: string): void {
  const win = windowRef;
  const looking = !!win && !win.isDestroyed() && win.isFocused() && !win.isMinimized();
  if (looking || notifiedWaitingTasks.has(task.id)) return;
  notifiedWaitingTasks.add(task.id);
  flashTaskbar();
  if (!Notification.isSupported()) return;
  const title = task.title.trim() || tMain('empty.draft');
  const notification = new Notification({
    title: tMain('attention.notifyTitle'),
    body: tMain('attention.notifyBody', { steps: detail ? `${title} · ${detail}` : title }),
    ...(existsSync(appIconPath) ? { icon: appIconPath } : {}),
  });
  // 点通知 = 把窗口拎到前台 + 让渲染层跳到这个任务并摆出审批卡。
  // 渲染层是唯一知道「审批面板怎么摆」的地方，所以这里只发一个跳转信号。
  notification.on('click', () => {
    const target = windowRef;
    if (target && !target.isDestroyed()) {
      if (target.isMinimized()) target.restore();
      target.focus();
    }
    pushRenderer('work:agent-event', { type: 'event', event: 'attention_open', requestId: task.id, payload: {} });
  });
  notification.show();
}

/**
 * 主进程侧的崩溃现场记录。
 *
 * 渲染进程崩溃 / 无响应、子进程（GPU / utility / 网络）死亡以前一条日志都不留：用户看到的
 * 只是「应用自己关了」或「点哪都没反应」，我们这边无从判断是 OOM、GPU 崩溃还是被系统杀掉。
 * 记到 userData/crash.log —— 不在开发者控制台里，打包版用户也能把这个文件发过来。
 * 单文件超过 256KB 就轮转一份，避免长期运行把磁盘写满。
 */
const CRASH_LOG_MAX_BYTES = 256 * 1024;
function recordCrash(kind: string, detail: string): void {
  console.error('[crash]', kind, detail);
  try {
    const file = path.join(app.getPath('userData'), 'crash.log');
    try { if (statSync(file).size > CRASH_LOG_MAX_BYTES) renameSync(file, `${file}.1`); } catch { /* 还没有日志 */ }
    writeFileSync(file, `${new Date().toISOString()} [${kind}] ${detail}\n`, { encoding: 'utf8', flag: 'a' });
  } catch { /* 记不下来也不能影响主流程 */ }
}

/*
 * 主进程兜底：漏网的异常不该让整个窗口消失。
 *
 * Electron 主进程遇到未捕获异常默认直接退出，用户看到的就是「应用自己关了」，
 * 而我们连一行记录都拿不到。这里记下现场并继续跑 —— 一个异常通常只影响当时那一次操作，
 * 留着主进程至少还能让用户把话说完再重启。真·致命错误仍会被 Electron 自己带走，
 * 我们只是多留一份证据。
 */
process.on('uncaughtException', (error) => {
  recordCrash('main-uncaught', error instanceof Error ? (error.stack ?? error.message) : String(error));
});
process.on('unhandledRejection', (error) => {
  recordCrash('main-unhandled-rejection', error instanceof Error ? (error.stack ?? error.message) : String(error));
});

/**
 * 这一轮 agent 的最后一条回复。
 *
 * 从恢复日志里取：run_completed 到达时正文早已全部落盘（写日志是同步的），host 也可能已经
 * 结束，不能再向它要。范围限定在「最后一条 user 记录之后」，取值是其中**最后一段**正文 ——
 * 一轮里模型常分好几段说话（工具之间各一段），用户要的是结论那段；把开场的
 * 「我先看组合现状……再拉行情」当结果发出去，等于什么都没说。
 */
function lastAssistantReply(snapshot: RecoverySnapshot | null): string {
  if (!snapshot) return '';
  const items = snapshot.items;
  let start = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i]!.kind === 'user') { start = i + 1; break; }
  }
  // 只往回找最近的那一段正文：再往前是上一批工具之前的过程叙述。
  for (let i = items.length - 1; i >= start; i -= 1) {
    const item = items[i]!;
    if (item.kind === 'text' && item.text.trim()) return item.text.trim();
  }
  return '';
}

/**
 * 收敛「孤儿」运行记录。
 *
 * `scheduledTaskRuns` 只是本进程的内存表：应用重启后它必然为空，而磁盘上那次运行可能还写着
 * 「运行中」—— 主进程被杀、任务记录被删、host 崩溃，都轮不到 finalizeDesktopScheduleRun。
 * 不收敛的话，定时任务页会永远显示一行「运行中」，点「查看任务」还指向一条不存在的任务。
 * 判据只看内存表：不在表里的 running 记录，不可能还有活着的 run 会来收尾。
 */
function reconcileScheduleRuns(store: ReturnType<typeof createScheduleStore>): void {
  for (const run of store.runs()) {
    if (run.status !== 'running' || scheduledTaskRuns.has(run.taskId)) continue;
    // notification 存在 = 那次运行其实走到过 finalize（只是旧版本没写 status）：按结果补终态，
    // 一律记成「已取消」会把一次成功跑完的任务说成没跑完。真正没走到 finalize 的才是取消。
    const status = run.notification ? (run.error ? 'failed' : 'succeeded') : 'cancelled';
    store.updateRun(run.id, { status, finishedAt: run.finishedAt ?? new Date().toISOString() });
  }
}

function finalizeDesktopScheduleRun(taskId: string, status: 'succeeded' | 'failed', error?: string): void {
  const pending = scheduledTaskRuns.get(taskId);
  if (!pending) return;
  scheduledTaskRuns.delete(taskId);
  const finishedAt = new Date().toISOString();
  const run = pending.store.runs().find((item) => item.id === pending.runId);
  const schedule = pending.store.list().find((item) => item.id === pending.scheduleId);
  // 运行记录以前只在开跑时写过一行，status / finishedAt 从不落盘 —— 列表里那次运行
  // 就永远显示「运行中」。终态在这里补上，通知结果稍后再补（邮件是异步的）。
  pending.store.updateRun(pending.runId, { status, finishedAt, ...(error ? { error } : {}) });
  if (!schedule || !run || schedule.notifyEmail === false) return;
  void (async () => {
    // 邮件正文的主体是 agent 自己的结论；读不到现场时退化成元信息，绝不让邮件变空。
    const reply = lastAssistantReply(await readRecoveryAsync(recoveryRoot(), taskId, false).catch(() => null));
    const headline = status === 'succeeded' ? '定时任务成功' : '定时任务失败';
    const text = [
      `${headline} · ${schedule.name}`,
      '',
      reply || (error ? `错误: ${error}` : '（这一轮没有可展示的回复）'),
      '',
      '---',
      `工作空间: ${schedule.projectRoot}`,
      `任务记录: ${taskId}`,
      `开始: ${run.startedAt}`,
      `结束: ${finishedAt}`,
    ].join('\n');
    const result = await sendScheduleMail({
      subject: `[mocode] ${headline} · ${schedule.name}`,
      text,
    });
    pending.store.updateRun(pending.runId, { notification: result });
  })();
}

/**
 * 推进侧栏排序键：一轮进入终态（完成 / 失败 / 中途停止）就是这条会话最新的一次活动。
 *
 * 为什么必须写它：侧栏按 updatedAt 倒序排，而它以前只在用户发言时更新。两条任务同时跑时，
 * 后跑的那条先结束，先跑的那条被顶上去；等它也结束，比较器只能回退到「最后发言时间」，
 * 于是先跑的那条又掉回后面 —— 位置来回跳的根因是数据里没有「什么时候结束」。
 * `task-order.ts` 的漂移修正不受影响：终态时刻与 session.json mtime 只差几秒，远小于一小时阈值。
 */
function markTaskActivity(task: TaskRecord): void {
  task.updatedAt = new Date().toISOString();
}

function updateTaskFromAgent(envelope: HostEnvelope): void {
  const requestId = typeof envelope.requestId === 'string' ? envelope.requestId : undefined;
  const task = taskById(requestId);
  if (!task) return;
  const event = envelope.event;
  if (event) capsule?.observe(task.id, event);
  // text_delta / tool_output 等事件不改变侧栏。先留快照，只有任务记录真的变化才落盘、广播；
  // 否则每个正文 token 都会让 renderer 重画一次侧栏，鼠标按下与抬起之间按钮可能被替换而丢 click。
  const before = JSON.stringify(task);
  const payload = envelope.payload && typeof envelope.payload === 'object' ? envelope.payload as Record<string, unknown> : {};
  if (event === 'run_started') { task.status = 'running'; if (typeof payload.sessionId === 'string') task.sessionId = payload.sessionId; }
  if (event === 'approval_requested') {
    task.status = 'waiting';
    if (task.executionMode !== 'supervisor') {
      capsuleQuestions.delete(task.id);
      if (payload.kind === 'ask_human' && payload.allowCustom === true && typeof payload.approvalId === 'string' && payload.approvalId && typeof payload.title === 'string') {
        capsuleQuestions.set(task.id, { id: payload.approvalId, title: payload.title, options: Array.isArray(payload.options) ? payload.options.map(String) : [] });
      }
      capsule?.refresh();
    }
    // 审批 / 提问的标题就是「它在等什么」，直接放进通知体，用户不点开也大致知道要答什么。
    notifyNeedsAttention(task, String(payload.title ?? '').trim());
  }
  // 邮件回复先答了：任务已不再卡在等待确认上，侧栏/提醒条要跟着回到运行态。
  if (['run_started','run_aborted','run_failed','run_completed'].includes(event ?? '') ||
      (event === 'approval_resolved' && capsuleQuestions.get(task.id)?.id === payload.approvalId)) capsuleQuestions.delete(task.id);
  if (event === 'approval_resolved') {
    task.status = 'running';
    notifiedWaitingTasks.delete(task.id);
  }
  // 一旦它重新动起来，就把「提醒过」的记录清掉：下次再卡住要重新提醒一次。
  if (event === 'status' || event === 'run_started' || event === 'run_aborted' || event === 'run_completed' || event === 'run_failed') {
    notifiedWaitingTasks.delete(task.id);
  }
  if (event === 'status' && !(payload.value === 'compacting' && payload.manual === true)) task.status = 'running';
  if (event === 'run_aborted') { task.status = 'cancelled'; markTaskActivity(task); }
  if (event === 'run_failed') { task.status = 'failed'; markTaskActivity(task); task.lastError = String(payload.message ?? RUN_FAILED_MARKER); finalizeDesktopScheduleRun(task.id, 'failed', task.lastError); }
  if (event === 'run_completed') {
    // Super Agent 任务不能在这里标记完成：总控这一轮说完不代表 Worker 干完了。
    // 它的状态由 supervisor-controller 按 Run 投影（phase）写入。
    if (task.executionMode === 'supervisor') {
      task.changedFiles = Array.isArray(payload.editedFiles) ? payload.editedFiles.filter((item): item is string => typeof item === 'string') : [];
      saveState();
      broadcastState();
      return;
    }
    // 「本轮改动」只认显式编辑（write_file/edit_file）。payload.changedFiles 还含 run_command
    // 的工作区差量 —— 打一次包就是几千个产物，它们不属于「这轮改了什么」。
    task.changedFiles = Array.isArray(payload.editedFiles) ? payload.editedFiles.filter((item): item is string => typeof item === 'string') : [];
    task.status = payload.terminationReason === 'aborted' ? 'cancelled' : payload.terminationReason === 'completed' ? 'completed' : 'failed';
    markTaskActivity(task);
    if (task.status === 'completed') finalizeDesktopScheduleRun(task.id, 'succeeded');
    else if (task.status === 'failed') finalizeDesktopScheduleRun(task.id, 'failed', task.lastError);
  }
  // 侧栏任务行的计划进度：只在 plan_update 出现时更新。
  // 用 tool_started 暂存入参、tool_completed 才落账 —— tool_completed 的 payload 里
  // 只有 output 没有 arguments（见 src/host/stdio.ts 的 onToolResult），直接在那里解析
  // 会永远拿到 undefined；而被打断 / 校验失败的调用不该把侧栏写成一份没提交成功的计划
  // （会话区面板是实时预览，两者口径不同是有意的）。
  if (payload.name === 'plan_update') {
    if (event === 'tool_started') {
      pendingPlanArgs.set(task.id, payload.arguments);
    } else if (event === 'tool_completed') {
      const args = pendingPlanArgs.get(task.id);
      pendingPlanArgs.delete(task.id);
      const plan = parsePlan(args);
      if (plan) task.plan = { title: plan.title, done: plan.done, total: plan.total, allDone: plan.allDone };
    }
  } else if (event === 'run_completed' || event === 'run_failed' || event === 'run_aborted') {
    pendingPlanArgs.delete(task.id);
  }
  // updatedAt 是侧栏的「最近活动」排序键：只有用户发言与一轮进入终态（见 markTaskActivity）
  // 推进它；正文 token / 工具事件一律不碰，否则侧栏每一帧都在重排。
  if (JSON.stringify(task) === before) return;
  saveState();
  broadcastState();
}

/**
 * host 冷启动上限。实测本机「空跑」启动 ≈8s（MCP 关闭），开 MCP / 慢盘 / 首启会更久 ——
 * 原来的 15s 太贴脸：一旦超时就把 host 杀掉并把任务判失败（"Agent 进程已停止，任务中断"）。
 */
const HOST_STARTUP_TIMEOUT_MS = 30_000;

/** host 启动失败的英文原因 → 用户照着就能做的本地化提示。 */
function describeHostStartFailure(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause);
  if (/did not become ready within/i.test(raw)) {
    return tMain('main.host.startTimeout', { s: Math.round(HOST_STARTUP_TIMEOUT_MS / 1000) });
  }
  if (/exited before readiness/i.test(raw)) {
    return tMain('main.host.exitedEarly');
  }
  return tMain('main.host.startFail', { raw });
}

import { installCapsule } from './capsule.js';
const capsuleQuestions = new Map<string, { id: string; title: string; options: string[] }>();
let capsule: ReturnType<typeof installCapsule> | undefined;
let activityBar: BrowserWindow | undefined;
const desktopActivity = new DesktopActivityTracker((activity) => {
  activityBar?.destroy();
  activityBar = undefined;
  if (!activity || capsule?.visible() || !windowRef || windowRef.isDestroyed()) return;
  const { x, y, width } = screen.getPrimaryDisplay().workArea;
  const bar = new BrowserWindow({
    x: x + Math.floor((width - 208) / 2), y: y + 6, width: 208, height: 30,
    frame: false, show: false, transparent: true, hasShadow: false, resizable: false,
    focusable: false, skipTaskbar: true, alwaysOnTop: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
  });
  activityBar = bar;
  bar.setIgnoreMouseEvents(true);
  bar.setContentProtection(true);
  bar.once('closed', () => { if (activityBar === bar) activityBar = undefined; });
  const label = activity === 'computer' ? tMain('main.desktop.computer') : tMain('main.desktop.flow');
  const html = `<meta charset="UTF-8"><style>body{margin:0;text-align:center;background:#172332ed;color:white;border-radius:15px;font:13px/30px system-ui}b{color:#68e7bb;margin-right:10px}</style><b>MoCode</b>${label}`;
  void bar.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(() => {
    if (activityBar === bar && !bar.isDestroyed()) bar.showInactive();
  }).catch(() => { if (!bar.isDestroyed()) bar.destroy(); });
});

class LocalAgent {
  private readonly client = new AgentHostClient({ startupTimeoutMs: HOST_STARTUP_TIMEOUT_MS });
  /** 本实例服务的任务 id（ensureAgent 创建时绑定）。host 退出/报错时用它把任务收敛到终态。 */
  private readonly taskId: string;
  private currentProject: Project | null = null;
  private starting: Promise<void> | null = null;
  /** 正在执行的 stop() promise。restart 后立刻 send 必须等它,否则会发给正在退出的旧 host。 */
  private restarting: Promise<void> | null = null;
  /** stop() 后实例即报废:在飞的 send() 会被 client 换代顶掉,那是主动报废不是故障,静默即可。 */
  private stopped = false;
  private crashStreak = 0;
  /** 最近一次启动失败的原因。start() 自己已经报过一次，send() 靠它避免同一条错误弹两遍。 */
  private lastStartError: string | null = null;
  /** 累计报过的错误条数：send() 用它判断「刚才那次 start() 到底报没报过」。 */
  private errorSeq = 0;
  /** 配置类变更（切模型 / 开关 / MCP）在任务运行中被推迟到下一轮重启（见 deferRestart）。 */
  private pendingRestart = false;
  private backgroundCount = 0;
  private readonly backgroundReviews = new Set<string>();
  private readonly runningCodeReviews = new Set<string>();
  async cancelCodeReview(taskId: string): Promise<boolean> {
    if (this.stopped || !this.client.isRunning || !this.runningCodeReviews.has(taskId)) return false;
    return this.send({ type: 'cancel_background_review', id: randomUUID(), taskId });
  }
  private reviewSending = 0;
  get hasBackgroundWork(): boolean {
    return this.backgroundCount > 0 || this.reviewSending > 0 || this.runningCodeReviews.size > 0;
  }
  /** 本实例是否有一轮在跑（run 已发出、还没收到终态事件）。推迟的重启必须等它结束。 */
  private runActive = false;
  private compacting = false;
  private supportsComposerOptions = false;
  private supportsComposerCatalog = false;
  private static MAX_CRASH_STREAK = 3;

  constructor(taskId: string, private quietStartup = false) {
    this.taskId = taskId;
    this.client.onEvent((envelope) => this.receive(envelope));
    this.client.onDiagnostic((message) =>
      this.receive({ type: 'event', event: 'host_log', payload: { message } }),
    );
    this.client.onExit(({ code, expected }) => {
      desktopActivity.receive(this, 'host_exit');
      this.backgroundCount = 0;
      this.backgroundReviews.clear();
      for (const taskId of this.runningCodeReviews) {
        pushRenderer('work:agent-event', { type: 'event', event: 'background_review', requestId: this.taskId,
          payload: { taskId, status: 'failed', summary: tMain('main.fork.hostGone') } });
      }
      this.runningCodeReviews.clear();
      // 进程都没了就不存在「还在跑的一轮」：不清这一位，被推迟的配置重启会永远等不到下一次
      // run 前那次换代（applyPendingRestart 依赖它）。
      this.runActive = false;
      this.compacting = false;
      // host 一旦退出，未回执的面板请求已随进程终止，不能留在路由表里。
      for (const [id, pending] of pendingCommitMessages) {
        if (pending.agent === this) pendingCommitMessages.delete(id);
      }
      failReviews(this);
      failPendingForks(this, tMain('main.fork.hostGone'));
      // 预期内的退出全是**我们自己**发起的（stop / 切模型重启 / 被新一次 start 打断）：
      // 这时任务要么马上会被重新拉起（重启后紧接着的那条 send），要么调用方已经自己收敛了状态
      // （删任务 / 回滚 / 退出应用，见各自的 handler）。以前一律 failTask + 发 host_exit，会把
      // 「重启后正常接着跑」的那一轮误报成「运行失败 / Agent 进程已停止」—— 用户看到的就是莫名的失败。
      if (expected) {
        if (!this.taskId.startsWith('workspace:')) {
          pushRenderer('work:agent-event', { type: 'event', event: 'host_stopped', requestId: this.taskId, payload: { code } });
        }
        return;
      }
      this.receive({ type: 'event', event: 'host_exit', payload: { code } });
      recordCrash('agent-host-exit', `task ${this.taskId} · code ${code ?? 'null'}`);
      // 辅助 host 不属于任何任务，崩溃只让面板请求失败，不能弹出假任务失败。
      if (this.taskId.startsWith('workspace:')) return;
      // 真崩了：本任务的 run 不会再有 run_completed，就地收敛 + 自动重启一次。
      failTask(this.taskId, tMain('main.host.crashed', { code: code ?? 'null' }));
      const project = this.currentProject;
      if (project && this.crashStreak < LocalAgent.MAX_CRASH_STREAK) {
        this.crashStreak += 1;
        void this.start(project);
      }
    });
  }

  /** 当前 host 进程所在的工作目录 id（普通任务是 __scratch__），用于避免不必要的重启。 */
  get projectId(): string | null {
    return this.currentProject?.id ?? null;
  }

  /** 启动 host。返回是否真的起来了 —— 调用方据此决定要不要报错，绝不允许「没起来还往下走」。 */
  async start(project: Project): Promise<boolean> {
    if (this.stopped) return false;
    this.supportsComposerOptions = false;
    this.supportsComposerCatalog = false;
    this.currentProject = project;
    const { loaded, missing } = loadMocodeConfig(project.root);
    // host_log 的 message 是**给人看**的（已按当前语言本地化），渲染层要据此决定弹不弹 toast。
    // 拿中文关键词去匹配会在切成英文后失效，所以额外带一个稳定 code 让渲染层判定。
    if (loaded.length) {
      this.receive({
        type: 'event',
        event: 'host_log',
        payload: { code: 'config_loaded', message: `[MoCode] ${tMain('toast.configLoaded', { loaded: loaded.join(', ') })}` },
      });
    }
    if (missing.length) {
      this.receive({
        type: 'event',
        event: 'host_log',
        payload: { code: 'config_missing', message: `[MoCode] ${tMain('toast.configMissing', { missing: missing.join(', ') })}` },
      });
    }

    let spec;
    try {
      spec = resolveMocodeHostLaunchSpec();
    } catch (cause) {
      this.crashStreak = LocalAgent.MAX_CRASH_STREAK;
      this.fail(tMain('main.host.noEntry', { raw: cause instanceof Error ? cause.message : String(cause) }));
      return false;
    }
    this.receive({
      type: 'event',
      event: 'host_log',
      payload: {
        code: spec.usesElectronNode ? 'host_electron_node' : 'host_system_node',
        message: spec.usesElectronNode
          ? `[MoCode] ${tMain('main.host.electronNode')}`
          : `[MoCode] ${tMain('main.host.systemNode', { command: spec.command })}`,
      },
    });
    const starting = this.client.start(spec, {
      cwd: project.root,
      env: {
        ...process.env,
        NODE_NO_WARNINGS: '1',
        MOCODE_DESKTOP_CARDS: '1',
        // 让 host 的 browser 工具接管面板那个页面，而不是另开一个浏览器进程。
        ...(browserCdpUrl ? { MOCODE_BROWSER_CDP_URL: browserCdpUrl } : {}),
      },
    });
    this.starting = starting;
    let failure: string | null = null;
    try {
      await starting;
    } catch (cause) {
      failure = describeHostStartFailure(cause);
    } finally {
      if (this.starting === starting) this.starting = null;
    }
    // stop 可能与 readiness 同时发生；主动报废不能报错，也不能被后续 send 重启。
    if (this.stopped) return false;
    if (failure) {
      this.fail(failure);
      return false;
    }
    if (!this.client.isRunning) {
      // 并发第二次 start()（例如「预热还没起完，用户就发了指令」）会顶掉我们这次的生成号，
      // 让我们的 startChild 直接 return、一个进程都没起 —— 那不是失败，是别人接手了。
      // 不等它出结果，就会把「被接手」误报成「启动失败」，用户平白看到一个红色错误。
      const reported = this.errorSeq;
      if (this.starting) await this.starting.catch(() => undefined);
      if (this.client.isRunning) {
        this.lastStartError = null;
        return true;
      }
      // 后一次 start 自己已经报过这次失败，就不再重复弹一条。
      if (this.errorSeq === reported) this.fail(tMain('main.host.stoppedEarly'));
      return false;
    }
    this.lastStartError = null;
    return true;
  }

  /**
   * 「这一轮没法跑」的唯一出口：记下原因 + 带 requestId 报到渲染层。
   * 所有失败路径都必须走这里 —— 静默 return 会让界面永远停在「正在启动 agent」。
   */
  private fail(message: string): void {
    // stop() 可能发生在等待 Host 启动期间。主动停止后，迟到的失败不应写入会话。
    if (this.stopped) return;
    this.lastStartError = message;
    this.receive({ type: 'error', error: message });
  }

  async send(value: HostCommand): Promise<boolean> {
    // stop() 之后实例已报废:任何未送达的指令本来就不再需要送达(调用方正在拆这个任务),
    // 直接静默返回 —— 否则 client 换代会让在飞的 send 抛「was replaced」,炸出一条假故障 toast。
    if (this.stopped) return false;
    if (value.type === 'commit_message') this.quietStartup = false;
    // 配置变更后的第一次开跑:先换代 host，让新模型/新开关对这一轮就生效。
    // 推迟到此刻而不是切模型当下，正是为了不打断上一个还在跑的轮次。
    // runActive 仍为真 = 本条 run 只是接进当前轮的消息队列，不能在这里换代（会杀掉那一轮）。
    if ((value.type === 'run' || value.type === 'compact' || value.type === 'composer_catalog') && !this.isBusy) this.applyPendingRestart();
    // 先等正在进行的 restart 收尾:client.stop() 只发了 kill,子进程尚未退出时
    // isRunning 仍为 true,若直接发会落到正在死掉的旧进程上(切换模型后最易踩)。
    if (this.restarting) await this.restarting;
    if (this.stopped) return false;
    if (!this.client.isRunning) {
      const project = this.currentProject;
      if (!project) {
        this.fail(tMain('main.host.couldNotStart'));
        return false;
      }
      if (this.crashStreak >= LocalAgent.MAX_CRASH_STREAK) {
        this.fail(tMain('main.host.continuousCrash'));
        return false;
      }
      // 已经有一次 start 在飞（创建任务时的预热还没起完）→ **等它**，别再发一次：
      // 再发会让 AgentHostClient 顶掉生成号，把正在启动的那个 host 杀掉
      // —— 用户看到的就是莫名其妙的「Agent 进程已停止」，还白搭一次冷启动。
      if (this.starting) await this.starting.catch(() => undefined);
      if (this.stopped) return false;
      if (!this.client.isRunning) {
        const reportedErrors = this.errorSeq;
        await this.start(project);
        if (!this.client.isRunning) {
          // start() 报过的具体原因就不再重复弹；没报过（并发早退等）也必须兜底一条。
          if (this.errorSeq === reportedErrors) {
            this.fail(this.lastStartError ?? tMain('main.host.couldNotStart'));
          }
          return false;
        }
      }
    }
    if (this.starting) await this.starting.catch(() => undefined);
    if (this.stopped) return false;
    if (!this.client.isRunning) {
      this.fail(tMain('main.host.couldNotStart'));
      return false;
    }
    if (value.type === 'composer_catalog' && !this.supportsComposerCatalog) return false;
    // 旧 host 会忽略新增字段。只有明确支持时，才能在恢复后的会话执行计划或压缩。
    if (!this.supportsComposerOptions && (
      (value.type === 'run' && (value.mode === 'plan' || value.autoApprove))
      || (value.type === 'compact' && value.sessionId)
    )) {
      this.fail(tMain('main.host.composerOptionsUnsupported'));
      return false;
    }
    if (value.type === 'compact') this.compacting = true;
    try {
      await this.client.send(
        value.type === 'run' || (value.type === 'memory' && value.action === 'search')
          ? { ...value, memorySemantic: memoryEmbedding().enabled }
          : value,
      );
      this.crashStreak = 0;
      if (value.type === 'run') this.runActive = true;
      return true;
    } catch (cause) {
      // 与入口的 stopped 检查同理:stop() 与在飞的 send 竞态胜出时,client 换代抛
      // 「was replaced before the command could be sent」—— 这是主动报废,不该报给用户。
      if (this.stopped) return false;
      this.fail(tMain('main.host.sendFail', { raw: cause instanceof Error ? cause.message : String(cause) }));
      return false;
    }
  }

  /**
   * 让 host 复制一份会话（终端的 /fork 同一条能力：整个会话目录复制 + 内部引用改写），等回执拿新 id。
   * fork 不改 host 的当前会话，所以调用方可以继续用这个 host 跑别的活。
   */
  async forkSessionOnHost(sessionId: string): Promise<ForkResult> {
    const requestId = `fork-${randomUUID()}`;
    const result = new Promise<ForkResult>((resolve) => {
      const timer = setTimeout(() => {
        pendingForks.delete(requestId);
        resolve({ ok: false, message: tMain('main.fork.timeout') });
      }, FORK_TIMEOUT_MS);
      pendingForks.set(requestId, { agent: this, resolve, timer });
    });
    const command: HostCommand = { id: requestId, type: 'sessions', action: 'fork', sessionId };
    const sent = await this.send(command).catch(() => false);
    if (!sent) {
      const pending = pendingForks.get(requestId);
      if (pending) {
        pendingForks.delete(requestId);
        clearTimeout(pending.timer);
        pending.resolve({ ok: false, message: tMain('main.fork.failed') });
      }
    }
    return result;
  }

  /** host 现在是否活着（正在跑）。用于判断「停止」有没有必要发出去。 */
  get isRunning(): boolean {
    return this.client.isRunning;
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.currentProject = null;
    this.starting = null;
    for (const [id, pending] of pendingCommitMessages) {
      if (pending.agent === this) pendingCommitMessages.delete(id);
    }
    failReviews(this);
    failPendingForks(this, tMain('main.fork.hostGone'));
    return this.client.stop();
  }

  /** 实例是否已被 stop() 报废(ensureAgent 据此丢弃旧实例,绝不复用)。 */
  get isStopped(): boolean {
    return this.stopped;
  }

  /**
   * 停掉当前 host 但**保留 currentProject** —— 下次 send 会走 send() 里的
   * `!this.client.isRunning` 分支自动重启并读最新配置。
   * /model 切换后必须调它:host 子进程启动时就固化了 config 快照,
   * 不重启的话新选的模型不会生效(仍按旧模型发请求)。
   * 若 host 本来就没在跑,是空操作。
   */
  restart(): void {
    this.starting = null;
    this.crashStreak = 0;
    this.pendingRestart = false;
    this.runActive = false;
    const stopping = this.client.stop();
    this.restarting = stopping.catch(() => undefined);
    void this.restarting.finally(() => {
      if (this.restarting === stopping) this.restarting = null;
    });
  }

  /**
   * 把「按新配置重启」推迟到下一次 run 之前。
   * 正在跑的轮次必须用旧配置跑完 —— 就地重启会杀掉 host、打断这一轮。
   */
  deferRestart(): void {
    if (this.stopped) return;
    this.pendingRestart = true;
  }

  /** 消费推迟的重启：下一次 run 发出前换代，新 host 才会读到新 env/config。 */
  private applyPendingRestart(): void {
    if (!this.pendingRestart || this.hasBackgroundWork) return;
    this.restart();
  }

  /** 本实例是否有一轮在跑（切模型等配置变更要据此推迟重启）。 */
  get isBusy(): boolean {
    return this.runActive || this.compacting || [...pendingReviews.values()].some(pending => pending.agent === this);
  }

  private async respondToMemorySemantic(id: string, payload: HostEnvelope['payload']): Promise<void> {
    let hits: string[] = [];
    try {
      if (typeof payload?.query === 'string' && Array.isArray(payload.documents) &&
          typeof payload.budgetMs === 'number' && Number.isFinite(payload.budgetMs)) {
        const documents = payload.documents.slice(0, 1600).flatMap((doc: unknown) => {
          if (!doc || typeof doc !== 'object' || !('id' in doc) || !('text' in doc) ||
              typeof doc.id !== 'string' || doc.id.length > 300 || typeof doc.text !== 'string') return [];
          return [{ id: doc.id, text: doc.text.slice(0, 2000) }];
        });
        const budget = Math.max(50, Math.min(1800, payload.budgetMs - 40));
        hits = await memoryEmbedding().searchMemory(payload.query.slice(0, 600), documents, budget);
      }
    } catch {
      // 向量推理失败时，宿主仍会使用已算出的关键词结果。
    }
    await this.client.send({ type: 'memory_semantic_result', id, hits }).catch(() => {});
  }

  private receive(envelope: HostEnvelope): void {
    if (envelope.type === 'event' && (envelope.event === 'background_status' || envelope.event === 'background_review')) {
      if (this.stopped || agents.get(this.taskId) !== this) return;
      if (envelope.event === 'background_status') {
        const count = envelope.payload?.count;
        if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return;
        if (this.backgroundCount > 0 && count === 0) agentLastUsed.set(this.taskId, Date.now());
        this.backgroundCount = count;
      } else {
        const reviewId = envelope.payload?.taskId;
        if (typeof reviewId === 'string' && reviewId && !envelope.payload?.serverId) {
          if (!taskById(this.taskId)) return;
          if (envelope.payload?.status === 'running') this.runningCodeReviews.add(reviewId);
          else this.runningCodeReviews.delete(reviewId);
          agentLastUsed.set(this.taskId, Date.now());
          pushRenderer('work:agent-event', { ...envelope, requestId: this.taskId });
          return;
        }
        const { serverId, prompt, sessionId } = envelope.payload ?? {};
        const task = taskById(this.taskId);
        if (!task || !this.client.isRunning || task.executionMode === 'supervisor'
          || typeof sessionId !== 'string' || !sessionId || task.sessionId !== sessionId
          || typeof serverId !== 'string' || !serverId || this.backgroundReviews.has(serverId)
          || typeof prompt !== 'string' || !prompt.trim()) return;
        // 仅投递给产生事件的原宿主；不调用 handleAgentSend（会覆盖等待审批状态及手动发送选项）。
        this.backgroundReviews.add(serverId);
        this.reviewSending++;
        agentLastUsed.set(this.taskId, Date.now());
        const review = { type: 'run' as const, id: this.taskId, sessionId, prompt, backgroundReviewId: serverId,
          autoApprove: false, memorySemantic: memoryEmbedding().enabled };
        void this.client.send(review).then(() => {
          if (this.stopped || agents.get(this.taskId) !== this || taskById(this.taskId)?.sessionId !== sessionId) return;
          taskRecovery(this.taskId).user(prompt, []);
          broadcastUserPrompt(this.taskId, review, prompt, []);
        }).catch((cause) => {
          if (!this.stopped) recordCrash('background-review', `task ${this.taskId} · ${serverId} · ${String(cause)}`);
        }).finally(() => { this.reviewSending--; });
      }
      return;
    }
    // 包括取消后的迟到结果和错误，都不能进入聊天、任务恢复记录或普通面板事件流。
    if (envelope.requestId?.startsWith('inspector-review-') || envelope.event === 'review_report') {
      const id = envelope.requestId;
      if (id && pendingReviews.get(id)?.agent === this) {
        if (envelope.type === 'error') finishReview(id, { ok: false, message: envelope.error });
        else if (envelope.event === 'review_report') finishReview(id, envelope.payload ?? { ok: false });
      }
      return;
    }
    if (envelope.type === 'event') desktopActivity.receive(this, envelope.event, envelope.payload ?? {});
    if (envelope.event === 'memory_semantic_query') {
      if (envelope.requestId) void this.respondToMemorySemantic(envelope.requestId, envelope.payload);
      return;
    }
    if (envelope.event === 'runtime_ready') {
      this.supportsComposerOptions = envelope.payload?.supportsComposerOptions === true;
      this.supportsComposerCatalog = envelope.payload?.supportsComposerCatalog === true;
    }
    if (envelope.event === 'compact_done') this.compacting = false;
    if (envelope.event === 'run_started' && envelope.requestId === this.taskId) this.runActive = true;
    if (envelope.requestId && (envelope.type === 'error' || envelope.event === 'commit_message_report')) {
      pendingCommitMessages.delete(envelope.requestId);
    }
    // 「复制会话」的回执必须就地拦下 —— 它只是分叉流程的中间步，不是给用户看的事件。
    if (envelope.requestId && pendingForks.has(envelope.requestId)) {
      if (envelope.event === 'session_forked' || envelope.type === 'error') {
        const pending = pendingForks.get(envelope.requestId)!;
        pendingForks.delete(envelope.requestId);
        clearTimeout(pending.timer);
        const payload = (envelope.payload ?? {}) as { sessionId?: unknown };
        pending.resolve(envelope.type === 'error'
          ? { ok: false, message: envelope.error || tMain('main.fork.failed') }
          : { ok: true, sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : undefined });
        return;
      }
    }
    // 一轮的终态事件到达 = 这一轮跑完了，下次 run 前可以安全换代（见 applyPendingRestart）。
    // run_idle = host 那边本来就没有在跑的轮次（例如停止指令落到空转 host）。
    if (envelope.type === 'event'
      && (envelope.event === 'run_completed' || envelope.event === 'run_failed'
        || envelope.event === 'run_aborted' || envelope.event === 'run_idle')) {
      this.runActive = false;
    }
    if (envelope.type === 'error' && (envelope.requestId === undefined || envelope.requestId === this.taskId)) {
      // 这一轮压根没发出去 / host 报错：同样不再算「在跑」，否则切模型的推迟重启会永远等下去。
      this.runActive = false;
      this.compacting = false;
    }
    if (this.taskId.startsWith('workspace:')) {
      // 辅助 host 只给面板回执，不存在可失败的任务或恢复日志。
      if (envelope.type === 'error') {
        this.errorSeq += 1;
        if (!envelope.requestId) return;
      }
      if (this.quietStartup && !envelope.requestId) return;
      pushRenderer('work:agent-event', envelope);
      return;
    }
    if (envelope.type === 'event') updateTaskFromAgent(envelope);
    const attributed = envelope.requestId === this.taskId || envelope.requestId === undefined
      && (envelope.type === 'error' || envelope.event === 'host_exit');
    if (attributed && envelope.type === 'event' && envelope.event === 'run_completed') {
      const payload = (envelope.payload ?? {}) as Record<string, unknown>;
      const edited = Array.isArray(payload.editedFiles) ? payload.editedFiles : [];
      if (edited.length) {
        const changeSnapshotId = randomUUID();
        envelope = { ...envelope, payload: { ...payload, changeSnapshotId } };
        void announceChangedFiles(this.taskId, payload, changeSnapshotId);
      }
    }
    if (attributed) recordRecoveryEvent(this.taskId, envelope);
    // 新一轮开始后不采用新的磁盘统计，上一轮的文件清单已随完成事件保存。
    if (attributed && envelope.type === 'event' && envelope.event === 'run_started') {
      changedFilesSeq.set(this.taskId, (changedFilesSeq.get(this.taskId) ?? 0) + 1);
    }
    if (envelope.type === 'error') {
      this.errorSeq += 1;
      // 面板命令（requestId = panel-*）的失败不属于任何一次 run：交给面板自己显示，
      // 不能顺手把正在跑的任务判成 failed —— 用户只是点了一下用量统计。
      if (envelope.requestId !== undefined && envelope.requestId !== this.taskId) {
        pushRenderer('work:agent-event', envelope);
        return;
      }
      // host 起不来 / send 失败（尚未就绪、连续崩溃、管道断开等）也必须收敛任务，
      // 否则任务停在 running 等一个永远不会来的 run_completed。
      failTask(this.taskId, envelope.error || tMain('main.host.commFailed'));
      // 一律补上 requestId(= 任务 id)：渲染层据此把失败归到正确的那条会话，
      // 而不是靠「当前正在看哪个任务」猜（切过任务就张冠李戴）。
      const attributed = { ...envelope, requestId: envelope.requestId ?? this.taskId };
      pushRenderer('work:agent-event', attributed);
      return;
    }
    pushRenderer('work:agent-event', envelope);
  }
}

/**
 * Windows 原生窗口按钮区（最小化/最大化/关闭）的底色：**透明**。
 *
 * 为什么不让主进程上色：那块区域是 Electron 的 titleBarOverlay，画在网页内容之上，
 * 只能吃一个十六进制值；而标题栏真实颜色来自 CSS `.titlebar` 的 `--surface-app`，
 * 那是带 accent 色相的 oklch token —— 深浅两套 × 6 套主题色 = 12 个值，还会随主题色切换变。
 * 写死 hex 永远追不上：浅色下 #f7f8f7 恰好接近 token 看不出问题，深色下 #202225 与
 * 标题栏 #080c09 差一整档，右端明显两块色（用户反馈即此）。
 * 传透明后该区域渗出网页自身的像素，按钮底色与 `.titlebar` 天然同色，无需任何同步。
 * 实测（Electron 43 / Windows）：透明时按钮区取样 = 标题栏取样；symbolColor 仍可独立设置。
 */
const TRANSPARENT_OVERLAY = '#00000000';

/**
 * 把窗口收进它当前所在显示器的工作区（算法见 window-fit.ts）。
 *
 * 为什么必须做：Windows 跨显示器拖动时**保留窗口原尺寸**。把高 1067px 的窗口拖到
 * 工作区只有 960px 的屏上，窗口就比自己所在的屏还高；而输入卡按设计贴在窗口底边
 * （.workspace 是 flex column，.composer-area 是最后一项），整块输入框于是被推出屏幕外——
 * 用户看到的就是「看不到输入框」，而且窗沿已顶到屏幕顶，拖也救不回来。渲染层无从修：
 * 它只是忠实按窗口尺寸排版（实测 innerHeight=1060 vs availHeight=960）。
 *
 * 没溢出就什么都不做：用户的尺寸/位置偏好必须保住，而且我们的 setBounds 会再触发
 * resize，无限改窗口会和用户拖拽打架。
 */
function fitWindowToDisplay(win: BrowserWindow): void {
  if (win.isDestroyed() || win.isMinimized() || win.isMaximized() || win.isFullScreen()) return;
  const bounds = win.getBounds();
  // getDisplayMatching 按重叠面积最大的屏算：窗口跨两屏时跟着它主要所在的那块走。
  const fitted = clampToWorkArea(bounds, screen.getDisplayMatching(bounds).workArea);
  if (fitted) win.setBounds(fitted);
}

/**
 * 主窗口的右键菜单。
 *
 * 为什么必须有：Electron 默认**不弹任何菜单**（浏览器原生菜单不属于 web 内容），
 * 于是用户拖选一段回答后右键是彻底没反应 —— 只能去找每条消息右上角那个「复制内容」按钮，
 * 而它复制的是整段、不是选区。
 *
 * 「弹哪些项」的决策在 context-menu.ts（纯函数、有单测），这里只做 Electron 侧的翻译。
 * 无可用项时按 contextMenuPlan 返回空数组 → 不弹，否则满屏右键都弹一个「全选」会让人以为点错了。
 *
 * 注意与渲染层的分工：xterm 终端面板自己 `preventDefault` 了 contextmenu（它有选区复制/
 * 无选区粘贴的专用语义），实测渲染层 preventDefault 后主进程这个事件**不会触发**，
 * 所以两者不会同时弹菜单。
 */
function installContextMenu(win: BrowserWindow): void {
  win.webContents.on('context-menu', (_event, params) => {
    const selection = params.selectionText;
    const plan = contextMenuPlan({
      isEditable: params.isEditable,
      selectionText: selection,
      editFlags: {
        canCut: params.editFlags.canCut,
        canCopy: params.editFlags.canCopy,
        canPaste: params.editFlags.canPaste,
        canSelectAll: params.editFlags.canSelectAll,
      },
    });
    if (!plan.length) return;
    const contents = win.webContents;
    const items: MenuItemConstructorOptions[] = plan.map((entry) => {
      if (entry.id === 'separator') return { type: 'separator' };
      if (entry.id === 'cut') return { label: tMain('menu.cut'), enabled: !entry.disabled, click: () => contents.cut() };
      if (entry.id === 'paste') return { label: tMain('menu.paste'), enabled: !entry.disabled, click: () => contents.paste() };
      if (entry.id === 'selectAll') return { label: tMain('menu.selectAll'), enabled: !entry.disabled, click: () => contents.selectAll() };
      // 只读文字的复制走主进程 clipboard：webContents.copy() 依赖焦点元素，
      // 而用户此刻的焦点可能还在输入框上，显式写剪贴板才不会复制错东西。
      return {
        label: tMain('menu.copy'),
        enabled: !entry.disabled,
        click: () => (params.isEditable ? contents.copy() : clipboard.writeText(selection)),
      };
    });
    Menu.buildFromTemplate(items).popup({ window: win });
  });
}

function createWindow(): void {
  // 窗口底色仍需跟随系统明暗：createWindow 到首帧渲染之间的空白期用的是它。
  const systemDark = nativeTheme.shouldUseDarkColors;
  const win32 = process.platform === 'win32';
  windowRef = new BrowserWindow({
    width: 1280, height: 820, minWidth: 980, minHeight: 620, title: app.name, backgroundColor: systemDark ? '#1b1c1f' : '#ffffff', autoHideMenuBar: true,
    ...(existsSync(appIconPath) ? { icon: appIconPath } : {}),
    ...(win32 ? {
      // 保留原生窗口表面，让 Windows 绘制圆角与系统阴影。
      titleBarStyle: 'hidden' as const,
      // 37 = titlebar 38px 减去 1px 底边线：overlay 若盖满 38，按钮区那段就缺少
      // .titlebar 的 border-bottom，肉眼可见一条断口。
      titleBarOverlay: { color: TRANSPARENT_OVERLAY, symbolColor: systemDark ? '#f5f5f5' : '#202124', height: 37 },
      // 保留系统阴影和拖边缩放。原生边框在浅色背景上可能显出白边。
      thickFrame: true,
    } : {}),
    webPreferences: { preload: path.join(__dirname, 'renderer', 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  windowRef.setMenuBarVisibility(false);
  // file:// 窗口必须显式放行 media（语音输入）和 clipboard-sanitized-write（复制按钮）。
  // 后者只允许用户主动写入系统剪贴板，不开放 clipboard-read；其它权限仍一律拒绝。
  const session = windowRef.webContents.session;
  const allowedPermissions = new Set(['media', 'clipboard-sanitized-write']);
  session.setPermissionRequestHandler((_contents, permission, callback) => {
    callback(allowedPermissions.has(permission));
  });
  session.setPermissionCheckHandler((_contents, permission) => allowedPermissions.has(permission));
  // 面板里的站点是任意网页：一律拒绝它的权限请求（定位/通知/摄像头等），
  // 免得 agent 打开一个页面就顺带获得系统级能力。各个分区在 BrowserHost 建视图时还会装一次。
  denyPanelPermissions(state.selectedProjectId);
  installContextMenu(windowRef);
  // Chromium 提交导航时会恢复已保存的页面缩放。主界面按 100% 布局，才能与原生控件的坐标对齐。
  const contents = windowRef.webContents;
  contents.on('did-navigate', () => {
    if (contents.getZoomFactor() !== 1) contents.setZoomFactor(1);
  });
  /*
   * 渲染进程的死亡与卡死必须被看见、并且能自愈。
   *
   * 之前这三类事件一条都没挂：渲染进程被 OOM 掉之后用户看到的是「窗口自己关了」，
   * 主线程被长任务占住时是「点哪都没反应」—— 两种都只表现为「应用掉线了」，而我们这边
   * 连一行日志都没有。现在：记录现场 → 必要时自动 reload（渲染层启动会自己 getState，
   * 回到上次选中的任务）。60s 内只重载一次，避免崩溃循环把应用刷成白屏。
   */
  let lastRendererReloadAt = 0;
  const reloadRenderer = (kind: string): void => {
    if (Date.now() - lastRendererReloadAt < 60_000) return;
    if (!windowRef || windowRef.isDestroyed()) return;
    lastRendererReloadAt = Date.now();
    recordCrash(kind, '自动重载渲染进程');
    windowRef.webContents.reload();
  };
  contents.on('render-process-gone', (_event, details) => {
    recordCrash('renderer-gone', `reason=${details.reason} exitCode=${details.exitCode}`);
    reloadRenderer('renderer-gone-reload');
  });
  // 无响应 = 渲染主线程被同步长任务占住（超大 innerHTML / 长循环）。15s 还不回来说明它
  // 自己好不了了，直接重载是唯一能让用户继续干活的办法。
  let rendererHung = false;
  contents.on('unresponsive', () => {
    rendererHung = true;
    recordCrash('renderer-unresponsive', '渲染进程主线程无响应');
    setTimeout(() => {
      if (!rendererHung) return;
      reloadRenderer('renderer-unresponsive-reload');
    }, 15_000);
  });
  contents.on('responsive', () => { rendererHung = false; });
  void windowRef.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // 窗口关掉立刻清掉引用,免得 agent 后续 stdout 还往里塞 → "Object has been destroyed"。
  windowRef.on('closed', () => { windowRef = null; activityBar?.destroy(); });

  // 跨显示器自适应（见 fitWindowToDisplay 注释）。
  // move / resize 在拖动与缩放过程中会连发几十次，必须防抖：只在手势结束、尺寸稳定后
  // 收一次，否则窗口会在用户手指下不断被改尺寸。
  // 必须用 move/resize 而不是 moved/resized：后者只在 WM_EXITSIZEMOVE（用户松手）时触发，
  // 程序化改窗口（Snap、其它工具、本函数的 setBounds）一次都不会走到，实测漏事件。
  const win = windowRef;
  win.webContents.on('did-finish-load', () => syncWindowSurface());
  win.on('closed', () => desktopPet.setEnabled(false));
  desktopPet.setCharacter(readSettings().petCharacter);
  desktopPet.setEnabled(readSettings().desktopPet);
  desktopPet.update(state.tasks);
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  const settle = (): void => {
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => { if (!win.isDestroyed()) fitWindowToDisplay(win); }, 180);
  };
  win.on('move', settle);
  win.on('resize', settle);
  // 系统侧变化（改缩放 / 拔插显示器 / 任务栏位置变了）也会让窗口溢出 —— 那时没有窗口事件。
  const onDisplaysChanged = (): void => { if (!win.isDestroyed()) fitWindowToDisplay(win); };
  screen.on('display-metrics-changed', onDisplaysChanged);
  screen.on('display-added', onDisplaysChanged);
  screen.on('display-removed', onDisplaysChanged);
  win.on('closed', () => {
    if (settleTimer) clearTimeout(settleTimer);
    screen.removeListener('display-metrics-changed', onDisplaysChanged);
    screen.removeListener('display-added', onDisplaysChanged);
    screen.removeListener('display-removed', onDisplaysChanged);
  });
}

/** 同步原生窗口表面颜色；壁纸仍由渲染层内容绘制。 */
function syncWindowSurface(): void {
  const win = windowRef;
  if (!win || win.isDestroyed()) return;
  const isDark = nativeTheme.shouldUseDarkColors;
  win.setBackgroundColor(isDark ? '#1b1c1f' : '#ffffff');
}

/** 让窗口原生背景和 Windows 控制按钮的符号色跟随应用主题。
 *
 *  overlay 的**底色恒为透明**（见 TRANSPARENT_OVERLAY）：底色由 CSS `.titlebar` 决定，
 *  主进程只负责按钮符号（— □ ✕）的深浅，否则深色主题下会得到一组看不见的深色符号。 */
function applyThemeBackground(theme: 'light' | 'dark' | 'system'): void {
  nativeTheme.themeSource = theme;
  const isDark = theme === 'system' ? nativeTheme.shouldUseDarkColors : theme === 'dark';
  // 原生窗口表面跟随主题；壁纸和半透明面板仍由渲染层绘制。
  if (windowRef && !windowRef.isDestroyed()) windowRef.setBackgroundColor(isDark ? '#1b1c1f' : '#ffffff');
  if (process.platform === 'win32' && windowRef && !windowRef.isDestroyed()) {
    windowRef.setTitleBarOverlay({
      color: TRANSPARENT_OVERLAY,
      symbolColor: isDark ? '#f5f5f5' : '#202124',
      // 37 = titlebar 38px - 1px CSS 底边线：overlay 若盖满 38，按钮区那段就没有
      // .titlebar 的 border-bottom，肉眼可见一条断口。
      height: 37,
    });
  }
}

/* ── 壁纸（图片背景）────────────────────────────────────────
 * 渲染层跑在 file:// + contextIsolation 下：既没有 fs，也不能把绝对路径塞进 <img src>，
 * 所以「选图 / 读图 / 清图」三件事全在主进程做，只把 dataURL 交给渲染层。
 * 导入时用 nativeImage 等比缩到最长边 2560 并存成 JPEG：4K PNG 原图动辄 10MB+，
 * 每次启动都编码一遍再塞给 renderer 是纯启动开销；落盘后同一进程内再读走缓存。 */
const WALLPAPER_MAX_EDGE = 2560;
const WALLPAPER_MAX_SOURCE_BYTES = 48 * 1024 * 1024;
/** nativeImage.createFromPath 只可靠支持 PNG/JPEG，WebP 不在这里做承诺（见设置里的提示文案）。 */
const WALLPAPER_EXTENSIONS = ['png', 'jpg', 'jpeg'];

function wallpaperFile(): string { return path.join(app.getPath('userData'), 'wallpaper.jpg'); }
let wallpaperDataUrlCache: string | null = null;

function readWallpaperDataUrl(): string | null {
  if (wallpaperDataUrlCache) return wallpaperDataUrlCache;
  try {
    const data = readFileSync(wallpaperFile());
    if (!data.byteLength) return null;
    wallpaperDataUrlCache = `data:image/jpeg;base64,${data.toString('base64')}`;
    return wallpaperDataUrlCache;
  } catch { return null; }
}

function importWallpaper(sourcePath: string): { ok: boolean; message?: string; dataUrl?: string } {
  let size = 0;
  try { size = statSync(sourcePath).size; } catch { return { ok: false, message: tMain('main.wallpaper.readFailed') }; }
  if (size > WALLPAPER_MAX_SOURCE_BYTES) return { ok: false, message: tMain('main.wallpaper.tooLarge') };
  const image = nativeImage.createFromPath(sourcePath);
  if (image.isEmpty()) return { ok: false, message: tMain('main.wallpaper.unsupported') };
  const { width, height } = image.getSize();
  const longest = Math.max(width, height);
  // 只缩不放：小图放大只会糊，cover 在 CSS 里已经处理拉伸。
  const sized = longest > WALLPAPER_MAX_EDGE
    ? image.resize(width >= height ? { width: WALLPAPER_MAX_EDGE, quality: 'good' } : { height: WALLPAPER_MAX_EDGE, quality: 'good' })
    : image;
  const jpeg = sized.toJPEG(88);
  try {
    mkdirSync(app.getPath('userData'), { recursive: true });
    writeFileSync(wallpaperFile(), jpeg);
  } catch { return { ok: false, message: tMain('main.wallpaper.writeFailed') }; }
  wallpaperDataUrlCache = `data:image/jpeg;base64,${jpeg.toString('base64')}`;
  return { ok: true, dataUrl: wallpaperDataUrlCache };
}

/**
 * 打开任务时要回给渲染层的那份「现场」：任务记录 + 会话历史 + 恢复日志快照。
 *
 * 必须 async：readRecovery 要读整份 JSONL（真机实测 32MB = 240ms），同步读会把 Electron
 * 主线程钉死，期间点击 / 输入 / 切会话全部排队 —— 用户看到的就是「agent 在跑的时候点哪都卡」。
 * renderer 那边本来就在 await invoke，改成异步对它没有任何 API 变化。
 */
async function currentTaskWorkspace(task: TaskRecord): Promise<Record<string, unknown>> {
  const project = workspaceForTask(task);
  const running = task.status === 'running' || task.status === 'waiting';
  // 日志本身无法区分“正在执行”与“进程已消失”；只有主进程知道任务是否仍活着。
  const recovery = await readRecoveryAsync(recoveryRoot(), task.id, running);
  if (recovery) {
    recovery.running = running;
    recovery.interrupted = !running && (recovery.interrupted === true || task.lastError === STALE_RUN_MARKER);
  }
  return { task, history: project ? sessionHistory(project, task.sessionId) : [], recovery };
}

interface FileRollback { token: string; paths: string[]; skipped: string[]; reverted: string[]; partial: boolean }
function fileRollback(root: string, id: string, prompts: string[], index: number, token?: string, paths?: string[]) {
  return new Promise<FileRollback>((resolve, reject) => {
    const spec = resolveMocodeHostLaunchSpec();
    const child = execFile(spec.command, [...spec.args, '--desktop-rollback'], {
      cwd: root, env: { ...process.env, ...spec.env }, windowsHide: true, timeout: 30000, maxBuffer: 8388608,
    }, (error, stdout) => {
      if (error) return reject(error);
      try { resolve(JSON.parse(stdout)); } catch (cause) { reject(cause); }
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify({ id, prompts, index, token, paths }));
  });
}

/**
 * 任务级 agent 实例：懒创建,创建即预热 host（异步,不阻塞 IPC 返回）。
 * 每个任务独享一个 host 子进程 —— 并行任务互不抢 cwd / 会话。
 *
 * **任何要用到 agent 的地方都必须走这里**（尤其是 agent-send）：
 * agents 表是进程内内存，应用重启后只剩任务记录、没有 agent 实例；
 * 早先只靠 create-task 建实例，于是「重启后打开旧任务 → 直接发指令」会查不到实例，
 * 指令被静默丢掉 —— 界面就一直停在「正在启动 agent」。
 */
function ensureAgent(task: TaskRecord, quietStartup = false): LocalAgent {
  const workspace = workspaceForTask(task);
  agentLastUsed.set(task.id, Date.now());
  const existing = agents.get(task.id);
  // 被 stop() 报废的实例(回滚 / 删任务 / 退出)直接丢弃 —— stopped 是单向闸门,
  // 它的 send() 会静默吞掉一切指令,复用它等于让这个任务永远哑掉。
  if (existing?.isStopped) agents.delete(task.id);
  const current = agents.get(task.id);
  if (current) {
    // start 失败等场景下实例还在表里但没有 cwd:就地重新绑定,
    // 否则下一次 send 会以「还没起来」失败。
    if (!current.projectId && workspace) void current.start(workspace);
    return current;
  }
  const agent = new LocalAgent(task.id, quietStartup);
  agents.set(task.id, agent);
  if (workspace) void agent.start(workspace);
  return agent;
}

/**
 * 执行方式为 Super Agent 的任务实例：懒创建、创建即预热宿主。
 *
 * 与 `ensureAgent` 的分工是**任务记录**而不是调用点：同一个任务只会有一条路径，
 * 否则同一个任务会同时挂两个子进程，事件也分不清归谁。
 */
function ensureSupervisorAgent(task: TaskRecord, quietStartup = false): SupervisorAgent {
  const workspace = workspaceForTask(task);
  agentLastUsed.set(task.id, Date.now());
  const existing = superAgents.get(task.id);
  if (existing?.isStopped) superAgents.delete(task.id);
  const current = superAgents.get(task.id);
  if (current) {
    if (!current.projectId && workspace) void current.start(workspace);
    return current;
  }
  const created = new SupervisorAgent({
    taskId: task.id,
    emit: (envelope) => {
      // Super Agent 的正文与工具事件和单 Agent 同形，走同一个通道；
      // 恢复日志也照旧写，切走再回来会话仍然完整。
      recordRecoveryEvent(task.id, envelope as RecoveryEnvelope);
      pushRenderer('work:agent-event', envelope);
    },
    pushPanel: (panel) => {
      supervisorPanels.set(task.id, panel);
      if (state?.selectedTaskId === task.id) pushRenderer('work:supervisor-state', panel);
    },
    env: () => ({
      ...process.env,
      NODE_NO_WARNINGS: '1',
      MOCODE_DESKTOP_CARDS: '1',
      ...(browserCdpUrl ? { MOCODE_BROWSER_CDP_URL: browserCdpUrl } : {}),
    }),
    patchTask: (patch) => {
      const record = taskById(task.id);
      if (!record) return;
      let changed = false;
      if (patch.status && record.status !== patch.status) {
        // 已经合入/失败的任务不再被投影改回 running：那是旧快照的迟到回调。
        const terminal = record.status === 'completed' || record.status === 'cancelled';
        if (!(terminal && patch.status === 'running')) {
          record.status = patch.status;
          changed = true;
          if (patch.status === 'running') record.lastError = undefined;
          // Super Agent 的终态由 Run 投影写入，不走 run_completed 分支，排序键在这里推进。
          if (patch.status === 'completed' || patch.status === 'failed' || patch.status === 'cancelled') markTaskActivity(record);
        }
      }
      if (patch.runId && record.runId !== patch.runId) {
        record.runId = patch.runId;
        changed = true;
      }
      if (!changed) return;
      saveState();
      broadcastState();
    },
    notifyAttention: (detail) => {
      const record = taskById(task.id);
      if (record) notifyNeedsAttention(record, detail);
    },
    fail: (message) => reportTaskError(task.id, message),
  });
  superAgents.set(task.id, created);
  if (workspace && !quietStartup) void created.start(workspace);
  return created;
}

/**
 * Super Agent 任务的指令分发。返回 true 表示已处理（调用方不再走单 Agent 路径）。
 *
 * 这里只做 App 层的路由与状态收敛；真正的命令语义在宿主里。
 */
function handleSupervisorCommand(task: TaskRecord, value: Record<string, unknown>): boolean {
  const id = task.id;
  const type = typeof value.type === 'string' ? value.type : '';
  // 首次发送即固定执行方式：两套 Host 不共享会话历史，交替续写会让上下文错位。
  if (task.executionMode !== 'supervisor') {
    task.executionMode = 'supervisor';
    saveState();
    broadcastState();
  }
  if (type === 'user_message') {
    task.updatedAt = new Date().toISOString();
    saveState();
    broadcastState();
    return true;
  }
  if (type === 'run') {
    const prompt = typeof value.prompt === 'string' ? value.prompt : '';
    if (!prompt.trim()) return true;
    const attachments = Array.isArray(value.attachments)
      ? value.attachments.filter(
          (item): item is RecoveryAttachment =>
            !!item && typeof item.name === 'string' && (typeof item.dataUrl === 'string' || typeof item.text === 'string'),
        )
      : [];
    taskRecovery(id).user(prompt, attachments);
    broadcastUserPrompt(id, value, prompt, attachments);
    task.status = 'running';
    task.lastError = undefined;
    saveState();
    broadcastState();
  }
  if (type === 'cancel' && !superAgents.has(id)) {
    // 没有实例 = 没有在跑的总控回合：收敛成已停止，但**不动 Run**（Worker 可能还在跑）。
    task.status = 'cancelled';
    markTaskActivity(task);
    saveState();
    broadcastState();
    const aborted = { type: 'event', event: 'run_aborted', requestId: id, payload: {} };
    recordRecoveryEvent(id, aborted);
    pushRenderer('work:agent-event', aborted);
    return true;
  }
  const supervisor = superAgents.get(id) ?? ensureSupervisorAgent(task);
  const { executionMode: _mode, ...rest } = value;
  void supervisor.send({ ...rest, id }).then((ok) => {
    if (ok) return;
    // 不认识的命令（面板类）在 Super Agent 下没有落点：给一条明确的提示，别静默吞掉。
    if (type !== 'drop_next_turn') reportTaskError(id, `Super Agent 不支持该操作：${type || '(unknown)'}`);
  });
  return true;
}

/**
 * 没有任务时，源代码管理仍可使用当前空间。辅助 host 以工作空间为键，
 * 只处理独立面板请求，没有用户任务记录，也不会创建或写入任何会话。
 */
function ensureProjectAgent(project: Project, quietStartup = false): LocalAgent {
  const key = `workspace:${project.id}`;
  const existing = agents.get(key);
  if (existing && !existing.isStopped) return existing;
  return ensureAgent({ id: key, projectId: project.id, title: '', status: 'queued', createdAt: '', updatedAt: '', changedFiles: [] }, quietStartup);
}

/** 取消仅命中已经登记的面板请求，绝不能把目标 id 当成任务 id 转发。 */
function cancelPendingCommitMessage(targetId: string): void {
  const pending = pendingCommitMessages.get(targetId);
  if (!pending) return;
  pendingCommitMessages.delete(targetId);
  const agent = pending.agent;
  if (!agent || agent.isStopped) return;
  const command = { id: `${targetId}-cancel-host`, type: 'cancel_commit_message', targetId } as HostCommand;
  if (pending.sent) {
    // 等原命令送达后再取消，避免两次懒启动互相顶掉 host 世代。
    void pending.sent.then((sent) => sent && !agent.isStopped ? agent.send(command) : false).catch(() => false);
  } else if (agent.isRunning) {
    void agent.send(command);
  }
}

/** Git 工作空间只从已登记的任务 / 项目解析，renderer 不能传任意目录。 */
function gitWorkspace(payload: unknown): Project | null {
  const input = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  if (input.taskId !== undefined && typeof input.taskId !== 'string') return null;
  if (input.projectId !== undefined && typeof input.projectId !== 'string') return null;
  if (typeof input.taskId === 'string' && input.taskId) {
    const task = taskById(input.taskId);
    const project = task ? workspaceForTask(task) : undefined;
    // 任务换绑空间后，旧面板请求也不能落到新空间。
    return project && (input.projectId === undefined || project.id === input.projectId) ? project : null;
  }
  // 无任务请求固定到点击时的空间，不跟随 IPC 到达时的全局选择漂移。
  if (typeof input.projectId === 'string') return state.projects.find((item) => item.id === input.projectId) ?? null;
  return selectedProject() ?? null;
}

/**
 * 解析一次 SCM 请求的目标仓库：`repoRoot` 缺省是工作空间自身，显式给出时必须是
 * 工作空间/主仓库之内的真实仓库（见 validateRepoRoot），渲染层不能借此操作任意目录。
 */
async function repoFor(project: Project, payload: unknown): Promise<string | null> {
  const input = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  if (input.repoRoot !== undefined && typeof input.repoRoot !== 'string') return null;
  const requested = typeof input.repoRoot === 'string' && input.repoRoot ? input.repoRoot : project.root;
  return validateRepoRoot(project.root, requested);
}

/**
 * 「改动」「检查」两个面板的目标：**必须**是一个任务，而不是单纯的工作空间。
 *
 * 与 gitWorkspace 的区别就在这里：那两个面板回答的是「这个任务的 agent 干了什么」和
 * 「这个任务的工作区该跑哪些校验」，没有任务就没有主语。没有任务时返回 null，
 * 由调用方给出可读的空态，而不是退回到全局选中的空间去猜。
 */
function taskWorkspaceTarget(payload: unknown): { task: TaskRecord; project: Project } | null {
  const input = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
  const taskId = typeof input.taskId === 'string' && input.taskId ? input.taskId : state.selectedTaskId;
  const task = taskById(taskId);
  if (!task) return null;
  const project = workspaceForTask(task);
  return project ? { task, project } : null;
}

/**
 * 把一个「相对或绝对」的路径解析成磁盘上真实存在的绝对路径，找不到返回 ''。
 *
 * 为什么要按顺序试多个根：同一份相对路径在不同面板里有不同的基准 —— 文件树/预览是相对
 * **选中空间**的根，改动面板与 agent 的产物是相对**正在看的那个任务**的工作区，而用户从别处
 * 粘来的相对路径可能落在任何一个已登记的空间里。以前只试「当前任务工作区」，于是「看着 A
 * 空间的任务、去树里右键 B 空间的同名文件」会解析到错误的仓库并报「找不到文件」。
 *
 * 顺序即优先级：显式 base（渲染层知道自己在哪个根下渲染，最准）→ 当前任务工作区 →
 * 选中空间 → 其余空间 → scratch。全都不存在才返回 ''，由调用方给出可读的失败文案。
 */
function resolveExistingPath(input: unknown, base?: unknown): string {
  if (typeof input !== 'string' || !input.trim()) return '';
  const raw = input.trim();
  if (path.isAbsolute(raw)) return existsSync(raw) ? raw : '';
  const roots: string[] = [];
  const push = (dir: string | undefined): void => { if (dir && !roots.includes(dir)) roots.push(dir); };
  if (typeof base === 'string' && base) push(path.resolve(base));
  push(taskWorkspaceTarget(undefined)?.project.root);
  push(selectedProject()?.root);
  for (const project of state.projects) push(project.root);
  for (const root of roots) {
    const candidate = path.resolve(root, raw);
    if (existsSync(candidate)) return candidate;
  }
  // 直接拼接全部落空：agent 常按**子包目录**写路径（在 packages/work-app 里跑 electron-builder，
  // 回复里就成了 `release/MoCode-1.1.0-setup.exe`），而工作区根是仓库根，拼出来必然不存在。
  // 这时按「路径后缀」在根下的浅层子目录里找一遍——用户点一下就能定位，不必自己去猜是哪个子包。
  return findByPathSuffix(roots, raw);
}

/** 后缀搜索的搜索上限：只在用户点击路径时跑一次，所以宁可有界，不要扫完整棵仓库。 */
const SUFFIX_SEARCH_MAX_DEPTH = 3;
const SUFFIX_SEARCH_MAX_DIRS = 4000;
/** 这些目录既不可能放产物、又恰恰是深度最大的一层，直接跳过。 */
const SUFFIX_SEARCH_SKIP = new Set([
  'node_modules', 'dist', 'dist-tests', 'dist-preload-tmp', 'out', 'build', 'release', 'target',
  '.git', '.mocode', '.venv', 'venv', '__pycache__', 'coverage', '.next', '.turbo', 'vendor',
]);

/**
 * 把一条相对路径当成「某个子目录下的路径」来解析：BFS 每个根往下三层，拼一下看存不存在。
 *
 * 为什么不做全盘模糊搜索：能找到就够用，而全盘搜在 monorepo 上会是秒级卡顿；
 * 为什么按层序遍历（BFS）：同一文件名在多个子包里都有时，浅层那个才是用户刚看过的产物。
 * 只接受两段以上的路径：单段（`x.md`）会在每个子包里命中，那不是「解析」而是瞎猜。
 */
function findByPathSuffix(roots: readonly string[], raw: string): string {
  const segments = raw.replace(/\\/g, '/').split('/').filter((part) => part && part !== '.' && part !== '..');
  if (segments.length < 2) return '';
  let budget = SUFFIX_SEARCH_MAX_DIRS;
  for (const root of roots) {
    const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
    while (queue.length) {
      const current = queue.shift()!;
      // 根自身已经在上面的直接拼接里试过，从一层子目录开始拼。
      if (current.depth > 0 && existsSync(path.join(current.dir, ...segments))) return path.join(current.dir, ...segments);
      if (current.depth >= SUFFIX_SEARCH_MAX_DEPTH) continue;
      let entries: ReturnType<typeof readdirSync>;
      try { entries = readdirSync(current.dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries as Array<{ name: string; isDirectory(): boolean }>) {
        if (--budget < 0) return '';
        if (!entry.isDirectory() || entry.name.startsWith('.') || SUFFIX_SEARCH_SKIP.has(entry.name)) continue;
        queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 });
      }
    }
  }
  return '';
}

/** 判定包管理器用的锁文件（顺序无关：packageManagerFor 自己决定优先级）。 */
const CHECK_LOCKFILES = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'package-lock.json'] as const;

/** 把一条「无法执行」的失败送回渲染层（带任务 id，渲染层能归到正确的会话上）。 */
function reportTaskError(taskId: string, message: string): void {
  pushRenderer('work:agent-event', { type: 'error', requestId: taskId, error: message });
}

/**
 * 归一化到可直接展示的 `host`。写预设时 baseURL 可能不带协议（如 `api.deepseek.com/v1`），
 * 所以先补 https:// 再解析；仍然解析失败就退化成截掉路径的原始串，绝不返回空。
 */
function maskUrl(raw: string): string {
  if (!raw) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const url = new URL(withScheme);
    return url.host || '';
  } catch {
    return raw.split('/')[0] ?? '';
  }
}

/**
 * 提供商键：把 host 里的 `www.` / `api.` 这类常见前缀剥掉，让
 * `api.deepseek.com`、`www.deepseek.com`、`platform.deepseek.com` 归到同一个提供商。
 * 用作 renderer 分组的 key（同 key 必同组，不会出现同一家被拆成两栏）。
 */
function providerHostOf(raw: string): string {
  const host = maskUrl(raw).toLowerCase();
  if (!host) return '';
  // 去掉端口再当分组键：同一台机器上不同端口的自建网关仍算同一家提供商。
  const parts = (host.split(':')[0] ?? '').split('.');
  while (parts.length > 2 && /^(www|api|platform|open|gateway)$/.test(parts[0]!)) parts.shift();
  return parts.join('.');
}

/**
 * 统一指令入口：桌面渲染层与手机网页端共用（run/cancel/approval/排队/撤回）。
 * 从 ipcMain.on('work:agent-send') 原样抽出，语义不变。
 */
async function handleAgentSend(value: Record<string, unknown>, fromCapsule = false): Promise<void> {
  if (!fromCapsule && value.capsuleVoice) value = { ...value, capsuleVoice: false };
  const id = typeof value.id === 'string' ? value.id : randomUUID();
  const task = taskById(id);
  if (!task) { reportTaskError(id, tMain('main.task.notExist')); return; }
  // 运行中切换自动批准：只转发给已在跑的单会话 host（没有实例就等下一次 run 带上新偏好）。
  // 命令 id 用合成值，避免 host 报错被归到任务 id 上。
  if (value.type === 'set_auto_approve') {
    const live = agents.get(id);
    if (!live) return;
    void live.send({ id: `set-auto-approve-${randomUUID()}`, type: 'set_auto_approve', autoApprove: value.autoApprove === true } as HostCommand);
    return;
  }
  // Super Agent 任务走自己的实例。识别依据是任务记录，不是客户端临时传的字段。
  const wantsSupervisor = task.executionMode === 'supervisor' || value.executionMode === 'supervisor';
  if (wantsSupervisor && !handleSupervisorCommand(task, value)) return;
  // 停止指令落到「还没有 agent 实例」的任务上：就地收敛成已停止并回一条 run_aborted。
  if (value.type === 'cancel' && !agents.has(id)) {
    if (task.status === 'running' || task.status === 'waiting') {
      task.status = 'cancelled';
      markTaskActivity(task);
      saveState();
      broadcastState();
    }
    const aborted = { type: 'event', event: 'run_aborted', requestId: id, payload: {} };
    recordRecoveryEvent(id, aborted);
    pushRenderer('work:agent-event', aborted);
    return;
  }
  if (value.type === 'live_hold') {
    if (fromCapsule && capsule?.bound(id) && task.status === 'running') {
      void agents.get(id)?.send({ type: 'live_hold', id } as unknown as HostCommand);
    }
    return;
  }
  if (value.type === 'user_message') {
    task.updatedAt = new Date().toISOString();
    saveState();
    broadcastState();
    return;
  }
  if (value.type === 'drop_next_turn') {
    const retracted = Number(value.userIndex);
    if (Number.isInteger(retracted) && retracted >= 0) taskRecovery(id).dropUser(retracted);
    const live = agents.get(id);
    if (!live) return;
    return void live.send({ type: 'drop_next_turn', id, index: Number(value.index) || 0 });
  }
  if (value.type === 'run') {
    const regenerate = value.regenerate === true;
    const userIndex = Number(value.userIndex);
    if (regenerate && Number.isInteger(userIndex) && userIndex >= 0) {
      const rolled = await rollbackSession(task, userIndex);
      if (!rolled.ok) { reportTaskError(id, rolled.message ?? tMain('main.rollback.noHistory')); return; }
      const previousAgent = agents.get(id);
      if (previousAgent) { previousAgent.stop(); agents.delete(id); }
      taskRecovery(id).regenerate(userIndex);
    } else if (typeof value.prompt === 'string') {
      const attachments = Array.isArray(value.attachments)
        ? value.attachments.filter((item): item is RecoveryAttachment => !!item && typeof item.name === 'string' && (typeof item.dataUrl === 'string' || typeof item.text === 'string'))
        : [];
      taskRecovery(id).user(value.prompt, attachments);
      broadcastUserPrompt(id, value, value.prompt, attachments);
    }
    task.status = 'running';
    task.lastError = undefined;
    saveState();
    broadcastState();
  }
  // run / compact 就地补实例（懒启动 host）；只有 approval 必须打到原来那个 host 上。
  const agent = agents.get(id) ?? (value.type === 'approval' ? null : ensureAgent(task));
  if (!agent) { reportTaskError(id, tMain('main.task.notRunning')); return; }
  const { regenerate: _regenerate, userIndex: _userIndex, backgroundReviewId: _reviewId, ...rest } = value;
  const command: Record<string, unknown> = { ...rest, id };
  const question = capsuleQuestions.get(id);
  if (value.type === 'approval' && question && question.id === value.approvalId) {
    capsuleQuestions.delete(id);
    task.status = 'running';
    const resolved = { type: 'event', event: 'approval_resolved', requestId: id, payload: { approvalId: question.id } };
    recordRecoveryEvent(id, resolved);
    pushRenderer('work:agent-event', resolved);
    broadcastState();
  }
  void agent.send(command as HostCommand);
}

/**
 * 跨端回显用户消息：气泡此前只在发送端本地画，其它端要等重放恢复日志才看得到。
 * 这里只广播不落盘（user 记录刚写过，再落就重了）；发送端按 clientId 跳过自己的回声。
 */
function broadcastUserPrompt(taskId: string, value: Record<string, unknown>, text: string, attachments: RecoveryAttachment[]): void {
  pushRenderer('work:agent-event', {
    type: 'event', event: 'user_prompt', requestId: taskId,
    payload: {
      text, attachments,
      clientId: typeof value.clientId === 'string' ? value.clientId : '',
      ...(value.delivery === 'next-turn' ? { delivery: 'next-turn' } : {}),
    },
  });
}

/** 新建任务：桌面「+」与手机「新建会话」共用。 */
function createTaskRecord(title: string, projectId?: string, executionMode?: 'single' | 'supervisor'): { state: StoredState; task: TaskRecord } {
  const now = new Date().toISOString();
  let targetProjectId: string;
  if (typeof projectId === 'string') {
    targetProjectId = projectId && state.projects.some((item) => item.id === projectId) ? projectId : '';
  } else {
    targetProjectId = selectedProject().id;
  }
  if (targetProjectId === LIVE_PROJECT_ID) targetProjectId = '';
  const task: TaskRecord = {
    id: randomUUID(), projectId: targetProjectId, title: title.slice(0, 160), status: 'queued',
    createdAt: now, updatedAt: now, changedFiles: [],
    ...(executionMode === 'supervisor' ? { executionMode: 'supervisor' as const } : {}),
  };
  discardEmptyDrafts(task.id);
  state.tasks.unshift(task); state.selectedTaskId = task.id;
  if (targetProjectId) state.selectedProjectId = targetProjectId;
  saveState(); broadcastState();
  if (task.executionMode === 'supervisor') ensureSupervisorAgent(task);
  else ensureAgent(task);
  return { state, task };
}

/** 这台机器上跑过 mocode 的目录（已打开的空间 + 全局注册表）；桌面斜杠菜单与手机侧栏共用。 */
function listAllWorkspaces(): { name: string; root: string; id: string }[] {
  const byRoot = new Map<string, { name: string; root: string; id: string }>();
  const add = (root: string, name?: string, id?: string): void => {
    if (!root || !existsSync(root) || isNoiseWorkspace(root)) return;
    const resolved = path.resolve(root);
    const key = resolved.toLowerCase();
    if (!byRoot.has(key)) byRoot.set(key, { name: name || path.basename(resolved) || resolved, root: resolved, id: id ?? key });
  };
  for (const project of state.projects) add(project.root, project.name, project.id);
  for (const entry of readWorkspaceRegistry()) add(entry.root, entry.name);
  return [...byRoot.values()].sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * 接管一条终端历史会话：在对应空间里建一个绑定该 sessionId 的任务。
 * 归档恢复与手机点开历史会话都走这里。
 */
async function adoptSession(payload: { projectId?: unknown; sessionId?: unknown; title?: unknown; createdAt?: string; updatedAt?: string }): Promise<Record<string, unknown>> {
  const projectId = typeof payload?.projectId === 'string' ? payload.projectId : '';
  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
  const project = projectId === '__scratch__' ? scratchProject() : state.projects.find((item) => item.id === projectId);
  if (!project || !SESSION_DIR_RE.test(sessionId)) return { ok: false, message: tMain('main.task.projectNotExist') };
  const taskProjectId = projectId === '__scratch__' ? '' : projectId;
  const existing = state.tasks.find((task) => task.projectId === taskProjectId && task.sessionId === sessionId);
  if (existing) {
    discardEmptyDrafts(existing.id);
    state.selectedTaskId = existing.id;
    saveState(); broadcastState();
    return { ok: true, state, task: existing, ...await currentTaskWorkspace(existing) };
  }
  const meta = listProjectSessions(project.root, 400).find((item) => item.id === sessionId);
  const now = new Date().toISOString();
  const title = typeof payload?.title === 'string' && payload.title.trim()
    ? payload.title.trim().slice(0, 160)
    : (meta?.firstUser?.replace(/\s+/g, ' ').trim().slice(0, 60) || sessionId);
  const task: TaskRecord = {
    id: randomUUID(), projectId: taskProjectId, title, status: 'completed',
    createdAt: meta?.createdAt || (typeof payload.createdAt === 'string' ? payload.createdAt : '') || now,
    updatedAt: meta?.lastActiveAt || (typeof payload.updatedAt === 'string' ? payload.updatedAt : '') || meta?.createdAt || now,
    changedFiles: [], sessionId,
  };
  discardEmptyDrafts(task.id);
  state.tasks.unshift(task);
  state.selectedTaskId = task.id;
  if (taskProjectId) state.selectedProjectId = taskProjectId;
  saveState(); broadcastState();
  // 接管不预热 host：用户可能只是想看历史，敲下第一句话时 ensureAgent 会按该会话恢复。
  return { ok: true, state, task, ...await currentTaskWorkspace(task) };
}

let mobileServer: MobileServer | null = null;
let ngrokTunnel: NgrokTunnel | null = null;
/** 隧道状态变化：推给渲染层刷新远程卡片；上线时顺带广播一次新状态（手机侧无感）。 */
function tunnelFor(): NgrokTunnel {
  if (!ngrokTunnel) {
    ngrokTunnel = new NgrokTunnel(() => {
      if (windowRef && !windowRef.isDestroyed()) windowRef.webContents.send('work:remote-status', ngrokTunnel?.status());
    });
  }
  return ngrokTunnel;
}
/** 启动/保存配置后拉起隧道：先确保手机服务就绪（隧道要指向它的端口）。 */
async function startRemoteTunnel(config: ReturnType<typeof loadRemoteConfig>): Promise<void> {
  if (!config.enabled || !config.authtoken || !config.domain) {
    tunnelFor().stop();
    return;
  }
  const status = await mobileServerFor().pair();
  await tunnelFor().apply(config, status.port);
}
function mobileWebRoot(): string {
  // 包内（asar）与开发态都走同一解析：server.js 的兄弟目录就是 web/。
  const req = createRequire(import.meta.url);
  const serverEntry = req.resolve('@mocode/mobile-app/server');
  return path.join(path.dirname(serverEntry), '..', 'web');
}
function mobileServerFor(): MobileServer {
  if (mobileServer) return mobileServer;
  mobileServer = new MobileServer({
    userDataDir: app.getPath('userData'),
    webRoot: mobileWebRoot(),
    host: {
      bootstrap: () => ({
        device: os.hostname(),
        projects: state.projects.map((p) => ({ id: p.id, name: p.name, root: p.root })),
        workspaces: listAllWorkspaces(),
        tasks: state.tasks as unknown as MobileTaskSummary[],
        selectedTaskId: state.selectedTaskId ?? null,
      }),
      openTask: async (taskId, page?: 'latest' | 'older', before = 0) => {
        const task = taskById(taskId);
        if (!task) return null;
        if (page) {
          const running = task.status === 'running' || task.status === 'waiting';
          // 正数是日志字节，普通负数是归约后的日志下标。磁盘历史使用独立区间，
          // 避免翻页时因恢复日志存在而切回日志。边界检查留到下一页，不拖慢首屏。
          const disk = -0x100000000;
          const checkHistory = task.sessionId ? disk : 0;
          let latest: RecoverySnapshot | null = null;
          let turns = page === 'latest' ? 5 : 4;
          if (page === 'latest' || before > 0) {
            const result = await mobileRecoveryPage(recoveryRoot(), task.id, running, page === 'latest' ? 0 : before);
            if (result) {
              const count = result.recovery.items.filter(item => item.kind === 'user').length;
              if (page === 'older' || count >= turns || !checkHistory || result.before) {
                return { task, ...result, before: result.before || checkHistory };
              }
              latest = result.recovery;
              turns -= count;
            }
            if (page === 'older') return { task, history: [], before: checkHistory };
          }
          const project = workspaceForTask(task);
          const fromLog = page === 'older' && before > disk && before < 0;
          const recovery = fromLog ? await readRecoveryAsync(recoveryRoot(), task.id, running) : null;
          const history = !fromLog && project ? sessionHistory(project, task.sessionId) : [];
          const items = recovery?.items ?? history;
          let end = items.length;
          if ((latest || (page === 'older' && before === disk)) && history.length) {
            // 接管的会话只有后半段写进恢复日志。按连续用户轮次对齐，重叠部分以日志为准。
            const log = latest ?? await readRecoveryAsync(recoveryRoot(), task.id, running);
            const prompts = log?.items.flatMap(item => item.kind === 'user' ? [item.text.trim()] : []) ?? [];
            const users = history.flatMap((item, index) => item.role === 'user' ? [{ index, text: item.text.trim() }] : []);
            for (let i = Math.max(0, users.length - prompts.length); i < users.length; i++) {
              if (users[i].text === prompts[0] && users.slice(i).every((user, j) => user.text === prompts[j])) {
                end = users[i].index;
                break;
              }
            }
          } else if (page === 'older') {
            end = Math.max(0, Math.min(end, fromLog ? -before : disk - before));
          }
          let start = end;
          while (start > 0) {
            const item = items[--start];
            if (('kind' in item ? item.kind : item.role) === 'user' && --turns === 0) break;
          }
          const next = fromLog ? (-start || checkHistory) : (start ? disk - start : 0);
          if (latest) {
            const prefix: RecoverySnapshot['items'] = [];
            for (const [index, item] of history.slice(start, end).entries()) {
              if (item.role === 'user') prefix.push({ kind: 'user', text: item.text, attachments: item.attachments });
              else if (item.role === 'assistant') prefix.push({ kind: 'text', text: item.text });
              else if (item.role === 'tool') prefix.push({ kind: 'tool', id: `history-${start + index}`, name: item.name ?? '', args: item.arguments ?? '', output: item.text, done: true });
              else prefix.push({ kind: 'notice', notice: { type: 'contextCompacted' } });
            }
            return { task, before: next, recovery: { ...latest, items: prefix.concat(latest.items) } };
          }
          return { task, before: next, history: history.slice(start, end),
            recovery: recovery && { ...recovery, items: recovery.items.slice(start, end) } };
        }
        return { ...await currentTaskWorkspace(task), projectName: workspaceForTask(task)?.name ?? '' };
      },
      sessions: (projectId) => {
        const project = projectId === '__scratch__' ? scratchProject() : state.projects.find((item) => item.id === projectId);
        return project ? listProjectSessions(project.root, 60) : [];
      },
      createTask: (title, projectId) => createTaskRecord(title, projectId),
      adopt: (payload) => adoptSession(payload),
      send: (value) => handleAgentSend(value),
      voiceStatus: () => ({ ready: voiceModelStatus().ready }),
      transcribe: async (samples, sampleRate) => {
        if (!voiceModelStatus().ready) return { ok: false, message: tMain('voice.errNoModel') };
        try {
          // 与桌面 IPC 同口径：同步解码前先让出事件循环，别卡主进程重绘。
          await new Promise<void>((resolve) => setImmediate(resolve));
          return { ok: true, text: transcribe(samples, sampleRate) };
        } catch (error) {
          console.error('[voice] mobile transcribe failed:', error);
          return { ok: false, message: tMain('voice.errTranscribe') };
        }
      },
    },
  });
  return mobileServer;
}

// 内置空间使用稳定 ID；恢复时以当前 userData 为准，不复用旧 Scratch 会话。
const LIVE_PROJECT_ID = '__live__';
function liveRoot(): string {
  return path.join(app.getPath('userData'), 'live');
}
function ensureLiveProject(): void {
  const root = liveRoot();
  mkdirSync(root, { recursive: true });
  const project = { id: LIVE_PROJECT_ID, name: 'MoCode Live', root, branch: '' };
  const existing = state.projects.find(item => item.id === LIVE_PROJECT_ID);
  if (existing) Object.assign(existing, project);
  else state.projects.push(project);
}

// 不能调用 createTaskRecord，它会切换主窗并清理草稿。
function capsuleTask(space = LIVE_PROJECT_ID, taskId?: string): TaskRecord | undefined {
  const projectId = space === '__scratch__' ? '' : space || LIVE_PROJECT_ID;
  if (projectId && !state.projects.some(project => project.id === projectId)) return undefined;
  if (taskId) {
    const task = taskById(taskId);
    return task && task.projectId === projectId && task.executionMode !== 'supervisor' ? task : undefined;
  }
  const now = new Date().toISOString();
  const task: TaskRecord = {
    id: `capsule-${randomUUID()}`, projectId, title: 'MoCode Live', status: 'queued',
    createdAt: now, updatedAt: now, changedFiles: [],
  };
  state.tasks.unshift(task);
  saveState();
  broadcastState();
  return task;
}

import { VoiceJudge } from './voice/judge.js';
function installIpc(): void {
  const voice = new VoiceSelection(path.join(app.getPath('userData'), 'voice-selection.json'));
  capsule = installCapsule({
    judge: new VoiceJudge(modelsDir(), () => windowRef, () => capsule?.mute()),
    voice,
    main: () => windowRef, bind: capsuleTask, lookup: id => {
      const task = taskById(id);
      return task && task.executionMode !== 'supervisor' && workspaceForTask(task) ? task : undefined;
    }, send: value => handleAgentSend(value, true), question: id => capsuleQuestions.get(id),
    hideActivity: () => { activityBar?.destroy(); activityBar = undefined; },
  });
  ipcMain.handle('work:get-state', () => state);
  ipcMain.handle('work:mobile-pair', async () => {
    try { return { ok: true, ...await mobileServerFor().pair() }; }
    catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle('work:mobile-pair-for-address', async (_event, address: string) => {
    if (typeof address !== 'string' || !/^\d+\.\d+\.\d+\.\d+$/.test(address)) return { ok: false, message: 'invalid address' };
    try { return { ok: true, ...await mobileServerFor().pair(address) }; }
    catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle('work:mobile-pair-status', () => (mobileServer ? mobileServer.status() : { running: false }));
  ipcMain.handle('work:mobile-revoke', async () => {
    try { return { ok: true, ...await mobileServerFor().revoke() }; }
    catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle('work:mobile-stop', () => { ngrokTunnel?.stop(); mobileServer?.stop(); mobileServer = null; return { ok: true }; });
  // 远程接入：读状态 / 保存配置（保存即按开关启停隧道，不等重启）。
  ipcMain.handle('work:remote-get', () => ({ config: loadRemoteConfig(), status: tunnelFor().status() }));
  ipcMain.handle('work:remote-save', async (_event, payload: { enabled?: boolean; authtoken?: string; domain?: string }) => {
    const current = loadRemoteConfig();
    const next = {
      enabled: payload?.enabled === true,
      authtoken: typeof payload?.authtoken === 'string' && payload.authtoken.trim() ? payload.authtoken.trim() : current.authtoken,
      domain: typeof payload?.domain === 'string' && payload.domain.trim() ? payload.domain.trim().toLowerCase() : current.domain,
    };
    if (next.enabled && !next.authtoken) return { ok: false, message: 'missing_token' };
    if (next.enabled && !validDomain(next.domain)) return { ok: false, message: 'invalid_domain' };
    saveRemoteConfig(next);
    try {
      await startRemoteTunnel(next);
      return { ok: true, status: tunnelFor().status() };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error), status: tunnelFor().status() };
    }
  });
  // 公网配对码：隧道在线才有意义；token 与局域网同一个（撤销一次内外网全失效）。
  ipcMain.handle('work:remote-pair', async () => {
    const status = tunnelFor().status();
    if (!status.online || !status.url) return { ok: false, message: 'tunnel_offline' };
    try { return { ok: true, ...await mobileServerFor().pairUrlFor(status.url) }; }
    catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle('work:mobile-apk', () => {
    const candidates = [
      app.isPackaged ? path.join(process.resourcesPath, 'mobile', 'MoCode.apk') : '',
      path.join(__dirname, '..', '..', 'mobile-app', 'release', 'MoCode.apk'),
    ].filter(Boolean);
    const target = candidates.find((candidate) => existsSync(candidate));
    if (!target) return { ok: false, message: 'MoCode.apk is missing from this installation.' };
    shell.showItemInFolder(target);
    return { ok: true, path: target };
  });
  ipcMain.handle('work:schedule-list', () => allDesktopSchedules());
  ipcMain.handle('work:schedule-save', (_event, payload: Record<string, unknown>) => {
    // projectId 允许为空串 = 不绑定工作空间；只校验填进来的那个 id 真的存在。
    const projectId = typeof payload.projectId === 'string' ? payload.projectId : '';
    const project = projectId ? state.projects.find((item) => item.id === projectId) : undefined;
    if (projectId && !project) return { ok: false, message: 'workspace not found' };
    if (typeof payload.name !== 'string' || typeof payload.prompt !== 'string' || typeof payload.cron !== 'string') return { ok: false, message: 'invalid scheduled task' };
    // 绑定的对话必须真属于这个空间：目录名就是会话 id，格式不对说明不是 mocode 会话。
    // 绑定对话必须有空间（scratch 里没有会话可绑）。
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    if (sessionId && (!projectId || !SESSION_DIR_RE.test(sessionId))) return { ok: false, message: 'invalid session' };
    try {
      return { ok: true, schedule: scheduleStore().save({
        id: typeof payload.id === 'string' ? payload.id : undefined,
        name: payload.name, prompt: payload.prompt, cron: payload.cron,
        enabled: payload.enabled !== false,
        projectId, projectRoot: project?.root ?? '',
        ...(sessionId ? { sessionId } : {}),
        notifyEmail: payload.notifyEmail !== false,
      }) };
    } catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) }; }
  });
  ipcMain.handle('work:schedule-delete', (_event, id: string) => scheduleStore().remove(id));
  ipcMain.handle('work:schedule-toggle', (_event, id: string, enabled: boolean) => scheduleStore().update(id, { enabled: enabled === true }));
  ipcMain.handle('work:schedule-runs', (_event, id: string) => scheduleStore().runs(id));
  ipcMain.handle('work:schedule-run-now', (_event, id: string) => {
    const schedule = allDesktopSchedules().find((item) => item.id === id);
    if (!schedule) return { ok: false, message: 'schedule not found' };
    const { task, busy } = launchScheduleRun(schedule);
    // 绑定空间的任务跳到它自己的空间，不绑定的（scratch）保持当前选中空间不变。
    if (schedule.projectId) state.selectedProjectId = schedule.projectId;
    state.selectedTaskId = task.id;
    saveState();
    broadcastState();
    // 已经在跑：不新开一轮，但照样把用户带到那条对话前（他点的就是「看它干活」）。
    return { ok: true, task, busy };
  });
  ipcMain.handle('work:pick-project', async () => {
    const result = await dialog.showOpenDialog(windowRef!, { properties: ['openDirectory', 'createDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    const project = await projectFor(result.filePaths[0]);
    if (project.id === liveRoot().toLowerCase()) return null;
    const existing = state.projects.find((item) => item.id === project.id);
    if (existing) Object.assign(existing, project); else state.projects.push(project);
    state.selectedProjectId = project.id;
    // 打开新空间只切换浏览器上下文，不动任何任务的归属 ——
    // 归属变更走 work:set-task-project（chip / 任务菜单显式触发）。
    // 顺带收走没人要的空草稿：切走之后它连「当前正在编辑」都不是了。
    discardEmptyDrafts();
    state.selectedTaskId = undefined;
    saveState(); broadcastState(); return state;
  });
  ipcMain.handle('work:select-project', async (_event, projectId: string) => {
    if (!state.projects.some((item) => item.id === projectId)) return state;
    state.selectedProjectId = projectId;
    // 同上：切空间不清空当前查看的任务（任务保留在各自分组里，切回去还在）。
    saveState(); broadcastState(); return state;
  });
  // projectId 显式传 '' = 纯任务（不进任何空间，落到 scratch 目录）；传项目 id = 归入对应空间；
  // 不传 = 跟随当前选中的空间（兼容旧调用，renderer 已改为显式传参）。
  // executionMode：'supervisor' = 从侧栏「Super Agent」入口建的任务。执行方式**在创建时定死**，
  // 与「首次发送时钉死」的老路径等价但更早 —— 入口本身就是模式的唯一选择处，建完之后
  // 界面不再提供任何切换（两套 Host 不共享 history，中途换内核会让上下文错位）。
  // 这类任务的 projectId 恒为 ''（无工作空间）：Super Agent 的落点是它派活的那些隔离 lane，
  // 自己不需要一个 cwd 会话目录，落 scratch 只为满足 host 的 cwd 约定。
  ipcMain.handle('work:create-task', async (_event, title: string, projectId?: string, executionMode?: 'single' | 'supervisor') =>
    createTaskRecord(title, projectId, executionMode));
  /**
   * 关联 / 解除任务的工作空间 —— 「任务」与「空间」两个分组之间的唯一通路。
   * projectId 传 '' = 纯任务（落到 userData/scratch）；传项目 id = 归入该空间。
   *
   * 只允许**从未跑过**的任务改归属：agent host 的 cwd 在启动时固化，会话历史也按
   * <root>/.mocode/sessions 落盘，跑过之后再换目录会让历史与新目录错位（旧会话找不回）。
   * 返回 { ok:false } 时 renderer 会拿 message 提示用户。
   */
  ipcMain.handle('work:set-task-project', async (_event, taskId: string, projectId: string) => {
    const task = taskById(taskId);
    if (!task || typeof projectId !== 'string') return { ok: false, message: tMain('main.task.projectNotExist') };
    if (capsule?.bound(task.id) || task.projectId === LIVE_PROJECT_ID || projectId === LIVE_PROJECT_ID || task.sessionId || task.status === 'running' || task.status === 'waiting') {
      return { ok: false, message: tMain('main.task.cannotChangeSpace') };
    }
    const target = projectId && state.projects.some((item) => item.id === projectId) ? projectId : '';
    const agent = agents.get(task.id);
    // cwd 变了 → 旧 host（按旧目录启动）作废，下次 send 按新目录重启。
    if (agent) { agent.stop(); agents.delete(task.id); }
    const supervisor = superAgents.get(task.id);
    if (supervisor) { void supervisor.stop(); superAgents.delete(task.id); }
    task.projectId = target;
    if (target) state.selectedProjectId = target;
    saveState(); broadcastState();
    ensureAgent(task);
    return { ok: true, state, task };
  });
  ipcMain.handle('work:select-task', async (_event, taskId: string) => {
    const task = taskById(taskId); if (!task) return null;
    // 选中项离开一条空草稿 → 丢弃它（判定与理由见 discardEmptyDrafts / task-draft.ts）。
    discardEmptyDrafts(task.id);
    state.selectedTaskId = task.id;
    // 普通任务不改变当前选中的项目（空间高亮保持不变）
    if (task.projectId) {
      const project = workspaceForTask(task);
      if (project) state.selectedProjectId = project.id;
    }
    saveState(); broadcastState();
    // 打开任务（含应用重启后恢复出来的旧任务）就预热 host：不然用户敲下第一条指令时才开始
    // 冷启动（实测 ~8s，开 MCP 更久），且没有实例时指令会被丢掉。
    if (task.executionMode === 'supervisor') {
      ensureSupervisorAgent(task);
      // 面板数据是进程内缓存：切回来先回放上次的投影，不必等宿主再推一次。
      const cached = supervisorPanels.get(task.id);
      if (cached) pushRenderer('work:supervisor-state', cached);
    } else {
      ensureAgent(task);
    }
    return { state, ...await currentTaskWorkspace(task) };
  });
  // 回滚对话:截断会话到指定用户消息之前。
  // 落盘之后必须重启该任务的 host —— 它内存里还留着被回滚掉的历史,继续用同一个进程会
  // 在下一轮结束时把旧历史全量写回磁盘,回滚当场失效(这就是为什么这里不要走 online 通道)。
  ipcMain.handle('work:rollback', async (_event, taskId: string, userIndex: number, confirm = false) => {
    if (typeof taskId !== 'string' || !taskId || typeof userIndex !== 'number') return { ok: false, message: tMain('main.rollback.invalidParam') };
    const task = taskById(taskId);
    if (!task) return { ok: false, message: tMain('main.task.projectNotExist') };
    const rolled = await rollbackSession(task, userIndex, confirm);
    if (!rolled.ok) return rolled;
    // ⚠️ 这里**不能**先给 host 发 cancel 再 stop:cancel 若抢先送达,host 会「优雅收尾」,
    // 在 turn 结束时把内存里的**旧历史全量写回**会话文件 —— 刚截断的回滚当场被覆盖。
    // stop() 直接杀进程,内存态作废,截断才能保住。(在飞的 send 被 stop 顶掉也不会报错,见 LocalAgent.stopped)
    const agent = agents.get(taskId);
    if (agent) { agent.stop(); agents.delete(taskId); }
    const supervisor = superAgents.get(taskId);
    if (supervisor) { void supervisor.stop(); superAgents.delete(taskId); }
    if (task.status === 'running' || task.status === 'waiting') task.status = 'cancelled';
    task.lastError = undefined;
    taskRecovery(taskId).truncate(userIndex);
    const warning = await rolled.finish?.();
    saveState(); broadcastState();
    return { ok: true, warning, state, ...await currentTaskWorkspace(task) };
  });
  /**
   * 分叉会话：从这条 assistant 消息所在的那一轮之后开一个新分支。
   *
   * 做法（与终端 /fork 同一条能力，只是多一步截断）：
   *   1. 让**原任务的 host** 复制会话目录（内存里最新的尾巴由 host 自己先落盘）；
   *   2. 把副本截断到「第 userIndex 轮结束」——之后的对话不带过去；
   *   3. 建一个新任务绑定副本的 sessionId，选中它并回放历史，界面直接跳过去。
   *
   * 为什么必须让原 host 来复制：会话是「活文件 + host 内存历史」两份，主进程直接 cp 只能拿到
   * 上一次 checkpoint 的内容，最近一轮会丢。fork 不改 host 的当前会话，原任务继续可用。
   *
   * **运行中也可以分叉**（host 的 sessions/fork 已放行 activeRun）：此时 host 不会补落盘，
   * 副本取自最后一次检查点，缺失或已压缩的回答从桌面恢复日志重建。
   * 原任务不受影响，继续跑它的那一轮。
   */
  ipcMain.handle('work:fork-task', async (_event, taskId: string, userIndex: number) => {
    if (typeof taskId !== 'string' || !taskId || typeof userIndex !== 'number' || userIndex < 0) {
      return { ok: false, message: tMain('main.fork.invalidParam') };
    }
    const task = taskById(taskId);
    if (!task) return { ok: false, message: tMain('main.task.projectNotExist') };
    if (!task.sessionId) return { ok: false, message: tMain('main.fork.noSession') };
    const project = workspaceForTask(task);
    if (!project) return { ok: false, message: tMain('main.rollback.noWorkspace') };
    // 必须在停掉 host 之前复制：host 要先把内存里的最新对话落盘（与终端 /fork 同因）。
    const agent = agents.get(task.id) ?? ensureAgent(task);
    const forked = await agent.forkSessionOnHost(task.sessionId);
    if (!forked.ok || !forked.sessionId) return { ok: false, message: forked.message ?? tMain('main.fork.failed') };
    const newSessionId = forked.sessionId;
    // 截断副本。失败就把刚烤出来的副本删掉——半成品会话（带着不该有的后续轮次）比没有更危险。
    const copyFile = sessionFileFor(project, newSessionId);
    if (!copyFile) return { ok: false, message: tMain('main.fork.copyMissing') };
    let truncated = false;
    try {
      const record = JSON.parse(readFileSync(copyFile, 'utf8')) as RawSessionRecord;
      const recovery = await readRecoveryAsync(recoveryRoot(), taskId);
      const unavailable = tMain('main.fork.unavailable');
      const result = forkFromTranscript(record, userIndex, {
        noHistory: unavailable, compacted: unavailable,
      }, recovery?.items);
      if (result.ok) {
        const tmp = `${copyFile}.fork-tmp`;
        writeFileSync(tmp, JSON.stringify(record), 'utf8');
        renameSync(tmp, copyFile);
        truncated = true;
      } else {
        rmSync(path.dirname(copyFile), { recursive: true, force: true });
        return { ok: false, message: result.message ?? tMain('main.fork.failed') };
      }
    } catch {
      try { rmSync(path.dirname(copyFile), { recursive: true, force: true }); } catch { /* 清理失败不遮住真正的原因 */ }
      return { ok: false, message: tMain('main.fork.truncateFailed') };
    }
    if (!truncated) return { ok: false, message: tMain('main.fork.failed') };
    const now = new Date().toISOString();
    const branch: TaskRecord = {
      id: randomUUID(), projectId: task.projectId,
      title: tMain('main.fork.title', { title: task.title }).slice(0, 160),
      status: 'completed', createdAt: now, updatedAt: now, changedFiles: [], sessionId: newSessionId,
    };
    seedBranchRecovery(taskRecovery(branch.id), sessionHistory(project, newSessionId));
    discardEmptyDrafts(branch.id);
    state.tasks.unshift(branch);
    state.selectedTaskId = branch.id;
    if (branch.projectId) state.selectedProjectId = branch.projectId;
    saveState(); broadcastState();
    // 新任务也预热 host：用户点了分支就是要立刻接着聊，不该再等一次冷启动。
    ensureAgent(branch);
    return { ok: true, state, ...await currentTaskWorkspace(branch) };
  });
  ipcMain.handle('work:delete-task', async (_event, taskId: string) => {
    if (typeof taskId !== 'string' || !taskId) return { ok: false, message: tMain('main.task.notExist') };
    // 任务 id 全局唯一，且「任务」「空间」两个分组都会展示任务 —— 不能再按 selectedProjectId 拦，
    // 否则在「任务」分组里删空间任务（或反之）会被静默拒绝。
    const task = taskById(taskId);
    if (!task) return { ok: false, message: tMain('main.task.notExist') };
    // 先停 host 并等它把最后一轮落盘，再归档。仅移除任务记录会让同一份会话被历史列表回填。
    const agent = agents.get(taskId);
    if (agent) { await agent.stop().catch(() => undefined); agents.delete(taskId); }
    const supervisor = superAgents.get(taskId);
    if (supervisor) { await supervisor.stop(); superAgents.delete(taskId); }
    supervisorPanels.delete(taskId);
    if (task.sessionId) {
      const project = workspaceForTask(task);
      try {
        if (!project) throw new Error('Workspace not found');
        archiveProjectSession(project.root, task.sessionId);
      } catch {
        return { ok: false, message: tMain('toast.archiveFailed') };
      }
      if (project && project.id !== '__scratch__') project.sessionCount = countProjectSessions(project.root);
    }
    state.tasks = state.tasks.filter((item) => item.id !== taskId);
    removeRecovery(taskId);
    if (state.selectedTaskId === taskId) state.selectedTaskId = undefined;
    saveState(); broadcastState(); return { ok: true, state };
  });
  ipcMain.handle('work:clear-tasks', async (_event, projectId?: string) => {
    const targetProjectId = projectId ?? state.selectedProjectId;
    const selectedTaskId = state.selectedTaskId;
    const candidates = state.tasks.filter((task) => task.projectId === targetProjectId && task.status !== 'running' && task.status !== 'waiting');
    const removed: TaskRecord[] = [];
    for (const task of candidates) {
      const agent = agents.get(task.id);
      if (agent) { await agent.stop().catch(() => undefined); agents.delete(task.id); }
      const supervisor = superAgents.get(task.id);
      if (supervisor) { await supervisor.stop(); superAgents.delete(task.id); }
      if (task.sessionId) {
        const project = workspaceForTask(task);
        try {
          if (!project) throw new Error('Workspace not found');
          archiveProjectSession(project.root, task.sessionId);
        } catch { continue; }
      }
      removed.push(task);
      supervisorPanels.delete(task.id);
      removeRecovery(task.id);
    }
    if (!removed.length) return state;
    const project = targetProjectId ? state.projects.find((item) => item.id === targetProjectId) : undefined;
    if (project) project.sessionCount = countProjectSessions(project.root);
    const removedIds = new Set(removed.map((task) => task.id));
    state.tasks = state.tasks.filter((task) => !removedIds.has(task.id));
    if (selectedTaskId && !state.tasks.some((task) => task.id === selectedTaskId)) state.selectedTaskId = undefined;
    saveState(); broadcastState(); return state;
  });
  // 重命名任务：保留其余字段，仅覆盖 title。用于侧栏双击重命名与「新建任务」弹窗的重命名模式。
  ipcMain.handle('work:rename-task', (_event, taskId: string, title: string) => {
    if (typeof taskId !== 'string' || !taskId || typeof title !== 'string') return null;
    const task = taskById(taskId);
    if (!task) return null;
    task.title = title.trim().slice(0, 160) || task.title;
    saveState(); broadcastState();
    return state;
  });
  // 重命名项目：仅覆盖展示名（不影响 root/branch）。
  ipcMain.handle('work:rename-project', (_event, projectId: string, name: string) => {
    if (typeof projectId !== 'string' || !projectId || typeof name !== 'string') return null;
    const project = state.projects.find((item) => item.id === projectId);
    if (!project) return null;
    project.name = name.trim().slice(0, 80) || project.name;
    saveState(); broadcastState();
    return state;
  });
  // 只为当前项目内的真实文件提供预览地址，不把视频读进 IPC。
  ipcMain.handle('work:artifact-info', async (_event, projectId: string, input: string) => {
    const project = state.projects.find(item => item.id === projectId && item.id === state.selectedProjectId);
    if (!project || typeof input !== 'string' || /^[\\/]{2}/.test(input)) return null;
    const inside = (root: string, file: string) => {
      const rel = path.relative(root, file);
      return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    };
    try {
      const file = path.resolve(project.root, input);
      if (!inside(project.root, file)) return null;
      const [root, target] = await Promise.all([realpath(project.root), realpath(file)]);
      if (!inside(root, target)) return null;
      const info = await stat(target);
      if (/[\\/]$/.test(input) ? !info.isDirectory() : !info.isFile()) return null;
      const media = /\.(mp4|webm|mov|m4v|mp3|wav|ogg|m4a|flac|png|jpe?g|webp|gif|ico)$/i;
      const url = media.test(target) && path.extname(target).toLowerCase() === path.extname(file).toLowerCase()
        ? pathToFileURL(target).href : undefined;
      return { size: info.size, url };
    } catch { return null; }
  });
  // 在系统文件管理器里打开项目文件夹。
  ipcMain.handle('work:open-folder', (_event, projectId: string) => {
    const project = state.projects.find((item) => item.id === projectId);
    if (!project) return false;
    shell.openPath(project.root).catch(() => {});
    return true;
  });
  /**
   * 在文件管理器里**定位**一个文件（不是打开它）。
   *
   * 存在的理由：agent 跑完构建会在回复里给出产物路径（`packages/work-app/release/MoCode-1.1.0-setup.exe`），
   * 用户真正想做的是去那个目录把文件拿出来 —— 让他在预览面板里看一个 148MB 的二进制毫无意义，
   * 而手动从项目根逐级点进 release/ 又很繁琐。`showItemInFolder` 直接选中该文件。
   *
   * 路径可以是相对（按渲染层给的 base 解析，见 resolveExistingPath）或绝对
   * （用户从别处粘来的路径）。只做存在性检查 —— 定位不会读文件内容，越界读取的风险不适用于这里。
   */
  ipcMain.handle('work:reveal-file', (_event, input: string, base?: string) => {
    const absolute = resolveExistingPath(input, base);
    if (!absolute) return { ok: false, message: tMain('main.reveal.missing', { path: String(input ?? '') }) };
    shell.showItemInFolder(absolute);
    return { ok: true, path: absolute };
  });
  /**
   * 用系统管理器**打开目录**（正文里 `release/win-unpacked/` 这类以 `/` 收尾的路径）。
   *
   * 与 reveal-file 的分工：定位是「在这堆文件里选中它」，开门是「我要看这个目录里有什么」。
   * 目录路径没有「被选中」的意义，`showItemInFolder` 只会选中它的父目录，所以单独一条。
   * 与 reveal-file 同一套根解析与存在性检查，同样不读内容。
   */
  ipcMain.handle('work:open-path', async (_event, input: string, base?: string) => {
    const absolute = resolveExistingPath(input, base);
    if (!absolute) return { ok: false, message: tMain('main.reveal.missing', { path: String(input ?? '') }) };
    const failure = await shell.openPath(absolute);
    return failure ? { ok: false, message: failure } : { ok: true, path: absolute };
  });
  /**
   * 用系统默认程序打开一个**文件**（右键「用默认程序打开」）。
   *
   * 与 open-path 的区别只在语义：open-path 是「开门」，这条是「拿去做」（双击 exe / 用
   * 记事本看日志 / 用播放器放视频）。底层都是 shell.openPath —— 系统自己决定用什么程序。
   */
  ipcMain.handle('work:open-external', async (_event, input: string, base?: string) => {
    const absolute = resolveExistingPath(input, base);
    if (!absolute) return { ok: false, message: tMain('main.reveal.missing', { path: String(input ?? '') }) };
    const failure = await shell.openPath(absolute);
    return failure ? { ok: false, message: failure } : { ok: true, path: absolute };
  });
  /**
   * 用系统浏览器打开一个 **http(s) 链接**。
   *
   * 与 open-external 分开：那条要先把字符串解析成磁盘上真实存在的路径，URL 永远解析不到，
   * 于是「打开官网下载页」这类按钮必然报「找不到」。这里只接受 http/https —— 渲染层能把
   * 任意字符串递进来，放行 file:/smb: 等于给了它一个「打开任何本地程序」的入口。
   */
  ipcMain.handle('work:open-url', async (_event, url: string) => {
    const raw = typeof url === 'string' ? url.trim() : '';
    if (!/^https?:\/\//i.test(raw)) return { ok: false, message: tMain('main.reveal.missing', { path: raw }) };
    await shell.openExternal(raw);
    return { ok: true };
  });
  /**
   * 解析一个路径并回报它的绝对路径 + 相对 base 的路径（右键「复制相对路径」用）。
   *
   * 为什么不给渲染层自己拼：渲染层拿不到 `path.sep`，Windows 上拼出来会是正斜杠的伪路径；
   * 而「相对谁」这件事只有主进程按真实磁盘布局才知道。
   */
  ipcMain.handle('work:path-info', (_event, payload: { path?: string; base?: string }) => {
    const input = payload?.path;
    const base = typeof payload?.base === 'string' && payload.base ? path.resolve(payload.base) : '';
    const absolute = resolveExistingPath(input, payload?.base);
    if (!absolute) return { ok: false, message: tMain('main.reveal.missing', { path: String(input ?? '') }) };
    const relative = base ? path.relative(base, absolute).split(path.sep).join('/') : '';
    return { ok: true, path: absolute, relative };
  });
  // 从空间列表中移除一个项目（不删除磁盘文件，仅从 UI 列表移除）。
  ipcMain.handle('work:remove-project', (_event, projectId: string) => {
    if (typeof projectId !== 'string' || !projectId) return null;
    if (projectId === LIVE_PROJECT_ID) return null;
    const idx = state.projects.findIndex((item) => item.id === projectId);
    if (idx === -1) return null;
    const removed = state.projects.splice(idx, 1)[0];
    // 如果移除的是当前选中项目，切到第一个剩余项目。
    // ⚠ **不能顺手清 selectedTaskId**：正在查看的任务可能属于别的空间，或者是 projectId
    // 为空的普通任务 —— 它根本没被删。把它一起取消选中，渲染层就会以为「当前没有任务」
    // 并清空会话区，而那个任务其实还在跑、事件还在来，症状就是「跑着的会话突然冒出来」。
    // 只有这个被查看的任务本身属于被删空间时才清。
    if (state.selectedProjectId === projectId) {
      state.selectedProjectId = state.projects[0]?.id ?? '';
      const viewing = state.selectedTaskId ? state.tasks.find((task) => task.id === state.selectedTaskId) : undefined;
      if (!viewing || viewing.projectId === projectId) state.selectedTaskId = undefined;
    }
    // 先撤销未发出的请求，再停辅助 host；异步 diff 返回后也不能把它重新拉起来。
    for (const [id, pending] of pendingCommitMessages) {
      if (pending.projectId === projectId) cancelPendingCommitMessage(id);
    }
    for (const [id, pending] of pendingReviews) {
      if (pending.projectId === projectId) finishReview(id, { ok: false, message: tMain('main.task.projectNotExist') }, true);
    }
    const projectAgent = agents.get(`workspace:${projectId}`);
    if (projectAgent) { projectAgent.stop(); agents.delete(`workspace:${projectId}`); }
    // 清理该项目的任务与其 agent 实例(直接杀,理由同 delete-task)
    for (const task of state.tasks.filter((task) => task.projectId === projectId)) {
      const agent = agents.get(task.id);
      if (agent) { agent.stop(); agents.delete(task.id); }
      const supervisor = superAgents.get(task.id);
      if (supervisor) { void supervisor.stop(); superAgents.delete(task.id); }
      supervisorPanels.delete(task.id);
      removeRecovery(task.id);
    }
    state.tasks = state.tasks.filter((task) => task.projectId !== projectId);
    // 自动并入的空间被移除后必须记住：不然下次启动 registy 同步又把它加回来，
    // 用户会看到「移除 → 重启 → 又出现了」，像是移除没生效。
    if (removed.auto) {
      state.hiddenProjects = [...(state.hiddenProjects ?? []).filter((id) => id !== projectId), projectId];
    }
    saveState(); broadcastState();
    return { state, removed: removed.name };
  });
  /**
   * 某个工作空间里终端留下的历史会话（供侧栏「历史会话」分组与接管）。
   *
   * 上限 400 而不是 40：mocode 主仓库实测有 284 条会话，40 条会让「历史会话 (284)」
   * 展开后只看到零头，看着像丢数据。
   */
  ipcMain.handle('work:project-sessions', (_event, projectId: string) => {
    const project = state.projects.find((item) => item.id === projectId);
    if (!project) return [];
    return listProjectSessions(project.root, 400);
  });
  /**
   * 斜杠菜单里的「选工作区」：这台机器上跑过 mocode 的目录（已打开的空间 + 全局注册表），
   * 只返回仍然存在、且不是临时 lane / worktree 的目录。
   *
   * 为什么不让渲染层自己读注册表：注册表在用户主目录（`~/.mocode/workspaces.jsonl`），
   * 渲染进程既没有 fs 权限，也不该有一份自己的路径解析逻辑。
   */
  ipcMain.handle('work:workspaces', () => listAllWorkspaces());
  /**
   * 侧栏内联区要用的「每个空间最近几条会话」——一次 IPC 批量取回。
   *
   * 为什么要批量而不是让渲染层逐空间调 work:project-sessions：内联区在每次状态更新时
   * 都要重算（任务变了排序就变），逐空间 await 会把侧栏滚动卡成一顿一顿的。这里只在
   * 启动与 sessionCount 变化时取一次，渲染层缓存起来同步用。
   * 每个空间只读 20 条：内联最多展示 6 行，留足余量应付「已接管的会话要跳过」。
   */
  ipcMain.handle('work:space-recent-sessions', () =>
    state.projects.map((project) => ({
      projectId: project.id,
      sessions: listProjectSessions(project.root, 20),
    })),
  );
  /**
   * 归档管理不能被普通侧栏的空间过滤截断：已移除空间和只剩归档的空间也要能查看。
   * 恢复时才把对应空间显式加回，不会让归档本身把空间重新塞回侧栏。
   */
  function archiveProjects(): Project[] {
    const projects = new Map<string, Project>();
    for (const project of [...state.projects, scratchProject()]) projects.set(project.id, project);
    for (const entry of readWorkspaceRegistry()) {
      const id = path.resolve(entry.root).toLowerCase();
      if (projects.has(id) || !existsSync(entry.root) || isNoiseWorkspace(entry.root)) continue;
      projects.set(id, {
        id,
        root: path.resolve(entry.root),
        name: entry.name || path.basename(entry.root),
        branch: '',
        auto: true,
      });
    }
    return [...projects.values()];
  }
  function archiveTarget(payload: { projectId?: unknown; sessionId?: unknown }): { project: Project; projectId: string; sessionId: string } | null {
    const projectId = typeof payload?.projectId === 'string' ? payload.projectId : '';
    const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
    const project = archiveProjects().find((item) => item.id === projectId);
    return project && SESSION_DIR_RE.test(sessionId) ? { project, projectId, sessionId } : null;
  }

  // 接管逻辑已抽到模块级 adoptSession（手机点开历史会话同源），这里只接 IPC。
  ipcMain.handle('work:adopt-session', (_event, payload: { projectId?: unknown; sessionId?: unknown; title?: unknown }) => adoptSession(payload));

  ipcMain.handle('work:archived-sessions', () =>
    archiveProjects().flatMap((project) => listArchivedSessions(project.root).map((session) => ({
      ...session,
      projectId: project.id,
      projectName: project.id === '__scratch__' ? tMain('main.task.standalone') : project.name,
    }))),
  );
  ipcMain.handle('work:read-archive', (_event, payload: { projectId?: unknown; sessionId?: unknown }) => {
    const target = archiveTarget(payload);
    if (!target) return { ok: false, message: tMain('archiveSettings.noHistory') };
    const history = sessionHistory(target.project, target.sessionId);
    return history.length
      ? { ok: true, history }
      : { ok: false, message: tMain('archiveSettings.noHistory') };
  });
  ipcMain.handle('work:restore-archive', async (_event, payload: { projectId?: unknown; sessionId?: unknown }) => {
    const target = archiveTarget(payload);
    const meta = target ? listArchivedSessions(target.project.root).find((item) => item.id === target.sessionId) : undefined;
    if (!target || !meta || !restoreArchivedSession(target.project.root, target.sessionId)) {
      return { ok: false, message: tMain('archiveSettings.restoreFailed') };
    }
    if (target.project.id !== '__scratch__' && !state.projects.some((item) => item.id === target.project.id)) {
      target.project.branch = await branchAt(target.project.root);
      target.project.sessionCount = countProjectSessions(target.project.root);
      state.projects.push(target.project);
      state.hiddenProjects = (state.hiddenProjects ?? []).filter((id) => id !== target.project.id);
    }
    const restored = await adoptSession({
      ...payload,
      title: meta.firstUser,
      createdAt: meta.createdAt,
      updatedAt: meta.lastActiveAt || meta.createdAt,
    });
    if (restored.ok && target.project.id !== '__scratch__') {
      target.project.sessionCount = countProjectSessions(target.project.root);
      saveState(); broadcastState();
    }
    return restored;
  });
  ipcMain.handle('work:project-overview', async () => {
    // 纯任务（无工作空间）没有 git 仓库可概览：返回一份空壳，避免 renderer 拿 scratch 目录
    // 当成项目展示（那里只有聊天记录，没有代码）。
    const task = taskById(state.selectedTaskId);
    if (task && !task.projectId) return { project: null, branch: '', files: [], noWorkspace: true };
    return projectOverview(selectedProject());
  });
  ipcMain.handle('work:read-file', (_event, relativePath: string) => {
    const target = previewTarget(selectedProject(), relativePath); if (!target) return { error: tMain('main.read.outside') };
    return readFileBounded(target, relativePath);
  });
  ipcMain.handle('work:read-document-image', (_event, payload: { documentPath?: unknown; imagePath?: unknown }) => {
    if (typeof payload?.documentPath !== 'string' || typeof payload?.imagePath !== 'string') return { error: 'invalid' };
    const documentPath = previewTarget(selectedProject(), payload.documentPath);
    if (!documentPath) return { error: 'outside' };
    return readDocumentImage(documentPath, payload.imagePath);
  });
  ipcMain.handle('work:file-diff', async (_event, relativePath: string) => {
    const project = selectedProject();
    const target = previewTarget(project, relativePath); if (!target) return { error: tMain('main.read.outside') };
    // 项目外没有仓库可 diff：直接给「没有已跟踪的 diff」，别把 git 的 "outside repository" 塞进预览。
    if (!insideProjectRoot(project, target)) return { path: relativePath, content: tMain('main.read.noDiff') };
    const result = await runCommand(project.root, 'git', ['diff', '--', relativePath]); return { path: relativePath, content: result.ok ? result.stdout || tMain('main.read.noDiff') : result.stderr };
  });
  /**
   * 「改动」面板：本任务记录下来的 changedFiles + 每个文件相对 HEAD 的增删行数。
   *
   * 数据源是任务自己的 changedFiles（run_completed 时由 host 落盘），不是 git status ——
   * 用户可能自己还有别的未提交改动，那些不属于「这次 agent 干了什么」。
   */
  ipcMain.handle('work:task-changes', async (_event, payload: Record<string, unknown>) => {
    const target = taskWorkspaceTarget(payload);
    if (!target) return { ok: false, files: [], message: tMain('main.task.projectNotExist') };
    const files = target.task.changedFiles.filter((item): item is string => typeof item === 'string' && item !== '');
    if (!files.length) return { ok: true, files: [], truncated: false };
    const result = await gitFileStats(target.project.root, files);
    return { ok: result.ok, files: result.stats, truncated: files.length > 200, message: result.message };
  });
  /**
   * 输入框下面那行 token 消耗里的「本会话」口径。
   *
   * 直接读 <工作区>/.mocode/sessions/<id>/usage.jsonl 就地汇总，**不启也不经过 host**：
   * 这个数字每轮结束都要刷新，为一条只读统计唤醒一个 agent host 太重；行格式与 host 的
   * 用量面板同源，两边算出来的数一致（会话目录已归档时回退全局账本）。
   */
  ipcMain.handle('work:session-usage', (_event, payload: Record<string, unknown>) => {
    const target = taskWorkspaceTarget(payload);
    if (!target || !target.task.sessionId) return { ok: true, usage: null };
    return { ok: true, usage: summarizeSessionUsage(target.project.root, target.task.sessionId) };
  });
  /** 「改动」面板里展开单个文件：与列表同一基准（HEAD），不要求该文件仍在 git status 里。 */
  ipcMain.handle('work:task-change-diff', async (_event, payload: Record<string, unknown>) => {
    const target = taskWorkspaceTarget(payload);
    if (!target || typeof payload.path !== 'string') return { ok: false, message: tMain('main.task.projectNotExist') };
    return gitFileDiff(target.project.root, payload.path);
  });
  /**
   * 「检查」面板：从磁盘上的 package.json 发现校验命令（根 + workspace 子包）。
   *
   * 只读 package.json，**不执行任何命令** —— 点击后由渲染层把 `pm run x` 填进终端，
   * 执行通道仍是用户自己的 shell（能看输出、能 Ctrl+C、能改一行再跑）。
   */
  ipcMain.handle('work:checks', async (_event, payload: Record<string, unknown>) => {
    const target = taskWorkspaceTarget(payload);
    if (!target) return { ok: false, groups: [], message: tMain('main.task.projectNotExist') };
    const root = target.project.root;
    const readManifest = (dir: string): string | null => {
      try { return readFileSync(path.join(root, dir, 'package.json'), 'utf8'); } catch { return null; }
    };
    const rootText = readManifest('');
    const lockfiles = CHECK_LOCKFILES.filter((name) => existsSync(path.join(root, name)));
    // 子包目录由根 package.json 的 workspaces 推导；上限 40 组，防止大 monorepo 把面板刷爆。
    const { literal, globs } = workspaceDirs(parsePackage(rootText)?.workspaces ?? []);
    const dirs: string[] = [...literal];
    for (const prefix of globs) {
      try {
        for (const entry of readdirSync(path.join(root, prefix), { withFileTypes: true })) {
          if (entry.isDirectory()) dirs.push(`${prefix}/${entry.name}`);
        }
      } catch { /* 通配前缀不存在：跳过，不是错误 */ }
    }
    const entries = [
      { dir: '', text: rootText, lockfiles },
      ...dirs.sort().slice(0, 40).map((dir) => ({ dir, text: readManifest(dir), lockfiles: [] })),
    ];
    const { packageManager, groups } = buildCheckGroups(entries);
    return { ok: true, packageManager, groups };
  });
  ipcMain.handle('work:pick-attachment', async () => {
    const result = await dialog.showOpenDialog(windowRef!, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images & documents', extensions: ATTACHMENT_EXTENSIONS }],
    });
    return result.canceled ? [] : Promise.all(result.filePaths.map(readAttachment));
  });
  // ── 壁纸 ────────────────────────────────────────────────────
  // 启动时渲染层先问一次「有没有图」；没有就返回 null，UI 保持纯色。
  ipcMain.handle('work:wallpaper-load', () => ({ dataUrl: readWallpaperDataUrl() }));
  ipcMain.handle('work:wallpaper-pick', async () => {
    const result = await dialog.showOpenDialog(windowRef!, {
      title: tMain('appearance.wallpaperPick'),
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: WALLPAPER_EXTENSIONS }],
    });
    if (result.canceled || !result.filePaths[0]) return { ok: false, cancelled: true };
    return importWallpaper(result.filePaths[0]);
  });
  ipcMain.handle('work:wallpaper-clear', () => {
    wallpaperDataUrlCache = null;
    // 删不掉也不影响正确性：下次导入会直接覆盖同名的 wallpaper.jpg。
    try { if (existsSync(wallpaperFile())) unlinkSync(wallpaperFile()); } catch { /* 忽略 */ }
    return { ok: true };
  });
  // 拖入文件由 preload 从 Electron File.path 取真实路径；解析只在主进程做，renderer 不碰 fs。
  ipcMain.handle('work:read-attachments', async (_event, paths: unknown) => {
    if (!Array.isArray(paths)) return [];
    const files = paths.filter((item): item is string => typeof item === 'string' && path.isAbsolute(item)).slice(0, 32);
    return Promise.all(files.map(readAttachment));
  });
  // 把模型 / 上下文等关键配置透出给 renderer,用于在 UI 上显示真实信息。
  // 注意:不返回 LLM_API_KEY 等敏感字段。
  ipcMain.handle('work:get-config', () => {
    const models = listModels();
    const active = models.find((item) => item.isActive) ?? null;
    const provider = active?.provider ?? (process.env.LLM_PROVIDER === 'anthropic' ? 'anthropic' : 'openai');
    const promptCache = provider === 'anthropic'
      && (active?.promptCache ?? process.env.ANTHROPIC_PROMPT_CACHE !== 'false');
    return {
      model: process.env.LLM_MODEL ?? '',
      label: active?.label ?? process.env.LLM_MODEL ?? '',
      provider,
      promptCache,
      baseUrl: active?.baseURL || maskUrl(process.env.LLM_BASE_URL ?? '') || activePresetBaseURL(),
      contextWindow: active?.contextWindow ?? (Number(process.env.CONTEXT_WINDOW_TOKENS ?? 0) || null),
      // 语言优先取 process.env（运行中已生效的值），回退到 config 文件 ——
      // getConfig 可能在 loadMocodeConfig() 之前被调用（渲染层首屏就会问一次），
      // 那时 env 还没回填，只看 env 会拿到空串、首屏语言回落到默认。
      language: process.env.MOCODE_LANGUAGE ?? readUserConfig().MOCODE_LANGUAGE ?? '',
      theme: process.env.MOCODE_THEME ?? readUserConfig().MOCODE_THEME ?? '',
    };
  });
  // 写入界面语言偏好（MOCODE_LANGUAGE）到 ~/.mocode/config，与主题/模型等配置同源。
  // 主进程侧也读这个键来本地化系统提示，所以这里同步 process.env 让运行中即时生效。
  // 原生菜单是主进程资源、不随渲染层重绘，切语言后必须在这里重建一次。
  ipcMain.handle('work:set-language', (_event, lang: string) => {
    const allowed = ['zh-CN', 'en-US'];
    if (typeof lang !== 'string' || !allowed.includes(lang)) return { ok: false, message: tMain('main.lang.unsupported') };
    try { writeUserConfig({ MOCODE_LANGUAGE: lang }); }
    catch (error) { return { ok: false, message: tMain('main.lang.writeFail', { msg: (error as Error).message }) }; }
    process.env.MOCODE_LANGUAGE = lang;
    rebuildAppMenu();
    return { ok: true, language: lang };
  });
  ipcMain.handle('work:list-models', () => listModels());
  // 读单个预设的完整字段（含 apiKey）供「编辑」表单回填。
  // 为什么必须回传明文 key：表单里 key 是 password 输入框，若用掩码当初始值，
  // 用户只改「上下文窗口」也会把掩码串当成新 key 存回去 —— 静默毁掉配置。
  // apiKey 只在主进程↔本应用渲染层之间流转，不落日志、不进 modal 之外的地方。
  ipcMain.handle('work:get-model', (_event, name: string) => {
    if (typeof name !== 'string' || !PRESET_NAME_RE.test(name)) return { ok: false, message: tMain('main.preset.nameInvalid') };
    const preset = readPresetFile(name);
    if (!preset) return { ok: false, message: tMain('main.preset.readFail', { name }) };
    return { ok: true, preset: { ...preset }, reasoning: reasoningCapabilityForPreset(preset) };
  });
  ipcMain.handle('work:save-model', (_event, payload: Record<string, unknown>) => {
    const result = savePresetFromRenderer(payload ?? {});
    if (result.ok) { broadcastState(); return { ok: true, message: result.message, name: result.name }; }
    return { ok: false, message: result.message };
  });
  ipcMain.handle('work:delete-model', (_event, name: string) => {
    if (typeof name !== 'string' || !name) return { ok: false, message: tMain('main.preset.nameFrom') };
    const result = removePreset(name);
    if (result.ok) broadcastState();
    return result;
  });
  ipcMain.handle('work:switch-model', (_event, name: string) => {
    if (typeof name !== 'string' || !name) return { ok: false, message: tMain('main.switchModel.empty') };
    const result = switchModel(name);
    if (result.ok) broadcastState();
    return { ok: result.ok, message: result.message };
  });
  // 模型目录（models.dev）：浏览 + 刷新。快照与 mocode 终端共用 ~/.mocode/catalog.json，
  // 任何一边刷新，另一边都能直接读到最新目录。只返回可直发条目（协议判定同 core）。
  ipcMain.handle('work:catalog-load', async (_event, payload: { refresh?: boolean }) => {
    const refresh = (payload ?? {}).refresh === true;
    let providers: Record<string, import('./catalog.js').CatalogProviderInfo>;
    let source: import('./catalog.js').CatalogSource;
    let fetchedAt: string | undefined;
    if (refresh || !hasCatalogSnapshot()) {
      const result = await refreshCatalog();
      if (!result.ok) {
        return { ok: false, message: tMain('main.catalog.unavailable', { msg: result.message ?? '' }) };
      }
      providers = result.providers;
      source = result.source;
      fetchedAt = result.fetchedAt;
    } else {
      const snapshot = readCatalogSnapshot();
      if (!snapshot) return { ok: false, message: tMain('main.catalog.unavailable', { msg: catalogSnapshotPath() }) };
      providers = snapshot.providers;
      source = 'cache';
      fetchedAt = snapshot.fetchedAt;
    }
    const entries = flattenSupportedEntries(providers);
    return {
      ok: true,
      source,
      fetchedAt: fetchedAt ?? '',
      total: entries.length,
      providerCount: Object.keys(providers).length,
      entries,
    };
  });
  // 选中一个目录模型 → 返回模型表单的预填草稿。apiKeySeed 从主进程 env 里按
  // provider.env 声明的变量名探测（与 core 的 resolveApiKey 同语义），找不到给空串。
  ipcMain.handle('work:catalog-prefill', (_event, payload: { providerId?: unknown; modelId?: unknown }) => {
    const providerId = String(payload?.providerId ?? '');
    const modelId = String(payload?.modelId ?? '');
    if (!providerId || !modelId) return { ok: false, message: tMain('main.catalog.unknown'), envKeys: [], apiKeySeed: '' };
    const snapshot = readCatalogSnapshot();
    if (!snapshot) return { ok: false, message: tMain('main.catalog.unknown'), envKeys: [], apiKeySeed: '' };
    const result = buildCatalogPick(snapshot.providers, providerId, modelId);
    if (!result.ok) {
      return { ok: false, message: result.message === 'unsupported' ? tMain('main.catalog.unsupported') : tMain('main.catalog.unknown'), envKeys: result.envKeys, apiKeySeed: '' };
    }
    return result;
  });
  // ── 提供商（端点 + 凭据）──
  // 与 core 的 /provider 命令同一份磁盘契约：~/.mocode/providers/<id>.json。
  // 预设仍完整冗余 baseURL/apiKey，所以这里所有写路径都要考虑「名下预设是否要跟着改」。
  ipcMain.handle('work:list-providers', () => {
    const counts = countPresetsByProvider(modelsDir());
    return {
      ok: true,
      providers: listProviders().map((provider) => summarizeProvider(provider, counts.get(provider.id) ?? 0)),
      // 有未归档预设时 UI 需要提示「可一键归组」，否则用户不知道为什么老模型不在任何提供商下。
      unowned: listPresetFiles(modelsDir()).filter((item) => !item.preset.providerId).length,
    };
  });
  // 读单个提供商（含明文 key）供编辑表单回填；理由同 work:get-model：掩码回填会把掩码存回去。
  ipcMain.handle('work:get-provider', (_event, id: string) => {
    const provider = readProvider(String(id ?? ''));
    if (!provider) return { ok: false, message: tMain('main.provider.notExist', { id: String(id ?? '') }) };
    return { ok: true, provider: { ...provider, apiKeyMasked: maskProviderKey(provider.apiKey) } };
  });
  ipcMain.handle('work:save-provider', (_event, payload: Record<string, unknown>) => {
    const id = String(payload?.id ?? '').trim();
    const previous = id ? readProvider(id) : null;
    const saved = saveProvider({
      id,
      name: String(payload?.name ?? ''),
      baseURL: String(payload?.baseURL ?? ''),
      protocol: String(payload?.protocol ?? 'openai'),
      apiKey: String(payload?.apiKey ?? ''),
      anthropicPromptCache: payload?.anthropicPromptCache !== false,
      ...(previous ? { createdAt: previous.createdAt } : {}),
    });
    if (!saved.ok) return { ok: false, message: tMain(saved.message as Parameters<typeof tMain>[0]) };
    // 改端点或 key 后必须把名下预设重写一遍：预设是冗余存储，不同步就会拿旧 key 请求。
    const synced = syncPresetsToProvider(saved.value, modelsDir());
    if (synced > 0) {
      // 当前激活预设若在同步范围内，运行环境也要跟着换 key。
      const activeName = readActivePreset();
      if (activeName) {
        const activePreset = readWorkPreset(path.join(modelsDir(), `${activeName}.json`));
        if (activePreset?.providerId === saved.value.id) {
          applyPresetEnv(activePreset);
          writeUserConfig(presetConfigPatch(activePreset));
          restartAllAgents();
        }
      }
    }
    const counts = countPresetsByProvider(modelsDir());
    return { ok: true, provider: summarizeProvider(saved.value, counts.get(saved.value.id) ?? 0), synced };
  });
  ipcMain.handle('work:delete-provider', (_event, id: string) => {
    const providerId = String(id ?? '');
    const provider = readProvider(providerId);
    if (!provider) return { ok: false, message: tMain('main.provider.notExist', { id: providerId }) };
    // 不级联删预设：删预设要用户显式确认，这里只断归属。
    const ok = deleteProvider(providerId);
    if (!ok) return { ok: false, message: tMain('main.provider.deleteFail', { id: providerId }) };
    const owned = listPresetFiles(modelsDir()).filter((item) => item.preset.providerId === providerId).length;
    return { ok: true, message: tMain('main.provider.deleted', { id: providerId }), unowned: owned };
  });
  // 拉端点的全部模型（openai 兼容 GET {base}/models；anthropic GET {base}/v1/models 翻页）。
  ipcMain.handle('work:fetch-provider-models', async (_event, payload: Record<string, unknown>) => {
    const id = String(payload?.id ?? '').trim();
    // 支持两种用法：已保存的 id（用磁盘上的 key），或表单里尚未保存的临时端点。
    const stored = id ? readProvider(id) : null;
    const protocol = String(payload?.protocol ?? stored?.protocol ?? 'openai');
    const baseURL = String(payload?.baseURL ?? stored?.baseURL ?? '');
    const apiKey = String(payload?.apiKey ?? stored?.apiKey ?? '');
    const result = await fetchProviderModels({
      protocol: protocol === 'anthropic' ? 'anthropic' : protocol === 'google' ? 'google' : 'openai',
      baseURL,
      apiKey,
    });
    if (!result.ok) return { ok: false, failure: result.failure, message: result.message };
    // 已经添加过的模型要标出来，UI 才能置灰而不是重复添加。
    const existing = new Set(
      listPresetFiles(modelsDir())
        .filter((item) => (id ? item.preset.providerId === id : false))
        .map((item) => item.preset.model),
    );
    return {
      ok: true,
      models: result.models.map((model) => ({ ...model, alreadyAdded: existing.has(model.id) })),
    };
  });
  // 批量添加：一次把勾选的模型写成预设（每个模型一个文件，命名 <providerId>-<modelId>）。
  ipcMain.handle('work:add-provider-models', (_event, payload: Record<string, unknown>) => {
    const id = String(payload?.id ?? '').trim();
    const provider = readProvider(id);
    if (!provider) return { ok: false, message: tMain('main.provider.notExist', { id }) };
    const models = Array.isArray(payload?.models) ? (payload.models as Array<Record<string, unknown>>) : [];
    if (models.length === 0) return { ok: false, message: tMain('main.provider.noModels') };
    const dir = modelsDir();
    const taken = new Set(listPresetFiles(dir).map((item) => item.name));
    const added: string[] = [];
    for (const model of models) {
      const modelId = String(model.id ?? '').trim();
      if (!modelId) continue;
      const contextWindow = Number(model.contextWindow ?? 0);
      const name = uniquePresetNameFor(provider.id, modelId, taken);
      const draft: PresetDraft = {
        provider: provider.protocol,
        baseURL: provider.baseURL,
        apiKey: provider.apiKey,
        model: modelId,
        contextWindow: Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : 128000,
        anthropicPromptCache: provider.anthropicPromptCache,
        reasoningEffort: 'auto',
        providerId: provider.id,
        ...(typeof model.maxTokens === 'number' && model.maxTokens > 0 ? { maxTokens: Math.floor(model.maxTokens) } : {}),
        ...(model.reasoningOptions ? { capabilities: collectCapabilities(model) } : {}),
      };
      try {
        writePresetFile(name, draft);
      } catch (error) {
        return { ok: false, message: tMain('main.preset.writeFail', { msg: (error as Error).message }) };
      }
      taken.add(name);
      added.push(name);
    }
    if (added.length === 0) return { ok: false, message: tMain('main.provider.noModels') };
    // 第一次添加且当前没有激活预设时，顺手把第一个设为当前 —— 与新增模型表单的默认行为一致。
    return { ok: true, added, message: tMain('main.provider.added', { n: added.length }) };
  });
  ipcMain.handle('work:get-media-settings', async () => {
    const { mediaSettingsView } = await import('./media-settings.js');
    return mediaSettingsView(readUserConfig());
  });
  ipcMain.handle('work:set-media-settings', async (_event, payload: unknown) => {
    const { mediaSettingsPatch } = await import('./media-settings.js');
    const current = readUserConfig();
    const result = mediaSettingsPatch(payload, current);
    if (!result.ok) return result;
    const patch = result.patch;
    // Never inherit a credential from a different endpoint via the host's environment.
    for (const kind of ['IMAGE', 'VIDEO']) {
      const key = `MEDIA_${kind}_API_KEY`;
      if (!(key in patch)) patch[key] = current[key] || null;
    }
    try { writeUserConfig(patch); } catch { return { ok: false, error: 'save' }; }
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
    restartAllAgents();
    return { ok: true };
  });
  ipcMain.handle('work:get-settings', () => readSettings());
  // 邮件远程审批 / 定时任务结果邮件：与终端共享 ~/.mocode/config 的同一组 MOCODE_MAIL_* 键。
  ipcMain.handle('work:get-mail-settings', () => parseMailSettings(readUserConfig()));
  ipcMain.handle('work:set-mail-settings', (_event, raw: Partial<MailSettingsView>) => {
    const snapshot = parseMailSettings(readUserConfig());
    const input = raw && typeof raw === 'object' ? { ...raw } : {};
    const guess = guessMailHosts(input.user ?? snapshot.user);
    if (guess) {
      if (!(input.smtpHost ?? snapshot.smtpHost).trim()) input.smtpHost = guess.smtp;
      if (!(input.imapHost ?? snapshot.imapHost).trim()) input.imapHost = guess.imap;
    }
    const patch = mailSettingsPatch(input, snapshot);
    try { writeUserConfig(patch); } catch (error) { return { ok: false, message: tMain('main.mail.writeFail', { msg: (error as Error).message }), settings: snapshot }; }
    // 非空值同步到本进程 env，重启后的 host / 定时任务子进程读同一份 config。
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete process.env[key];
      else process.env[key] = value;
    }
    // host 启动时固化邮箱配置：空闲实例换代，运行中的下一轮生效（不会打断正在跑的任务）。
    restartAllAgents();
    return { ok: true, settings: parseMailSettings(readUserConfig()) };
  });
  ipcMain.handle('work:test-mail', () => testConfiguredMail());
  ipcMain.handle('work:set-settings', (_event, patch: Record<string, unknown>) => {
    if (!patch || typeof patch !== 'object') return readSettings();
    if (isPetCharacter(patch.petCharacter)) {
      writeUserConfig({ MOCODE_PET_CHARACTER: patch.petCharacter });
      process.env.MOCODE_PET_CHARACTER = patch.petCharacter;
      desktopPet.setCharacter(patch.petCharacter);
    }
    if (typeof patch.desktopPet === 'boolean') {
      writeUserConfig({ MOCODE_DESKTOP_PET: String(patch.desktopPet) });
      process.env.MOCODE_DESKTOP_PET = String(patch.desktopPet);
      desktopPet.setEnabled(patch.desktopPet);
      desktopPet.update(state.tasks);
    }
    const configPatch: Record<string, string> = {};
    for (const [key, value] of Object.entries(patch)) {
      const def = SETTING_TOGGLES[key as SettingKey];
      if (!def || typeof value !== 'boolean') continue;
      configPatch[def.env] = value ? 'true' : 'false';
      process.env[def.env] = value ? 'true' : 'false';
    }
    if (Object.keys(configPatch).length) {
      try { writeUserConfig(configPatch); }
      catch (error) { console.error('[settings] failed to write ~/.mocode/config:', error); }
      // host 启动时固化了 env 快照 —— 与切模型同理，全员重启才能生效。
      restartAllAgents();
      broadcastState();
    }
    return readSettings();
  });
  ipcMain.handle('work:embedding-status', () => memoryEmbedding().status());
  ipcMain.handle('work:embedding-action', (_event, action: EmbeddingAction, modelId?: string) => {
    const service = memoryEmbedding();
    if (!['download', 'enable', 'disable', 'remove', 'cancel'].includes(action) ||
        (modelId !== undefined && typeof modelId !== 'string')) {
      return { ok: false, message: 'invalid-action', status: service.status() };
    }
    return service.action(action, modelId);
  });
  // ── 语音输入（本地 ASR）──────────────────────────────────────
  // 模型不进安装包：用户在设置里显式开启后才下载到 userData。
  // 这里只做薄封装，下载/校验/推理细节全在 voice/asr.ts。
  ipcMain.handle('work:voice-options', () => ({ selected: voice.selected, options: voice.options() }));
  ipcMain.handle('work:voice-select', (event, name: string) => {
    if (event.sender !== windowRef?.webContents || event.senderFrame !== event.sender.mainFrame || typeof name !== 'string') return { ok: false };
    try {
      voice.select(name);
      return { ok: true };
    } catch { return { ok: false, message: '无法保存语音模型下载源' }; }
  });
  ipcMain.handle('work:voice-status', () => ({
    selected: '', // 识别固定本地；下载源仅由 voice-options 返回。
    ...voiceModelStatus(),
    downloading: isDownloading(),
  }));
  ipcMain.handle('work:voice-model-download', async () => {
    if (isDownloading()) return { ok: false, message: tMain('voice.errBusy'), status: voiceModelStatus() };
    try {
      const status = await downloadVoiceModel((progress: VoiceDownloadProgress) => {
        pushRenderer('work:voice-progress', progress);
      }, voice.selected);
      // 下载完立刻预热：recognizer 构建要 1–2s（加载 onnxruntime + 226MB 权重），
      // 放在用户第一次按住麦克风时说这句话才建，第一句必然卡顿。
      warmUpRecognizer();
      return { ok: true, status };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 取消不是错误：UI 按 cancelled 收尾，别弹红色 toast。
      if (message === 'cancelled') return { ok: false, cancelled: true, status: voiceModelStatus() };
      return { ok: false, message, status: voiceModelStatus() };
    }
  });
  ipcMain.handle('work:voice-model-cancel', () => {
    cancelVoiceDownload();
    return { ok: true };
  });
  ipcMain.handle('work:voice-model-remove', () => {
    if (isDownloading()) cancelVoiceDownload();
    return { ok: true, status: removeVoiceModel() };
  });
  // 识别。renderer 传 16kHz 单声道 Float32（WebAudio 直接给的就是它）。
  // 同步解码放在 setImmediate 外面会卡住主进程消息循环 → 用 Promise 包一层不够，
  // 必须让出事件循环再跑，否则下载进度/窗口重绘会在识别的几百毫秒里冻住。
  ipcMain.handle('work:voice-transcribe', async (event, payload: { samples?: Float32Array; sampleRate?: number; selected?: string }) => {
    if (event.sender !== windowRef?.webContents || event.senderFrame !== event.sender.mainFrame || (payload?.selected ?? '') !== '') {
      return { ok: false, message: '语音模型已切换，请重新录音' };
    }
    const samples = payload?.samples;
    const sampleRate = Number(payload?.sampleRate ?? 16000);
    if (!(samples instanceof Float32Array) || samples.length === 0) {
      return { ok: false, message: tMain('voice.errNoAudio') };
    }
    const status = voiceModelStatus();
    if (!status.ready) return { ok: false, message: tMain('voice.errNoModel') };
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const text = transcribe(samples, Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 16000);
      return { ok: true, text };
    } catch (error) {
      console.error('[voice] transcribe failed:', error);
      return { ok: false, message: tMain('voice.errTranscribe') };
    }
  });
  // ── Skill 市场 / 扩展管理 ──────────────────────────────────────
  // skill 热重载由 core 的 skillsScanSignature 处理，装完即生效，无需重启 host；
  // MCP 配置在 host 启动时固化，增删改后必须 restartAllAgents()。
  ipcMain.handle('work:skills-list', (_event, projectRoot?: string) => listInstalledSkills(typeof projectRoot === 'string' && projectRoot ? projectRoot : undefined));
  ipcMain.handle('work:skill-import-folder', () => importSkillsFromFolder());
  ipcMain.handle('work:skill-import-zip', () => importSkillsFromZip());
  ipcMain.handle('work:skill-import-git', (_event, url: string) => {
    if (typeof url !== 'string' || !url.trim()) return { ok: false, message: tMain('extensions.gitUrlRequired'), installed: [] };
    // 直接从 git URL 导入：克隆到市场缓存 → 扫描 → 安装（与市场共用同一条链路）
    return loadSkillMarket(url, true).then((loaded) => {
      if (!loaded.ok) return { ok: false, message: loaded.message ?? tMain('extensions.marketLoadFailed'), installed: [] };
      if (!loaded.skills.length) return { ok: false, message: tMain('extensions.noSkillsInRepo'), installed: [] };
      return installFromMarket(url, loaded.skills[0]!.relDir).then(async (first) => {
        // 仓库里不止一个 skill 时把其余的一并装上（显式给 URL = 用户想要整个仓库）
        const rest = loaded.skills.slice(1);
        if (!rest.length) return first;
        const results = [first];
        for (const skill of rest) results.push(await installFromMarket(url, skill.relDir));
        const ok = results.some((r) => r.ok);
        const installed = results.flatMap((r) => r.installed);
        return { ok, message: ok ? tMain('extensions.installedCount', { n: installed.length }) : first.message, installed };
      });
    });
  });
  ipcMain.handle('work:skills-market-load', (_event, payload: { url?: string; refresh?: boolean }) => {
    const url = typeof payload?.url === 'string' ? payload.url : '';
    return loadSkillMarket(url, payload?.refresh === true);
  });
  ipcMain.handle('work:skill-install-market', (_event, payload: { url?: string; relDir?: string }) => {
    const url = typeof payload?.url === 'string' ? payload.url : '';
    const relDir = typeof payload?.relDir === 'string' ? payload.relDir : '';
    return installFromMarket(url, relDir);
  });
  ipcMain.handle('work:skill-delete', (_event, dir: string, projectRoot?: string) => {
    if (typeof dir !== 'string' || !dir) return { ok: false, message: tMain('extensions.invalidParam') };
    return deleteSkill(dir, typeof projectRoot === 'string' && projectRoot ? projectRoot : undefined);
  });
  ipcMain.handle('work:skill-open', (_event, dir: string) => {
    if (typeof dir === 'string' && dir) openSkillFolder(dir);
    return true;
  });
  // ── MCP 接入 ──────────────────────────────────────────────────
  ipcMain.handle('work:mcp-list', () => listMcpServers());
  ipcMain.handle('work:mcp-save', (_event, payload: { name?: unknown; originalName?: unknown; draft?: unknown }) => {
    const name = String(payload?.name ?? '');
    const originalName = typeof payload?.originalName === 'string' && payload.originalName ? payload.originalName : undefined;
    const draft = (payload?.draft ?? {}) as Parameters<typeof saveMcpServer>[1];
    const result = saveMcpServer(name, draft, originalName);
    if (result.ok) restartAllAgents(); // host 启动时固化 MCP 配置，改完必须重启才生效
    return result;
  });
  ipcMain.handle('work:mcp-delete', (_event, name: string) => {
    const result = deleteMcpServer(String(name ?? ''));
    if (result.ok) restartAllAgents();
    return result;
  });
  ipcMain.handle('work:mcp-toggle', (_event, name: string, disabled: boolean) => {
    const result = toggleMcpServer(String(name ?? ''), disabled === true);
    if (result.ok) restartAllAgents();
    return result;
  });
  ipcMain.handle('work:mcp-import-json', (_event, text: string) => {
    const result = importMcpJson(String(text ?? ''));
    if (result.ok) restartAllAgents();
    return result;
  });
  ipcMain.handle('work:mcp-config-path', () => mcpConfigPath());
  ipcMain.handle('work:list-branches', async () => {
    const project = selectedProject();
    const res = await runCommand(project.root, 'git', ['branch', '--format', '%(refname:short)']);
    if (!res.ok) return { ok: false, message: tMain('main.branches.fail', { msg: (res.stderr || tMain('git.unavailable')) }), current: project.branch, branches: [] };
    const branches = res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    return { ok: true, message: '', current: project.branch, branches };
  });
  ipcMain.handle('work:switch-branch', async (_event, branch: string) => {
    if (typeof branch !== 'string' || !branch) return { ok: false, message: tMain('main.preset.nameFrom') };
    const project = selectedProject();
    const res = await runCommand(project.root, 'git', ['checkout', branch]);
    if (!res.ok) return { ok: false, message: tMain('main.branch.switchFail', { msg: (res.stderr || res.stdout) }) };
    const updated = { ...project, branch: await branchAt(project.root) };
    state.projects = state.projects.map((p) => (p.id === project.id ? updated : p));
    state.selectedProjectId = updated.id;
    saveState();
    broadcastState();
    return { ok: true, message: tMain('main.branch.switched', { branch: updated.branch }), branch: updated.branch };
  });
  ipcMain.on('work:set-theme', (_event, theme: 'light' | 'dark' | 'system') => applyThemeBackground(theme));
  // 渲染层只同步**符号色**（按钮图标的深浅）；底色恒为透明，由 CSS .titlebar 供给。
  // 历史：这里以前还会收 bg，于是「主进程硬编码 hex」和「渲染层实测 oklch 回传」两套颜色
  // 互相追 —— 任一条链路失效（旧构建里 canvas 读色对 oklch 返回 null）按钮区就停在硬编码值，
  // 深色主题下标题栏右端明显两块色。现在颜色只有一个来源，就没有能对不齐的地方。
  ipcMain.on('work:set-titlebar-overlay', (_event, colors: { bg?: string; symbol?: string }) => {
    if (process.platform !== 'win32' || !windowRef || windowRef.isDestroyed()) return;
    if (!colors?.symbol) return;
    try { windowRef.setTitleBarOverlay({ color: TRANSPARENT_OVERLAY, symbolColor: colors.symbol, height: 37 }); }
    catch { /* 某些平台/版本不支持动态 overlay，静默即可 */ }
  });
  ipcMain.on('work:show-menu', (event, menuId: string, clientX: number, clientY: number) => {
    if (!['file', 'edit', 'view', 'help'].includes(menuId) || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
    const targetWindow = BrowserWindow.fromWebContents(event.sender);
    const submenu = appMenu?.getMenuItemById(menuId)?.submenu;
    if (!targetWindow || !submenu) return;
    const bounds = targetWindow.getBounds();
    submenu.popup({ window: targetWindow, x: bounds.x + Math.round(clientX), y: bounds.y + Math.round(clientY) });
  });
  ipcMain.on('work:agent-send', (_event, value: Record<string, unknown>) => handleAgentSend(value));
  /**
   * 面板命令（会话 / 回滚 / 改动 / 用量 / 记忆 / 设置）。
   *
   * 与 run 的关键差别：requestId 是渲染层生成的 `panel-*`，**不是任务 id**。
   * 所以这里不回任何任务状态，只把命令转给当前任务的 host，由 host 用同一个 id 回
   * `*_report` 事件；渲染层按 id 配对自己的 pending 表。
   *
   * 路由目标跟随「当前选中的任务」：会话列表、回滚轮次、记忆库都挂在那个工作空间的
   * host 上，换任务就是换 workspace —— 这是唯一正确的归属。
   */
  // 一个工作空间可能含多个仓库（嵌套仓库/子模块/工作树）；面板先拿这份清单再按仓库操作。
  ipcMain.handle('work:git-repos', async (_event, payload: Record<string, unknown>) => {
    const project = gitWorkspace(payload);
    if (!project) return { ok: false, repos: [], message: tMain('main.task.projectNotExist') };
    // 手动刷新 / 重开面板带 force：作废发现缓存，刚新建的仓库能立刻出现。
    // 5 秒轮询不带 force，否则缓存形同虚设（每次又回到 1 秒级的全量发现）。
    if (payload?.force === true) invalidateRepoDiscovery();
    return gitRepos(project.root);
  });
  ipcMain.handle('work:cancel-code-review', (_event, ownerId: string, taskId: string) =>
    agents.get(ownerId)?.cancelCodeReview(taskId) ?? false);
  ipcMain.handle('work:review-repos', (_event, input: Record<string, unknown>) => {
    const project = gitWorkspace(input);
    if (!project || project.id !== input.projectId) return { ok: false, repos: [], message: tMain('main.task.projectNotExist') };
    return reviewRepos(project.root);
  });
  ipcMain.handle('work:review', (event, input: Record<string, unknown>) => {
    const project = gitWorkspace(input);
    const invalid = { ok: false, message: tMain('main.task.projectNotExist') };
    if (!project || project.id !== input.projectId || typeof input.id !== 'string' || !input.id) return invalid;
    const key = JSON.stringify([event.sender.id, project.id, input.id]);
    const existing = [...pendingReviews].find(([, pending]) => pending.key === key);
    const { action, scope } = input;
    if (action === 'cancel') {
      if (existing) finishReview(existing[0], { ok: false, message: 'Cancelled' }, true);
      return { ok: true };
    }
    if (existing || (action !== 'start' && action !== 'preview') || (scope !== 'all' && scope !== 'staged')) return invalid;
    const selected = input.repos === undefined ? [input.repo] : input.repos;
    if (!Array.isArray(selected) || !selected.length || selected.length > 20 || selected[0] !== input.repo) return invalid;
    for (const repo of selected) {
      if (typeof repo !== 'string' || !path.isAbsolute(repo) || repo.length > 32_768 || repo.includes('\0')) return invalid;
    }
    let followUp: { previousId: string; ignored: number[] } | undefined;
    if (input.followUp !== undefined) {
      const badFollowUp = { ok: false, message: input.language === 'en-US' ? 'Invalid follow-up request' : '复核请求无效' };
      if (action !== 'start' || !input.followUp || typeof input.followUp !== 'object' || Array.isArray(input.followUp)) return badFollowUp;
      const { previousId, ignored } = input.followUp as Record<string, unknown>;
      if (typeof previousId !== 'string' || !previousId.trim() || !Array.isArray(ignored) ||
          !ignored.every(index => Number.isSafeInteger(index) && index >= 0) || new Set(ignored).size !== ignored.length) return badFollowUp;
      followUp = { previousId, ignored };
    }
    const id = `inspector-review-${randomUUID()}`;
    const failure = { ok: false, message: tMain('main.host.commFailed') };
    // 在异步仓库校验之前登记；取消或删除工作空间后不再唤醒 host。
    return new Promise<Record<string, unknown>>((resolve) => {
      const timer = setTimeout(() => finishReview(id, { ok: false, message: 'Review timed out' }, true),
        action === 'preview' ? 60_000 : 900_000);
      const pending: PendingReview = { projectId: project.id, key, agent: null, resolve, timer };
      pendingReviews.set(id, pending);
      void Promise.all(selected.map(repoRoot => repoFor(project, { repoRoot }))).then(async roots => {
        if (!pendingReviews.has(id)) return;
        if (!roots.every((root): root is string => !!root) || gitWorkspace(input)?.root !== project.root) return finishReview(id, invalid);
        const keys = roots.map(root => process.platform === 'win32' ? root.toLowerCase() : root);
        if (new Set(keys).size !== roots.length) return finishReview(id, invalid);
        pending.agent = ensureProjectAgent(project, true);
        pending.sent = pending.agent.send({ id, type: 'review', action, scope, root: roots[0], followUp,
          ...(input.repos !== undefined && { roots }),
          fingerprint: typeof input.fingerprint === 'string' ? input.fingerprint : undefined,
          language: input.language === 'en-US' ? 'en-US' : 'zh-CN' });
        if (!await pending.sent) finishReview(id, failure);
      }).catch(() => finishReview(id, failure));
    });
  });
  ipcMain.handle('work:git-status', async (_event, payload: Record<string, unknown>) => {
    const project = gitWorkspace(payload);
    if (!project) return { ok: false, message: tMain('main.task.projectNotExist') };
    const root = await repoFor(project, payload);
    return root ? gitStatus(root) : { ok: false, message: tMain('main.task.projectNotExist') };
  });
  ipcMain.handle('work:git-diff', async (_event, payload: Record<string, unknown>) => {
    const project = gitWorkspace(payload);
    if (!project || typeof payload.path !== 'string' || typeof payload.staged !== 'boolean') return { ok: false, message: tMain('main.task.projectNotExist') };
    const root = await repoFor(project, payload);
    return root ? gitDiff(root, payload.path, payload.staged) : { ok: false, message: tMain('main.task.projectNotExist') };
  });
  ipcMain.handle('work:git-stage', async (_event, payload: Record<string, unknown>) => {
    const project = gitWorkspace(payload);
    const paths = payload.paths;
    if (!project || (paths !== undefined && (!Array.isArray(paths) || paths.some((item) => typeof item !== 'string')))) return { ok: false, message: tMain('main.task.projectNotExist') };
    const root = await repoFor(project, payload);
    return root ? stageFiles(root, paths as string[] | undefined) : { ok: false, message: tMain('main.task.projectNotExist') };
  });
  ipcMain.handle('work:git-unstage', async (_event, payload: Record<string, unknown>) => {
    const project = gitWorkspace(payload);
    const paths = payload.paths;
    if (!project || (paths !== undefined && (!Array.isArray(paths) || paths.some((item) => typeof item !== 'string')))) return { ok: false, message: tMain('main.task.projectNotExist') };
    const root = await repoFor(project, payload);
    return root ? unstageFiles(root, paths as string[] | undefined) : { ok: false, message: tMain('main.task.projectNotExist') };
  });
  /** 撤回：只还原 Git 已跟踪文件（未跟踪新文件不在管辖内，服务层会过滤掉）。 */
  ipcMain.handle('work:git-discard', async (_event, payload: Record<string, unknown>) => {
    const project = gitWorkspace(payload);
    const paths = payload.paths;
    if (!project || (paths !== undefined && (!Array.isArray(paths) || paths.some((item) => typeof item !== 'string')))) return { ok: false, message: tMain('main.task.projectNotExist') };
    const root = await repoFor(project, payload);
    return root ? discardFiles(root, paths as string[] | undefined) : { ok: false, message: tMain('main.task.projectNotExist') };
  });
  ipcMain.handle('work:git-commit', async (_event, payload: Record<string, unknown>) => {
    const project = gitWorkspace(payload);
    if (!project || typeof payload.message !== 'string') return { ok: false, message: tMain('main.task.projectNotExist') };
    const root = await repoFor(project, payload);
    return root ? commitStaged(root, payload.message) : { ok: false, message: tMain('main.task.projectNotExist') };
  });
  /**
   * 历史视图（只读）：提交列表分页、某提交改动的文件、某提交里某个文件的内容 + diff。
   * 与其它 `work:git-*` 同一套目标解析 —— 仓库必须属于这个工作空间，渲染层不能借它读任意目录。
   */
  ipcMain.handle('work:git-log', async (_event, payload: Record<string, unknown>) => {
    const project = gitWorkspace(payload);
    if (!project) return { ok: false, commits: [], truncated: false, message: tMain('main.task.projectNotExist') };
    const root = await repoFor(project, payload);
    if (!root) return { ok: false, commits: [], truncated: false, message: tMain('main.task.projectNotExist') };
    const limit = Number.isFinite(Number(payload.limit)) ? Number(payload.limit) : undefined;
    const skip = Number.isFinite(Number(payload.skip)) ? Number(payload.skip) : undefined;
    return gitLog(root, { limit, skip });
  });
  ipcMain.handle('work:git-commit-files', async (_event, payload: Record<string, unknown>) => {
    const project = gitWorkspace(payload);
    if (!project || typeof payload.sha !== 'string') return { ok: false, files: [], message: tMain('main.task.projectNotExist') };
    const root = await repoFor(project, payload);
    return root ? gitCommitFiles(root, payload.sha) : { ok: false, files: [], message: tMain('main.task.projectNotExist') };
  });
  ipcMain.handle('work:git-commit-file', async (_event, payload: Record<string, unknown>) => {
    const project = gitWorkspace(payload);
    if (!project || typeof payload.sha !== 'string' || typeof payload.path !== 'string') return { ok: false, message: tMain('main.task.projectNotExist') };
    const root = await repoFor(project, payload);
    return root ? gitCommitFile(root, payload.sha, payload.path) : { ok: false, message: tMain('main.task.projectNotExist') };
  });
  /**
   * 浏览器面板：视图是主进程的原生 WebContentsView（见 browser-host.ts）。
   * 渲染层只负责量出 stage 的矩形、画工具栏；页面本身不经过 DOM，
   * 因为它必须同时是 CDP 里的一个 page 目标，agent 才能接管。
   */
  ipcMain.handle('work:browser-show', (_event, payload: Record<string, unknown>) => {
    const bounds = payload?.bounds as Record<string, unknown> | undefined;
    if (!bounds || !['x', 'y', 'width', 'height'].every((key) => Number.isFinite(Number(bounds[key])))) {
      return { ok: false, message: tMain('main.browser.badBounds') };
    }
    // projectId 必须是我们登记过的空间：不能让渲染层传任意字符串去新建分区。
    const rawProjectId = typeof payload.projectId === 'string' ? payload.projectId : '';
    const projectId = rawProjectId && state.projects.some((item) => item.id === rawProjectId) ? rawProjectId : undefined;
    browserHostFor().show(projectId, {
      x: Number(bounds.x), y: Number(bounds.y), width: Number(bounds.width), height: Number(bounds.height),
    });
    return { ok: true };
  });
  ipcMain.handle('work:browser-hide', () => { browserHost?.hide(); return { ok: true }; });
  ipcMain.handle('work:browser-navigate', (_event, url: string) => {
    if (typeof url !== 'string' || !validatePanelUrl(url)) {
      return { ok: false, message: tMain('main.browser.badUrl') };
    }
    return { ok: browserHostFor().navigate(url) };
  });
  ipcMain.handle('work:browser-agent-viewport', (_event, id: string, start: boolean) => {
    if (typeof id === 'string' && typeof start === 'boolean') browserHost?.agentViewport(id, start);
  });
  ipcMain.handle('work:browser-command', (_event, command: string) => {
    if (command !== 'back' && command !== 'forward' && command !== 'reload') return { ok: false };
    return { ok: browserHostFor().command(command) };
  });
  /**
   * 终端面板：PTY 在主进程（node-pty 是原生模块，渲染进程不 require 它）。
   * projectId 必须是我们登记过的空间 —— 否则渲染层就能让主进程在任意目录起 shell。
   */
  const terminalProjectId = (payload: Record<string, unknown>): string | undefined => {
    const raw = typeof payload.projectId === 'string' ? payload.projectId : '';
    return raw && state.projects.some((item) => item.id === raw) ? raw : undefined;
  };
  ipcMain.handle('work:terminal-open', (_event, payload: Record<string, unknown>) => {
    const size = (payload ?? {}) as Record<string, unknown>;
    return terminalHostFor().open(terminalProjectId(size), Number(size.cols) || 80, Number(size.rows) || 24);
  });
  ipcMain.handle('work:terminal-write', (_event, payload: Record<string, unknown>) => {
    // 单次按键/粘贴串：字符串校验即可，长度上限防一次粘贴几 MB 卡死 ConPTY。
    const data = typeof payload?.data === 'string' ? payload.data : '';
    if (!data || data.length > 200_000) return { ok: false };
    return { ok: terminalHostFor().write(terminalProjectId(payload), data) };
  });
  ipcMain.handle('work:terminal-resize', (_event, payload: Record<string, unknown>) => ({
    ok: terminalHostFor().resize(terminalProjectId(payload), Number(payload?.cols) || 80, Number(payload?.rows) || 24),
  }));
  ipcMain.handle('work:terminal-close', (_event, payload: Record<string, unknown>) => ({
    ok: terminalHostFor().close(terminalProjectId(payload)),
  }));
  ipcMain.handle('work:clipboard-read', () => clipboard.readText());
  // 终端面板复制走这里：渲染层只有 clipboard-sanitized-write 权限，且写失败最常见的原因是
  // 「文档没有焦点」（实测 show 前的窗口 / 焦点在别的 webview 上都会报 Document is not focused）。
  // 主进程写剪贴板没有这两个限制，用户按了复制就一定会进剪贴板。
  ipcMain.handle('work:clipboard-write', (_event, text: unknown) => {
    if (typeof text !== 'string' || !text) return { ok: false };
    // 上限防渲染层一次塞几百 MB 进系统剪贴板。
    if (text.length > 1_000_000) return { ok: false };
    clipboard.writeText(text);
    return { ok: true };
  });
  /**
   * Super Agent 控制面：attach / lane_turn / cancel_run / prepare_integration / integrate_apply。
   *
   * 与 `work:panel` 分开的理由：panel 是「读」请求（会话列表 / diff / 用量），回执走
   * `work:agent-event` 的 `*_report`；这里每条命令都会改变 Run 或工作区，必须走
   * `SupervisorHostClient` 的 typed 命令，且只有执行中的任务才有实例。
   */
  ipcMain.handle('work:supervisor-control', async (_event, value: Record<string, unknown>) => {
    const taskId = typeof value.taskId === 'string' && value.taskId ? value.taskId : state.selectedTaskId;
    const task = taskById(taskId);
    if (!task) return { ok: false, message: tMain('main.task.projectNotExist') };
    if (task.executionMode !== 'supervisor') return { ok: false, message: tMain('main.task.notExist') };
    const agent = ensureSupervisorAgent(task, true);
    const ok = await agent.send(value).catch(() => false);
    return ok ? { ok: true } : { ok: false, message: tMain('main.host.sendFail', { raw: String(value.type ?? '') }) };
  });
  ipcMain.handle('work:panel', async (_event, value: Record<string, unknown>) => {
    const id = typeof value.id === 'string' && value.id ? value.id : randomUUID();
    const type = typeof value.type === 'string' ? value.type : '';
    if (type === 'review' || type === 'cancel_review') return { ok: false, id };
    if (type === 'memory' && (value.action === 'owner_graph' || value.action === 'owner_graph_search')) {
      const query = value.action === 'owner_graph_search' && typeof value.query === 'string' ? value.query.slice(0, 300) : undefined;
      try {
        const result = await readOwnerMemoryGraph(query);
        pushRenderer('work:agent-event', { type: 'event', event: 'memory_report', requestId: id,
          payload: { action: value.action, ...result } });
      } catch {
        return { ok: false, id, message: tMain('main.host.commFailed') };
      }
      return { ok: true, id };
    }
    if (type === 'composer_catalog') {
      const taskId = typeof value.taskId === 'string' ? value.taskId : undefined;
      const projectId = typeof value.projectId === 'string' ? value.projectId : state.selectedProjectId;
      const task = taskById(taskId);
      // Super Agent 会话没有 Skill / MCP 工具面（它只有编排工具），
      // 而且绝不能为它 ensureAgent —— 那会给同一个任务额外起一个单 Agent host。
      if (task?.executionMode === 'supervisor') {
        pushRenderer('work:agent-event', { type: 'event', event: 'composer_catalog', requestId: id, payload: { skills: [], mcpTools: [] } });
        return { ok: true, id };
      }
      const project = taskId ? undefined : state.projects.find((item) => item.id === projectId);
      const agent = task ? ensureAgent(task) : project ? ensureProjectAgent(project, true) : undefined;
      const ok = await agent?.send({ type, id }) ?? false;
      return { ok, id };
    }
    const supported = ['sessions', 'changes', 'usage', 'context_usage', 'memory', 'settings', 'commit_message', 'cancel_commit_message'];
    if (!supported.includes(type)) return { ok: false, id, message: tMain('main.panel.unsupported') };
    if (type === 'cancel_commit_message') {
      if (typeof value.targetId === 'string' && value.targetId) cancelPendingCommitMessage(value.targetId);
      return { ok: true, id, cancelled: true };
    }
    if (type === 'commit_message') {
      const project = gitWorkspace(value);
      if (!project) {
        pushRenderer('work:agent-event', { type: 'error', requestId: id, error: tMain('main.task.projectNotExist') });
        return { ok: false, id };
      }
      // 在读 diff 之前登记：取消/移除空间后，慢 Git 操作返回时不得再启动 host。
      const pending: PendingCommitMessage = { projectId: project.id, agent: null };
      pendingCommitMessages.set(id, pending);
      // 多仓库：diff 必须取点击生成时那个仓库的暂存区，不能一律取工作空间根。
      const repoRoot = await repoFor(project, value);
      if (!repoRoot) {
        pendingCommitMessages.delete(id);
        const message = tMain('main.task.projectNotExist');
        pushRenderer('work:agent-event', { type: 'error', requestId: id, error: message });
        return { ok: false, id, message };
      }
      // 只读取点击生成时的暂存区；工作区剩余修改绝不混入提示词。
      const draft = await stagedDiff(repoRoot);
      if (pendingCommitMessages.get(id) !== pending) return { ok: true, id, cancelled: true };
      if (!draft.ok) {
        pendingCommitMessages.delete(id);
        pushRenderer('work:agent-event', { type: 'error', requestId: id, error: draft.message ?? 'NO_STAGED_CHANGES' });
        return { ok: false, id };
      }
      const currentProject = gitWorkspace(value);
      if (!currentProject || currentProject.id !== project.id) {
        pendingCommitMessages.delete(id);
        const message = tMain('main.task.projectNotExist');
        pushRenderer('work:agent-event', { type: 'error', requestId: id, error: message });
        return { ok: false, id, message };
      }
      const requestedTask = typeof value.taskId === 'string' && value.taskId ? taskById(value.taskId) : undefined;
      const agent = requestedTask ? ensureAgent(requestedTask) : ensureProjectAgent(project);
      pending.agent = agent;
      const command = {
        type, id, diff: draft.diff, stat: draft.stat, files: draft.files, truncated: draft.truncated,
        language: value.language === 'en-US' ? 'en-US' : 'zh-CN',
        // 仓库与分支一并交给 host：一个工作空间可能同时有多个仓库/分支，
        // 提示词里不写明的话模型无法区分这条提交信息属于哪一批改动。
        ...(typeof value.repo === 'string' && value.repo ? { repo: value.repo } : {}),
        ...(draft.branch ? { branch: draft.branch } : {}),
      } as HostCommand;
      pending.sent = agent.send(command).catch(() => false);
      const sent = await pending.sent;
      if (pendingCommitMessages.get(id) !== pending) return { ok: true, id, cancelled: true };
      if (!sent) {
        pendingCommitMessages.delete(id);
        const message = tMain('main.host.commFailed');
        pushRenderer('work:agent-event', { type: 'error', requestId: id, error: message });
        return { ok: false, id, message };
      }
      return { ok: true, id };
    }
    // 全局用量与本机任何工作区/任务都无关：账本就是 ~/.mocode/usage-daily.jsonl。
    // 就地算完直接回执，不为了读一个文件去冷启动 host（≈8s），也让「没有选中任务」时照样能看总量。
    // 只有 session 口径仍走 host —— 它要读某条会话自己的 usage.jsonl，属于那个任务的工作区。
    if (type === 'usage' && value.scope !== 'session') {
      const requested = Number(value.days);
      const days = Number.isFinite(requested) ? Math.min(366, Math.max(1, Math.round(requested))) : 7;
      const summary = summarizeGlobalUsage(readGlobalUsage(), days);
      pushRenderer('work:agent-event', {
        type: 'event',
        event: 'usage_report',
        requestId: id,
        payload: {
          scope: 'global',
          days,
          summary,
          // 热力图窗口 == 统计窗口，与 host 侧 usageCommand 的载荷同形（panels.ts 只认这一份）。
          calendar: { fromDay: summary.fromDay, toDay: summary.toDay, days: summary.byDay },
        },
      });
      return { ok: true, id };
    }
    // 输入栏快照请求携带发起时的任务 id；快速切换任务时不能改发到新选中的 host。
    const requestedTaskId = type === 'context_usage' && typeof value.taskId === 'string' ? value.taskId : undefined;
    const task = taskById(requestedTaskId ?? state.selectedTaskId);
    if (!task) {
      pushRenderer('work:agent-event', { type: 'error', requestId: id, error: tMain('main.panel.noTask') });
      return { ok: false, id };
    }
    // 面板命令不需要「这个任务在跑」状态，但需要它的 host 活着：没实例就地拉起（懒启动）。
    const agent = agents.get(task.id) ?? ensureAgent(task);
    const { taskId: _taskId, ...rest } = value;
    const command: Record<string, unknown> = { ...rest, id };
    void agent.send(command as HostCommand);
    return { ok: true, id };
  });
}

/** 构建（或按当前语言重建）原生应用菜单。切语言后必须调一次 —— 菜单是主进程资源，不随渲染层重绘。 */
function rebuildAppMenu(): void {
  appMenu = Menu.buildFromTemplate([
    { id: 'file', label: tMain('menu.file'), submenu: [{ role: 'close', label: tMain('menu.closeWindow') }] },
    {
      id: 'edit', label: tMain('menu.edit'), submenu: [
        { role: 'undo', label: tMain('menu.undo') }, { role: 'redo', label: tMain('menu.redo') },
        { type: 'separator' },
        // 窗口菜单虽隐藏，原生 role 仍负责 Ctrl/Cmd+C/V 等标准编辑操作；缺失时菜单与快捷键都会失灵。
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    { id: 'view', label: tMain('menu.view'), submenu: [{ role: 'reload', label: tMain('menu.reload') }, { role: 'toggleDevTools', label: tMain('menu.devTools') }] },
    { id: 'help', label: tMain('menu.help'), submenu: [{ label: app.name, enabled: false }] },
  ]);
}

// Windows 上系统通知必须带 AppUserModelID 才会真的弹出来，否则 new Notification() 静默无效
// （「需要人工介入」的提醒就永远到不了用户眼前）。打包后用 electron-builder 的 appId，
// 与开始菜单快捷方式的 AUMID 一致；dev 下退到 electron.exe 自身路径。
if (process.platform === 'win32') app.setAppUserModelId(app.isPackaged ? 'com.mocode.work' : process.execPath);

// 已有任务可能引用数据目录下的临时工作区。继续使用原目录，保留这些绝对路径。
// Electron 启动时可能已经创建新目录，只有项目状态文件能表明新目录已被使用。
if (!app.commandLine.hasSwitch('user-data-dir') && !existsSync(statePath())) {
  const appData = app.getPath('appData');
  const legacyDevData = path.join(appData, 'Electron');
  const legacyUserData = !app.isPackaged && existsSync(path.join(legacyDevData, 'work-projects.json'))
    ? legacyDevData
    : path.join(appData, 'mocode-work');
  if (existsSync(legacyUserData)) {
    app.setPath('userData', legacyUserData);
    app.setPath('sessionData', legacyUserData);
  }
}

// 单实例锁：第二个实例直接退出并把焦点还给已有窗口。不加的话，残留实例还握着
// 用户数据目录里的 GPU/disk 缓存锁，新实例启动时报一串
// 「Unable to move the cache: 拒绝访问 (0x5) / Gpu Cache Creation failed: -2」。
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = windowRef ?? BrowserWindow.getAllWindows()[0];
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

app.whenReady().then(async () => {
  if (!app.isPackaged && existsSync(appIconPath)) app.dock?.setIcon(appIconPath);
  // 首屏之前先把界面语言/主题从 ~/.mocode/config 回填到 process.env：
  // 原生菜单在 whenReady 里就构建了，而 loadMocodeConfig() 要到第一个任务启动才跑 ——
  // 不提前回填的话，config 里写着 en-US 的用户每次重启都会先看到一屏中文菜单。
  for (const key of ['MOCODE_LANGUAGE', 'MOCODE_THEME'] as const) {
    if (process.env[key] !== undefined) continue;
    const value = readUserConfig()[key];
    if (value) process.env[key] = value;
  }
  rebuildAppMenu();
  // 隐藏菜单栏 ≠ 卸载应用菜单：后者会带走标准复制/粘贴快捷键与菜单行为。
  Menu.setApplicationMenu(appMenu);
  state = await loadState();
  ensureLiveProject();
  // 已配对过的手机：启动即静默恢复服务（复用 token+端口），电脑重启后手机自动重连，
  // 不需要用户再进「手机接入」页点一次。失败静默 —— 页面里手动生成二维码仍是兜底。
  if (existsSync(path.join(app.getPath('userData'), 'mobile-pair.json'))) {
    void mobileServerFor().pair().catch(() => { /* 端口被占等异常留给页面手动重试 */ });
  }
  // 远程接入：配好 ngrok 的机器启动即建隧道，手机在任何网络都能连；失败退避重试，不挡启动。
  void startRemoteTunnel(loadRemoteConfig()).catch((error) => {
    console.error('[remote] tunnel start failed:', error);
  });
  // 存量数据修正：旧版接管历史会话时把 updatedAt 写成 now（真机上还成批写坏），
  // 于是「点开看一眼」的旧会话会长期霸占置顶区。启动时用会话文件的 mtime 对账一次。
  try { repairTaskSortKeys(); } catch { /* 修不了就按原数据渲染，排序本身已不再依赖这次修正 */ }
  // 存量清理：旧版「点 + 就落一条任务记录」会留下没人要的空草稿（侧栏显示成「新任务」）。
  // 除当前选中的那条外全部丢弃 —— 启动后用户看到的侧栏就是干净的。
  try { discardEmptyDrafts(state.selectedTaskId); } catch { /* 清理失败不该挡住启动 */ }
  // 上一次进程留下的「运行中」运行记录不可能再有 run 来收尾（内存表随进程消失）。
  try { reconcileScheduleRuns(scheduleStore()); } catch { /* 收敛失败不该挡住启动 */ }
  // 启动时先让 .active 预设覆盖 config 裸键 —— 必须在 agent 启动之前，
  // 否则 host 会带着 config 里那个可能已过时的 LLM_MODEL 启动。
  applyActivePreset();
  // 存量迁移：把已有预设按「协议 + host」归并成提供商并盖上 providerId。
  // 必须早于 installIpc，否则首屏「模型」分区会看到一堆未归档预设、用户以为丢了。
  // 幂等：已有 provider 文件就什么都不做，也不会重复备份。
  try {
    const migrated = migrateProvidersFromPresets({ modelsDir: modelsDir() });
    if (migrated && migrated.presetsUpdated > 0) {
      pushRenderer('work:agent-event', {
        type: 'event', event: 'host_log',
        payload: {
          code: 'providers_migrated',
          message: `[MoCode] ${tMain('main.provider.migrated', { n: migrated.presetsUpdated, k: migrated.created.length })}`,
        },
      });
    }
  } catch { /* 迁移失败不该挡住启动：预设照旧可用，只是不归组 */ }
  // 应用启动即预热上次选中的任务：renderer 启动只 getState 渲染侧栏、不触发 select-task，
  // 不在这里预热的话，用户第一句话落到恢复的任务上时仍要现场冷启动 host（实测 ~8s，开 MCP 更久）。
  // 只预热 selectedTaskId 这一个：没有选中任务时第一句话会新建任务，
  // create-task handler 自己就会预热；猜「最近任务」去预热大概率白烧一个进程。
  const bootTask = state.selectedTaskId ? taskById(state.selectedTaskId) : undefined;
  if (bootTask) {
    if (bootTask.executionMode === 'supervisor') ensureSupervisorAgent(bootTask);
    else ensureAgent(bootTask);
  }
  // MCP 配置兜底：用户没在 shell env / ~/.mocode/config 里指定 MCP_CONFIG_PATH 或
  // MCP_SERVERS 时，把 work-app 托管的 ~/.mocode/mcp.json 设为配置源 —— host 子进程
  // （core 的 readMcpServers）会从 MCP_CONFIG_PATH 读标准 { mcpServers } 格式。
  {
    const cfg = readUserConfig();
    if (!process.env.MCP_CONFIG_PATH && !cfg.MCP_CONFIG_PATH && !process.env.MCP_SERVERS && !cfg.MCP_SERVERS) {
      process.env.MCP_CONFIG_PATH = mcpConfigPath();
    }
  }
  installIpc();
  // 浏览器面板的 CDP 端点：必须在预热 agent 之前就绪，否则第一个任务起的 host 拿不到
  // MOCODE_BROWSER_CDP_URL，browser 工具就会自己再拉一个浏览器（两套登录态）。
  // 起不来只是面板降级（仍可浏览，agent 用独立浏览器），不该挡住启动。
  browserCdpUrl = await resolveBrowserCdpUrl();
  if (!browserCdpUrl) {
    pushRenderer('work:agent-event', {
      type: 'event', event: 'host_log',
      payload: { code: 'browser_cdp_unavailable', message: `[MoCode] ${tMain('toast.browserCdpMissing')}` },
    });
  }
  // 启动即把终端访问过、且确实留有会话的工作空间并入侧栏「空间」——
  // 用户报的「终端会话在 work-app 里看不到」就出在这一步缺失上（此前侧栏只显示手动添加的项目）。
  // 放在 createWindow 之前：首屏 getState 拿到的就是合并后的空间列表，不会先闪一次空侧栏。
  try { await syncWorkspaceRegistry(true); } catch { /* 注册表是增强能力，读不了不能挡住启动 */ }
  createWindow();
  // 存量清理：历史上被 live_usage 撑大的恢复日志（真机 107MB / 25 万行，占 95%）就地瘦身。
  // fire-and-forget —— 维护动作绝不能挡住首屏，也不能和正在写的任务抢主线程。
  void compactRecoveryLogs(recoveryRoot()).then((n) => {
    if (n > 0) pushRenderer('work:agent-event', {
      type: 'event', event: 'host_log',
      payload: { message: `[MoCode] compacted ${n} recovery log(s)` },
    });
  }).catch(() => { /* 清理失败不影响任何功能 */ });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  scheduleTimer = setInterval(() => {
    const now = new Date();
    for (const schedule of allDesktopSchedules()) {
      if (!schedule.enabled || !cronMatches(schedule.cron, now)) continue;
      const last = schedule.lastRunAt ? new Date(schedule.lastRunAt) : null;
      if (last && last.getFullYear() === now.getFullYear() && last.getMonth() === now.getMonth() && last.getDate() === now.getDate() && last.getHours() === now.getHours() && last.getMinutes() === now.getMinutes()) continue;
      scheduleStore().update(schedule.id, { lastRunAt: now.toISOString() });
      try {
        // 定时触发：目标任务还在跑时 launchScheduleRun 会返回 busy，这里直接跳过 ——
        // 定时任务的价值在「定期看一眼」，积压两轮会让同一份上下文连着跑两遍。
        launchScheduleRun(schedule);
      } catch (error) {
        // 单个任务起不来不能拖垮整轮 tick，否则其余定时任务一起静默。
        recordCrash('schedule-tick', error instanceof Error ? (error.stack ?? error.message) : String(error));
      }
    }
  }, 15_000);
  scheduleTimer.unref();
  // 空闲 host 回收：每分钟扫一次，把「终态 + 非当前选中 + 空闲 10 分钟」的实例收掉，
  // 并给常驻实例封顶（见 reapIdleAgents）。unref 让它不阻止进程退出 —— 它不是任何
  // Promise 的唯一推进者，只是一个后台维护动作。
  setInterval(reapIdleAgents, AGENT_REAP_INTERVAL_MS).unref();
});
app.on('child-process-gone', (_event, details) => {
  recordCrash('child-process-gone', `type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`);
});
let hostsStoppedForQuit = false;
let stoppingHostsForQuit = false;
app.on('before-quit', (event) => {
  if (hostsStoppedForQuit || (agents.size === 0 && !mobileServer && !ngrokTunnel)) return;
  event.preventDefault();
  if (stoppingHostsForQuit) return;
  stoppingHostsForQuit = true;
  ngrokTunnel?.stop();
  mobileServer?.stop();
  mobileServer = null;
  void Promise.allSettled([...agents.values()].map((agent) => agent.stop())).then(() => {
    hostsStoppedForQuit = true;
    app.quit();
  });
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
  else for (const agent of agents.values()) void agent.stop();
});
app.on('will-quit', () => {
  // 恢复日志用的是常开 fd：退出前统一收口，Windows 上才不会留着被占用的文件句柄。
  closeAllRecoveryLogs();
  embeddingService?.close();
});
