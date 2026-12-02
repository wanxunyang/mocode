// Supervisor 会话内核：`mocode supervise` 对话与 App 总控会话共用这一份。
//
// 为什么抽出来：终端 REPL（./repl.ts）与 `mocode-supervisor-host`（`src/host/supervisor-stdio.ts`）
// 需要完全一致的三件事——**同一个 SupervisorRuntime、同一份 history、同一套回合串行语义**。
// 复制一份的下场是两边对「什么算一轮」「唤醒怎么排队」「会话保存到哪」各自演化，
// 于是同一个问题在 App 里和终端里表现不同。
//
// 边界：本文件只管「一个受约束的对话」。不 import 任何终端 UI（不碰 ui/layout、不读 stdin），
// 也不碰协议信封（序列化在 host 侧）。展示副作用一律经调用方传入的 `AgentHooks`。

import fs from 'node:fs';
import path from 'node:path';
import { createAgentRuntimeContext } from '../agent/runtime-context.js';
import { createRuntime, type Runtime } from '../runtime/index.js';
import { SupervisorRuntime, type SupervisorNotice, type SupervisorWake } from './supervisor.js';
import { createSupervisorTools } from './tools.js';
import { buildSupervisorPrompt } from './supervisor-prompt.js';
import { projectRun } from './projection.js';
import { readLastIntegration } from './integrate.js';
import type { AgentHooks } from '../agent/run-contracts.js';
import type { ChatMessage } from '../llm/index.js';
import type { RunView, RunViewIntegration } from '@mocode/protocol/supervisor';
import type { OrchestrationRun, NewOrchestrationEvent, RunReview, WorkerExecutor } from './types.js';

export interface SupervisorConversationOptions {
  /** Supervisor cwd：`supervise` 的默认工作区，也是工具省略 workspace 时的落点。 */
  root: string;
  /** 额外扫描根。 */
  scanRoots?: readonly string[];
  /** 注入 Worker 执行器（测试用）。 */
  worker?: () => WorkerExecutor;
  /** 派活后是否给每条 lane 开独立终端（App 宿主固定 false）。 */
  watchTerminals?: boolean;
  openTerminal?: (options: {
    title: string;
    args: string[];
    cwd?: string;
  }) => import('./terminal.js').TerminalLaunchResult;
  /** 注入收工判定（测试用）。 */
  review?: (run: OrchestrationRun) => Promise<RunReview>;
  /** 后台事件出口；通道语义见 SupervisorNotice。 */
  onNotice?: (notice: SupervisorNotice) => void;
  /** 后台「该你接手了」。调用方决定立刻跑一轮（终端）还是排进队列（App）。 */
  onWake?: (wake: SupervisorWake) => void;
  /**
   * 每次派活后回调结构化落点（App 用它把 taskId 绑到 runId）。
   * 没有它就只剩「解析 dispatch 的返回文本」这一条路，改一句话就断。
   */
  onDispatch?: (info: { runId: string; workspaceRoot: string; taskId?: string; created: boolean }) => void;
  /**
   * 结构化的账本事件出口（App 宿主用）。
   *
   * 与 `onNotice` 并列而不是替代：`onNotice` 是给人读的一行字，状态机不能靠解析文案；
   * 这里给的是**已落账**的事件与整份 Run，消费方自己投影。
   */
  onOrchestrationEvent?: (event: NewOrchestrationEvent, run: OrchestrationRun, workspaceRoot: string) => void;
}

export interface SupervisorTurnOutcome {
  ok: boolean;
  /** 被中断（Ctrl+C / App 的 cancel 命令）。 */
  aborted: boolean;
  /** 本轮错误原文；aborted 时为空。 */
  error?: string;
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
}

/**
 * 一轮 Supervisor 对话。
 *
 * 串行语义：`turn()` 内部串到上一条之后，所以「运行中又收到一条消息」天然是**排到下一轮**，
 * 不冒充即时纠偏——纠偏要经 `lane_turn` 落到具体 lane，而不是改总控的模型回合。
 */
export class SupervisorConversation {
  readonly supervisor: SupervisorRuntime;
  readonly history: ChatMessage[];
  readonly sessionId: string;
  private running = false;
  private pending = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private currentTurn: AbortController | null = null;
  private closed = false;
  /** 最近一次预览凭证（按 runId）：apply 时必须原样带回，过时由合入侧判定。 */
  private readonly previewTokens = new Map<string, string>();

  private constructor(
    supervisor: SupervisorRuntime,
    private readonly runtime: Runtime,
    history: ChatMessage[],
    sessionId: string,
  ) {
    this.supervisor = supervisor;
    this.runtime = runtime;
    this.history = history;
    this.sessionId = sessionId;
  }

  static async create(options: SupervisorConversationOptions): Promise<SupervisorConversation> {
    const root = path.resolve(options.root);
    if (!fs.existsSync(root)) throw new Error(`workspace does not exist: ${root}`);

    const supervisor = new SupervisorRuntime({
      root,
      ...(options.scanRoots ? { scanRoots: options.scanRoots } : {}),
      ...(options.onNotice ? { onNotice: options.onNotice } : {}),
      ...(options.onWake ? { onWake: options.onWake } : {}),
      ...(options.worker ? { worker: options.worker } : {}),
      ...(options.review ? { review: options.review } : {}),
      ...(options.onDispatch ? { onDispatch: options.onDispatch } : {}),
      ...(options.onOrchestrationEvent ? { onOrchestrationEvent: options.onOrchestrationEvent } : {}),
      // 默认不开窗：开窗是入口的体验决定，库对象自己不弹进程（测试会真的冒出一排窗口）。
      watchTerminals: options.watchTerminals ?? false,
      ...(options.openTerminal ? { openTerminal: options.openTerminal } : {}),
    });

    const tools = createSupervisorTools(supervisor);
    // 独立 Runtime：自己的工具表（只有控制面工具）、自己的会话目录（supervisor cwd 下）。
    const context = createAgentRuntimeContext({ tools, sandboxRoot: root, initialMode: 'auto' });
    const runtime = createRuntime({ context });
    await runtime.start();
    const sessionId = runtime.session.create();

    const workspaces = supervisor.workspaces({ includeSessions: false });
    const history: ChatMessage[] = [
      { role: 'system', content: buildSupervisorPrompt({ root, workspaceCount: workspaces.length }) },
    ];
    return new SupervisorConversation(supervisor, runtime, history, sessionId);
  }

  /** 是否有一轮在跑（不含排队中的）。 */
  get isRunning(): boolean {
    return this.running;
  }

  /** 排队中的轮数：App 用它显示「已排队 N 条」。 */
  get queuedTurns(): number {
    return this.pending;
  }

  /** 工具 schema：每轮都从注册表取，工具面变化（如 MCP 增删）能立刻生效。 */
  private toolSchemas(): Array<{
    type: 'function';
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }> {
    return this.runtime.context.toolRuntime.tools.map((tool) => ({
      type: 'function' as const,
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
  }

  /**
   * 跑一轮对话；会自动排在上一轮之后。
   *
   * `callerSignal` 只中断**这一次回合**：中断不会回滚已经派出的活——账本里已发生的
   * 派活/关闭/取消是不可逆的，撤销它们等于假装什么都没发生。
   */
  async turn(input: string, hooks: AgentHooks, callerSignal?: AbortSignal): Promise<SupervisorTurnOutcome> {
    if (this.closed) return { ok: false, aborted: false, error: 'Supervisor conversation is closed.' };
    this.pending += 1;
    const execute = async (): Promise<SupervisorTurnOutcome> => {
      this.pending -= 1;
      this.running = true;
      const controller = new AbortController();
      this.currentTurn = controller;
      const relay = (): void => controller.abort(callerSignal?.reason);
      if (callerSignal?.aborted) relay();
      else callerSignal?.addEventListener('abort', relay, { once: true });
      try {
        const result = await this.runtime.run({
          turn: 'new',
          turnLabel: input.split('\n')[0]?.slice(0, 40),
          history: this.history,
          userInput: input,
          hooks,
          signal: controller.signal,
          toolsOverride: this.toolSchemas(),
          runtimeAllowedToolNames: new Set(this.runtime.context.toolRuntime.tools.map((tool) => tool.name)),
          // 编排快照走 ephemeral 段：每轮重新生成、不写回 history，历史里不留过期快照。
          memoryRecall: this.supervisor.snapshot(),
          suppressSessionState: true,
        });
        return { ok: true, aborted: false, ...(result.usage ? { usage: result.usage } : {}) };
      } catch (error) {
        if (controller.signal.aborted) return { ok: false, aborted: true };
        return { ok: false, aborted: false, error: error instanceof Error ? error.message : String(error) };
      } finally {
        this.running = false;
        this.currentTurn = null;
        callerSignal?.removeEventListener('abort', relay);
        this.persist();
      }
    };
    const next = this.chain.then(execute, execute);
    // 链本身不携带失败：一轮出错不能让后面排队的所有轮次一起 reject。
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** 中断当前这一轮；排队中的轮次与已派出的活不受影响。 */
  cancelTurn(): void {
    this.currentTurn?.abort(new Error('cancelled by operator'));
  }

  /** 会话落盘失败不阻断对话：用户可能只是没写权限，没必要让整轮作废。 */
  private persist(): void {
    try {
      this.runtime.session.save(this.history, this.sessionId);
    } catch {
      // ignore
    }
  }

  // ── 投影 ──────────────────────────────────────────────────────────────────

  /** 记下一次预览的凭证；`integrate_apply` 用它证明「我看的就是这一版计划」。 */
  rememberPreview(runId: string, token: string): void {
    this.previewTokens.set(runId, token);
  }

  previewToken(runId: string): string | undefined {
    return this.previewTokens.get(runId);
  }

  /**
   * 合入成功后清掉预览凭证。
   *
   * 不清的后果：`integrationFor` 会一直优先返回「preview」这一版，界面上明明写进了文件
   * 却还显示「待确认」，用户会以为按钮没生效。
   */
  clearPreview(runId: string): void {
    this.previewTokens.delete(runId);
  }

  /**
   * 合入记录：优先用本次会话里的预览（它带 token），否则读盘上最后一次真实合入。
   * 两者都不伪造 Run 的新终态——`OrchestrationRun.status` 仍由账本决定。
   *
   * 日志按「工作区 → lane」两层存；界面只认一层 lane 列表，所以在这里拍平。
   * 顶层 `applied` 不能代表全部成功（某组可能被 skip），状态由逐条 result 归并。
   */
  integrationFor(runId: string): RunViewIntegration | undefined {
    const token = this.previewTokens.get(runId);
    const found = this.supervisor.findRun(runId);
    if (!found) return undefined;
    const last = readLastIntegration(found.store.artifactPath('integration.jsonl'));
    const lastLanes = (last?.targets ?? []).flatMap((target) =>
      target.lanes.map((lane) => ({
        laneId: lane.laneId,
        status: lane.status,
        files: [...lane.files],
        ...(lane.error ? { error: lane.error } : {}),
      })),
    );
    if (token) {
      return {
        state: 'preview',
        previewToken: token,
        createdAt: new Date().toISOString(),
        lanes: lastLanes,
        warnings: last?.warnings ?? [],
        writtenFiles: [],
      };
    }
    if (!last) return undefined;
    const written = [...new Set(last.results.flatMap((item) => item.files))].sort();
    const failed = last.results.some((item) => item.status === 'failed');
    const skipped = last.results.some((item) => item.status === 'skipped');
    return {
      state: failed ? 'failed' : last.applied && skipped ? 'partial' : last.applied ? 'applied' : 'preview',
      createdAt: last.at,
      lanes: lastLanes,
      warnings: last.warnings ?? [],
      writtenFiles: written,
    };
  }

  /**
   * 所有还能接活的 Run 的投影（App 侧栏、桌宠、Inspector 只读这一份）。
   * 终态 Run 不进列表：它们只能被 attach 后单独查看，避免首页被历史刷满。
   */
  liveViews(controller: RunView['controller'] = 'owned'): RunView[] {
    const views: RunView[] = [];
    for (const { run } of this.supervisor.liveRuns()) {
      const view = this.runView(run.id, controller);
      if (view) views.push(view);
    }
    return views;
  }

  /**
   * 单个 Run 的投影。App 的 `snapshot` / `attach` 与终端的 `/status` 都走这里，
   * 保证「同一个 Run 在两处显示同一个阶段」。
   *
   * `withIntegration=false` 用于高频进度刷新：读 `integration.jsonl` 只为判定「已经合过」，
   * 每 300ms 读一次纯属浪费，而且进度更新期间本来就不是验收态。
   */
  runView(runId: string, controller: RunView['controller'] = 'owned', withIntegration = true): RunView | undefined {
    const found = this.supervisor.findRun(runId);
    if (!found) return undefined;
    const integration = withIntegration ? this.integrationFor(runId) : undefined;
    return projectRun(found.store.current, {
      controller,
      ...(integration ? { integration } : {}),
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cancelTurn();
    // 只交还控制器租约：在跑的 Run 留在盘上，`mocode supervise resume <id>` 可续。
    this.supervisor.shutdown();
    await this.runtime.close();
  }
}
