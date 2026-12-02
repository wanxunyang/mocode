/**
 * `mocode-supervisor-host`：常驻 NDJSON 宿主，为 App 提供 Super Agent 的总控会话与编排控制面。
 *
 * 为什么单独一个宿主进程，而不是给普通 `mocode-agent-host` 加分支：
 *   - 普通 host 的 `history` 是「一个编码会话」的上下文，Supervisor 的 history 是「编排对话」，
 *     两者工具表也不同（后者只有控制面工具）。混在一个进程里，`run` 命令的语义会分叉。
 *   - Supervisor 必须在模型回合**结束之后**继续接收 Worker 事件、处理唤醒、保存会话；
 *     普通 host 的回合边界与它不一致。
 *
 * 与 App 的关系：
 *   - 每个 App 任务起一个宿主（cwd = 项目根），宿主持有 `controller.lock`；
 *   - 关掉 App 只结束宿主进程，Run 的账本与 lane 现场留在盘上，重开用 `attach` 续。
 *
 * stdout 只有 NDJSON 协议事件；任何诊断写 stderr。终端 UI 在这条路径上完全静音。
 */

import { randomUUID } from 'node:crypto';
import readline from 'node:readline';
import path from 'node:path';
import { SupervisorConversation } from '../orchestrator/conversation.js';
import {
  SUPERVISOR_EVENTS,
  SUPERVISOR_PROTOCOL_VERSION,
  parseSupervisorCommand,
  supervisorError,
  supervisorEvent,
  type SupervisorEnvelope,
} from './supervisor-protocol.js';
import {
  buildIntegrationPreview,
  integrationViewFromResults,
  verifyIntegrationPreview,
} from '../orchestrator/integration-preview.js';
import { appendIntegrationLog, integrateRun } from '../orchestrator/integrate.js';
import { muteStdoutOutput } from '../ui/output-sink.js';
import type { AgentHooks } from '../agent/run-contracts.js';
import type { RunView } from '@mocode/protocol/supervisor';
import type { NewOrchestrationEvent, OrchestrationRun } from '../orchestrator/types.js';
import type { SupervisorNotice, SupervisorWake } from '../orchestrator/supervisor.js';

/** 本宿主代次：客户端据此区分「重连」与「同一进程的新事件」。 */
const HOST_BOOT_ID = randomUUID();
const SUPERVISE_ROOT = path.resolve(
  process.argv[2] && !process.argv[2].startsWith('-') ? process.argv[2] : process.cwd(),
);

function write(envelope: SupervisorEnvelope): void {
  process.stdout.write(`${JSON.stringify(envelope)}\n`);
}

function emit(event: string, payload: unknown, requestId?: string): void {
  write(supervisorEvent(event, payload, requestId));
}

function fail(message: string, requestId?: string, code?: string): void {
  write(supervisorError(message, requestId, code));
}

// ── 编排投影：结构事件 → activity + snapshot ─────────────────────────────────

/**
 * 快照节流。
 *
 * `task.progress` 每几百毫秒就来一条，逐条投影会让管道和渲染都过载；而状态变化
 * （开始/完成/失败/审批/收工）必须立刻可见。所以：进度只发 activity，其余事件合并到
 * 下一个 tick 发一份全量快照——同一 tick 内十次变化只产生一份，客户端按 sequence 去重。
 */
const SNAPSHOT_DEBOUNCE_MS = 60;
let snapshotTimer: NodeJS.Timeout | undefined;
const dirtySnapshots = new Map<string, string>();
const lastNotifiedSequence = new Map<string, number>();

/**
 * 高频进度合并：`taskId` → 最后一条消息。
 * 一次 tick 内同一任务的五条 `tool: read_file` 只发第一条和最后一条没有意义——发最后一条即可。
 */
const pendingActivity = new Map<string, { runId: string; taskId?: string; message: string }>();

function scheduleSnapshot(runId: string, workspaceRoot: string): void {
  dirtySnapshots.set(runId, workspaceRoot);
  if (snapshotTimer) return;
  snapshotTimer = setTimeout(() => {
    snapshotTimer = undefined;
    const batch = [...dirtySnapshots.entries()];
    dirtySnapshots.clear();
    for (const [id, root] of batch) flushSnapshot(id, root);
    flushActivity();
  }, SNAPSHOT_DEBOUNCE_MS);
}

function flushActivity(): void {
  const batch = [...pendingActivity.values()];
  pendingActivity.clear();
  for (const item of batch) {
    emit(SUPERVISOR_EVENTS.orchestrationActivity, {
      runId: item.runId,
      hostBootId: HOST_BOOT_ID,
      ...(item.taskId ? { taskId: item.taskId } : {}),
      message: item.message,
    });
  }
}

function flushSnapshot(runId: string, workspaceRoot: string): void {
  const view = conversation?.runView(runId, controllerOf(runId), true);
  if (!view) return;
  // 序号没有前进就不重发：账本事件是唯一事实源，重复投影只会让客户端白做一次合并。
  if (lastNotifiedSequence.get(runId) === view.sequence) return;
  lastNotifiedSequence.set(runId, view.sequence);
  emit(SUPERVISOR_EVENTS.orchestrationSnapshot, { hostBootId: HOST_BOOT_ID, workspaceRoot, view });
}

// ── 宿主状态 ─────────────────────────────────────────────────────────────────

let conversation: SupervisorConversation | null = null;
let closing = false;
/** 当前 Supervisor 回合的 id（= 触发它的 App taskId）：`run_completed` 要带回去。 */
let activeTurnId: string | null = null;
let activeTurnController: AbortController | null = null;
/** 后台唤醒队列：App 侧不抢输入框，排到当前回合之后再跑。 */
const wakeQueue: string[] = [];
let wakePumpRunning = false;

/** 每个 Run 的控制器归属：本进程持有租约即 owned，否则只读。 */
function controllerOf(runId: string): RunView['controller'] {
  if (!conversation) return 'disconnected';
  return conversation.supervisor.findRun(runId) ? 'owned' : 'disconnected';
}

/** 客户端已报过 id 的 Run（attach / snapshot / 派活回执），刷新只针对这些。 */
const knownRuns = new Set<string>();

function noticeToEvent(notice: SupervisorNotice): void {
  const level = notice.level === 'error' ? 'attention' : 'info';
  emit(SUPERVISOR_EVENTS.supervisorNotice, {
    runId: notice.runId,
    level,
    text: notice.text,
    channel: notice.channel,
    createdAt: new Date().toISOString(),
  });
}

/**
 * 被唤醒时**不**自动跑模型回合。
 *
 * 理由（与设计文档一致）：App 里用户的眼睛在总控卡上，自动回合会在他没看的时候消耗 token、
 * 甚至自己继续派活。首版的取舍是「唤醒只通知 + 提供一键查收」，模型回合仍由人触发。
 * 终端的 REPL 相反：它把唤醒当作用户消息排队，因为那个人就盯着那个窗口。
 */
function onWake(wake: SupervisorWake): void {
  emit(SUPERVISOR_EVENTS.supervisorNotice, {
    runId: wake.runId,
    level: 'attention',
    text: wake.prompt.split('\n')[0] ?? `run ${wake.runId} needs you (${wake.reason})`,
    channel: 'event',
    createdAt: new Date().toISOString(),
    wake: { key: wake.key, reason: wake.reason },
  });
  // 队列保留一份：客户端点「查收」时用它的原文跑一轮，保证模型拿到的上下文与终端一致。
  wakeQueue.push(wake.prompt);
  if (wakeQueue.length > 20) wakeQueue.splice(0, wakeQueue.length - 20);
}

async function pumpWakeQueue(): Promise<void> {
  if (wakePumpRunning || !conversation || closing) return;
  wakePumpRunning = true;
  try {
    while (wakeQueue.length > 0 && !closing) {
      const prompt = wakeQueue.shift();
      if (!prompt) break;
      const hooks = buildHooks(`wake-${randomUUID()}`);
      const outcome = await conversation.turn(prompt, hooks);
      if (outcome.aborted) break;
    }
  } finally {
    wakePumpRunning = false;
  }
}

// ── 会话钩子 → 协议事件 ─────────────────────────────────────────────────────

function buildHooks(turnId: string): AgentHooks {
  return {
    onStepStart: () => emit('status', { value: 'thinking' }, turnId),
    onText: (text) => emit('text_delta', { text }, turnId),
    onToolCall: (name) => emit('status', { value: 'preparing_tool', tool: name }, turnId),
    onToolHeader: (call) => emit('tool_started', { id: call.id, name: call.name, arguments: call.arguments }, turnId),
    onToolResult: (call, output) => {
      // 只转发首行摘要：完整输出可能几十万字符，App 的工具卡只显示结论，
      // 需要细节时点开的是 lane 会话/改动视图，而不是这条流。
      const head = output.split('\n').find((line) => line.trim().length > 0) ?? '';
      emit('tool_result', { id: call.id, name: call.name, summary: head.slice(0, 400) }, turnId);
    },
    onToolBatchEnd: () => emit('tool_batch_end', {}, turnId),
    onLiveUsage: (usage) => emit('live_usage', { ...usage }, turnId),
    onModelRetry: (info) => emit('model_retry', { ...info }, turnId),
    onAbort: () => emit('run_aborted', {}, turnId),
    onDone: (elapsedMs, usage) => emit('run_completed', { elapsedMs, usage }, turnId),
  };
}

// ── 命令处理 ─────────────────────────────────────────────────────────────────

async function handleRun(command: Extract<ReturnType<typeof parseSupervisorCommand>, { type: 'run' }>): Promise<void> {
  if (!conversation) return fail('Supervisor is not initialized yet.', command.id);
  if (closing) return fail('Supervisor host is closing.', command.id);
  // App 的会话 id = taskId：同一任务的多条消息共用同一个 turnId，客户端才能把流式片段归位。
  activeTurnId = command.id;
  const controller = new AbortController();
  activeTurnController = controller;
  emit('run_started', { sessionId: conversation.sessionId, root: conversation.supervisor.root }, command.id);
  try {
    const outcome = await conversation.turn(
      attachPrompt(command.prompt, command.attachments),
      buildHooks(command.id),
      controller.signal,
    );
    if (outcome.aborted) emit('run_aborted', {}, command.id);
    else if (!outcome.ok) fail(outcome.error ?? 'Supervisor turn failed', command.id, 'TURN_FAILED');
    // 一轮结束不重建整机快照：编排变化已由结构事件驱动，这里只刷新本客户端已知的 Run。
    refreshKnownRuns();
  } finally {
    if (activeTurnController === controller) activeTurnController = null;
    if (activeTurnId === command.id) activeTurnId = null;
  }
  // 回合跑完再顺一遍唤醒队列：模型自己可能又等来了新事件。
  void pumpWakeQueue();
}

/** 附件与普通 Host 同形态：图片拼成 image_url，文本拼成「提取文本」段。 */
function attachPrompt(
  prompt: string,
  attachments: Array<{ name: string; dataUrl?: string; text?: string; truncated?: boolean }> | undefined,
): string {
  if (!attachments || attachments.length === 0) return prompt;
  const blocks = attachments.map((attachment) => {
    if (attachment.dataUrl) return `[附件图片 ${attachment.name}]\n${attachment.dataUrl}`;
    return (
      `用户附件 ${JSON.stringify(attachment.name)} 的提取文本如下。` +
      `${attachment.truncated ? '（内容已截断，仅提供前 100000 字符）' : ''}\n\n${attachment.text ?? ''}`
    );
  });
  return `${prompt}\n\n${blocks.join('\n\n')}`;
}

async function handleApproval(
  command: Extract<ReturnType<typeof parseSupervisorCommand>, { type: 'approval' }>,
): Promise<void> {
  if (!conversation) return fail('Supervisor is not initialized yet.', command.id);
  const answer = conversation.supervisor.answerApproval(command.approvalId, command.action, command.value);
  const ok = !/no longer pending/.test(answer);
  if (!ok) return fail(answer, command.id, 'APPROVAL_NOT_PENDING');
  emit(SUPERVISOR_EVENTS.supervisorNotice, {
    level: 'info',
    text: answer,
    channel: 'event',
    createdAt: new Date().toISOString(),
  });
  refreshKnownRuns();
}

/**
 * 恢复控制权。
 *
 * 语义边界（踩过的坑）：`attach` 只拿租约与真实投影。
 *   - `idle` 可以重新驱动（调度器会接着跑）；
 *   - `awaiting_user` **不**自动续跑：那是「等人决定」的状态，替人按继续等于替他拍板；
 *   - 崩溃时仍在跑的 task 交给调度器的恢复规则记 `interrupted`，不由 attach 静默续跑。
 */
async function handleAttach(
  command: Extract<ReturnType<typeof parseSupervisorCommand>, { type: 'attach' }>,
): Promise<void> {
  if (!conversation) return fail('Supervisor is not initialized yet.', command.id);
  const found = conversation.supervisor.findRun(command.runId);
  if (!found) return fail(`run ${command.runId} was not found in any known workspace.`, command.id, 'RUN_NOT_FOUND');
  const view = conversation.runView(command.runId, 'owned', true);
  if (!view) return fail(`run ${command.runId} could not be projected.`, command.id, 'RUN_NOT_FOUND');
  knownRuns.add(command.runId);
  // 先回快照再回执：客户端的界面渲染不依赖回执顺序，但恢复时必须先有快照可画。
  emit(SUPERVISOR_EVENTS.orchestrationSnapshot, {
    hostBootId: HOST_BOOT_ID,
    workspaceRoot: found.workspaceRoot,
    view,
    resumed: true,
  });
  emit('control_result', { action: 'attach', runId: view.runId, status: view.status, phase: view.phase }, command.id);
}

function handleSnapshot(command: Extract<ReturnType<typeof parseSupervisorCommand>, { type: 'snapshot' }>): void {
  if (!conversation) return fail('Supervisor is not initialized yet.', command.id);
  const found = conversation.supervisor.findRun(command.runId);
  if (!found) return fail(`run ${command.runId} was not found in any known workspace.`, command.id, 'RUN_NOT_FOUND');
  const view = conversation.runView(command.runId, 'owned', true);
  if (!view) return fail(`run ${command.runId} could not be projected.`, command.id, 'RUN_NOT_FOUND');
  knownRuns.add(command.runId);
  emit(SUPERVISOR_EVENTS.orchestrationSnapshot, {
    hostBootId: HOST_BOOT_ID,
    workspaceRoot: found.workspaceRoot,
    view,
  });
}

async function handleLaneTurn(
  command: Extract<ReturnType<typeof parseSupervisorCommand>, { type: 'lane_turn' }>,
): Promise<void> {
  if (!conversation) return fail('Supervisor is not initialized yet.', command.id);
  try {
    const note = await conversation.supervisor.laneTurn(command.kind, {
      runId: command.runId,
      lane: command.lane,
      text: command.text,
    });
    emit('control_result', { action: 'lane_turn', kind: command.kind, lane: command.lane, note }, command.id);
    refreshRun(command.runId);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), command.id, 'LANE_TURN_FAILED');
  }
}

async function handleCancelRun(
  command: Extract<ReturnType<typeof parseSupervisorCommand>, { type: 'cancel_run' }>,
): Promise<void> {
  if (!conversation) return fail('Supervisor is not initialized yet.', command.id);
  try {
    const note = await conversation.supervisor.cancel(command.runId);
    emit('control_result', { action: 'cancel_run', note }, command.id);
    refreshRun(command.runId);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), command.id, 'CANCEL_FAILED');
  }
}

/**
 * 归档并预览。
 *
 * **有副作用**：逐条关闭可选交付的 lane（导出 patch、归档会话、可能删除 worktree），
 * 然后跑 dry-run。取消合入不会重开 lane——这是文档里明确过的取舍，界面上必须先说清。
 */
async function handlePrepareIntegration(
  command: Extract<ReturnType<typeof parseSupervisorCommand>, { type: 'prepare_integration' }>,
): Promise<void> {
  if (!conversation) return fail('Supervisor is not initialized yet.', command.id);
  const found = conversation.supervisor.findRun(command.runId);
  if (!found) return fail(`run ${command.runId} was not found in any known workspace.`, command.id, 'RUN_NOT_FOUND');
  if (found.store.current.status === 'running') {
    return fail(
      `run ${command.runId} is still running; wait for it to idle or cancel it before archiving.`,
      command.id,
      'RUN_BUSY',
    );
  }
  const closed: string[] = [];
  const errors: string[] = [];
  for (const lane of Object.values(found.store.current.lanes ?? {})) {
    if (lane.closed || !lane.worktreePath) continue;
    try {
      await conversation.supervisor.closeLane(command.runId, lane.id);
      closed.push(lane.id);
    } catch (error) {
      errors.push(`${lane.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // 重新读账本：closeLane 会推进序号，预览必须基于关闭后的状态。
  const refreshed = conversation.supervisor.findRun(command.runId);
  if (!refreshed) return fail(`run ${command.runId} disappeared during archiving.`, command.id, 'RUN_NOT_FOUND');
  const preview = buildIntegrationPreview(refreshed.store.current);
  conversation.rememberPreview(command.runId, preview.token);
  const view = conversation.runView(command.runId, 'owned', true);
  emit(SUPERVISOR_EVENTS.integrationReport, {
    runId: command.runId,
    hostBootId: HOST_BOOT_ID,
    archivedLanes: closed,
    archiveErrors: errors,
    preview: preview.view,
    view,
  });
  emit('control_result', { action: 'prepare_integration', previewToken: preview.token, archived: closed }, command.id);
}

/**
 * 整批合入。
 *
 * 两道闸：`previewToken` 必须在**重新计算**后仍然一致（否则 `INTEGRATION_STALE`），
 * 且计划里任一 lane 冲突就整批不合——半批合入比不合更难收拾。
 */
async function handleIntegrateApply(
  command: Extract<ReturnType<typeof parseSupervisorCommand>, { type: 'integrate_apply' }>,
): Promise<void> {
  if (!conversation) return fail('Supervisor is not initialized yet.', command.id);
  const found = conversation.supervisor.findRun(command.runId);
  if (!found) return fail(`run ${command.runId} was not found in any known workspace.`, command.id, 'RUN_NOT_FOUND');
  const verified = verifyIntegrationPreview(found.store.current, command.previewToken);
  if (!verified.ok) {
    return fail(
      'The integration plan changed since it was previewed; preview again before applying.',
      command.id,
      'INTEGRATION_STALE',
    );
  }
  const blocked = verified.plan.targets.some((target) => target.blocked.length > 0);
  if (blocked) {
    const detail = verified.plan.targets.flatMap((target) => target.blocked).join('; ');
    return fail(`integration blocked: ${detail}`, command.id, 'INTEGRATION_CONFLICT');
  }
  const result = integrateRun(found.store.current, { apply: true });
  appendIntegrationLog(found.store.artifactPath('integration.jsonl'), result);
  conversation.clearPreview(command.runId);
  const view = conversation.runView(command.runId, 'owned', true);
  emit(SUPERVISOR_EVENTS.integrationReport, {
    runId: command.runId,
    hostBootId: HOST_BOOT_ID,
    applied: result.applied,
    results: result.results,
    integration: integrationViewFromResults(verified.plan, result.results, result.applied),
    view,
  });
  emit('control_result', { action: 'integrate_apply', applied: result.applied }, command.id);
}

function refreshRun(runId: string): void {
  const view = conversation?.runView(runId, 'owned', true);
  if (!view) return;
  knownRuns.add(runId);
  lastNotifiedSequence.set(runId, view.sequence);
  emit(SUPERVISOR_EVENTS.orchestrationSnapshot, {
    hostBootId: HOST_BOOT_ID,
    workspaceRoot: view.workspaceRoot,
    view,
  });
}

/**
 * 刷新「客户端已知的那些 Run」，不扫整机。
 *
 * 为什么不去扫全机：`liveRuns()` 要遍历所有登记工作区并逐个 load 账本，实测在这台机器上
 * 要 7–10 秒；放在启动路径上会把第一条命令堵在那几秒后面。App 本来只知道自己的 runId，
 * 由 `attach` / `snapshot` / 派活回执把 id 报进来即可。
 */
function refreshKnownRuns(): void {
  for (const runId of knownRuns) refreshRun(runId);
}

async function handle(command: NonNullable<ReturnType<typeof parseSupervisorCommand>>): Promise<void> {
  switch (command.type) {
    case 'run':
      return handleRun(command);
    case 'cancel':
      if (activeTurnController) {
        activeTurnController.abort(new Error('cancelled by operator'));
        return;
      }
      // 没有在跑的回合时仍然回执：客户端可能因为网络延迟晚收到 cancel。
      return emit('run_aborted', {}, command.id);
    case 'approval':
      return handleApproval(command);
    case 'attach':
      return handleAttach(command);
    case 'snapshot':
      return void handleSnapshot(command);
    case 'lane_turn':
      return handleLaneTurn(command);
    case 'cancel_run':
      return handleCancelRun(command);
    case 'prepare_integration':
      return handlePrepareIntegration(command);
    case 'integrate_apply':
      return handleIntegrateApply(command);
    default:
      return fail('Unsupported supervisor command.', (command as { id?: string }).id);
  }
}

/**
 * 账本事件 → 两条出口。
 *
 * `task.progress` 只更新活动行（合并成一个 tick 一条）；其余事件会改变任务/lane/审批/Run
 * 状态，必须发新投影——界面靠这一份判断「谁在跑、谁在等」。
 */
function onOrchestrationEvent(event: NewOrchestrationEvent, run: OrchestrationRun, workspaceRoot: string): void {
  if (event.type === 'task.progress') {
    pendingActivity.set(`${run.id}:${event.data.taskId}`, {
      runId: run.id,
      taskId: event.data.taskId,
      message: event.data.message,
    });
    // 活动行也走一次 tick：没有快照要发时它不该等 60ms 之外的东西。
    if (!snapshotTimer) {
      snapshotTimer = setTimeout(() => {
        snapshotTimer = undefined;
        flushActivity();
      }, SNAPSHOT_DEBOUNCE_MS);
    }
    return;
  }
  if (event.type === 'lane.checkpoint') return;
  scheduleSnapshot(run.id, workspaceRoot);
}

// ── 启动 ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  // stdout 是 NDJSON 协议通道：layout/contentWrite 的「非 TTY 直接写」兜底会把裸文本灌进来，
  // 客户端 JSON.parse 失败后只能当 diagnostic 丢掉。用户可见反馈一律走事件。
  muteStdoutOutput();

  try {
    conversation = await SupervisorConversation.create({
      root: SUPERVISE_ROOT,
      // App 不弹独立终端：每条 lane 一个窗口在桌面应用里是噪音，也是首版明确不做的。
      watchTerminals: false,
      onNotice: noticeToEvent,
      onWake,
      onOrchestrationEvent,
      onDispatch: (info) => {
        emit(SUPERVISOR_EVENTS.supervisorNotice, {
          runId: info.runId,
          level: 'info',
          text: info.created ? `已新建编排 ${info.runId}` : `已追加到 ${info.runId}`,
          channel: 'activity',
          createdAt: new Date().toISOString(),
          dispatch: info,
        });
        // 派活后立刻推一次投影：客户端不必等下一个 tick 才看到任务卡。
        refreshRun(info.runId);
      },
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), undefined, 'BOOT_FAILED');
    process.exitCode = 1;
    return;
  }

  emit(SUPERVISOR_EVENTS.runtimeReady, {
    protocolVersion: SUPERVISOR_PROTOCOL_VERSION,
    projectRoot: SUPERVISE_ROOT,
    pid: process.pid,
    hostBootId: HOST_BOOT_ID,
    // 首版固定 false：App 不为每条 lane 弹独立终端。
    watchTerminals: false,
  });

  // 恢复时**不**扫全机：App 会针对自己的 runId 发 attach。启动只做握手。
  // （早期版本在这里扫一遍工作区，实测把那台机器上的首条命令堵了 8 秒。）

  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pendingCommands = new Set<Promise<void>>();
  const shutdown = new AbortController();

  for await (const line of input) {
    if (closing) break;
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      fail('Invalid JSON command.');
      continue;
    }
    const command = parseSupervisorCommand(parsed);
    if (!command) {
      fail('Invalid supervisor command.');
      continue;
    }
    const task = handle(command);
    pendingCommands.add(task);
    void task.then(
      () => pendingCommands.delete(task),
      // 单个命令失败不能让宿主死掉：客户端要看到的是错误回执，不是断线。
      () => pendingCommands.delete(task),
    );
  }

  closing = true;
  shutdown.abort(new Error('host input closed'));
  activeTurnController?.abort(new Error('host input closed'));
  await Promise.allSettled([...pendingCommands]);
  if (snapshotTimer) {
    clearTimeout(snapshotTimer);
    snapshotTimer = undefined;
  }
  try {
    await conversation?.close();
  } catch {
    // 关闭路径失败只影响租约释放；账本已经落盘，下次 attach 会接管过期锁。
  }
  emit(SUPERVISOR_EVENTS.hostExit, { reason: 'stdin_closed', hostBootId: HOST_BOOT_ID });
}

process.on('uncaughtException', (error) => {
  // 未捕获异常必须变成一条协议错误 + 退出，否则客户端只能看到管道关闭。
  fail(error instanceof Error ? error.message : String(error), undefined, 'HOST_CRASHED');
  process.exitCode = 1;
});

void main();
