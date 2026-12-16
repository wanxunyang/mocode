import { AsyncLocalStorage } from 'node:async_hooks';
import { runAgentCore } from '../agent/core.js';
import { linkAbortSignal } from '../agent/batch-interrupt.js';
import {
  createAgentRuntimeContext,
  defaultAgentRuntimeContext,
  type AgentRuntimeContext,
  type AgentRuntimeContextInit,
} from '../agent/runtime-context.js';
import type { AgentRunOptions, AgentRunResult, ContentPart } from '../agent/run-contracts.js';
import type { ChatMessage, ChatTool } from '../llm/index.js';
import type { RollbackPlan, Turn } from '../rollback/index.js';
import {
  contextState as defaultContextState,
  createContextState,
  manualCompact,
  planRetention,
  runRetention,
  searchArchiveIndex,
  shouldAutoGc,
  writeLastAutoGc,
  DEFAULT_RETENTION_POLICY,
  type ContextState,
  type ArchiveSearchHit,
  type RetentionPlan,
  type RetentionResult,
  type SchedulerRunLog,
  type SessionMeta,
  type SessionRecord,
} from '../session/index.js';
import type { CompactHistoryDetail } from '../session/scheduler.js';
import {
  clearSessionScratch,
  planTransientGc,
  runTransientGc,
  shouldAutoTransientGc,
  writeLastAutoTransientGc,
  type TransientGcPlan,
  type TransientGcResult,
} from './workspace-transient.js';

export type RuntimeTurnPolicy = 'new' | 'inherit' | 'none';

/** Runtime owns the context, cancellation and turn boundary; callers cannot substitute another context per run. */
export type RuntimeRunOptions = Omit<AgentRunOptions, 'runtimeContext'> & {
  /** Main runs default to a new rollback turn. Nested agents must explicitly inherit. */
  turn?: RuntimeTurnPolicy;
  /** Optional rollback-menu label. Defaults to the first line of userInput. */
  turnLabel?: string;
};

export type RuntimeCompactResult = SchedulerRunLog & { compactDetail?: CompactHistoryDetail };

export interface RuntimeCompactOptions {
  focus?: string;
  force?: boolean;
  signal?: AbortSignal;
  contextState?: ContextState;
  activeTools?: readonly ChatTool[];
}

export type RuntimeEventType =
  | 'lifecycle.started'
  | 'lifecycle.closing'
  | 'lifecycle.closed'
  | 'run.started'
  | 'run.completed'
  | 'run.failed'
  | 'run.cancel_requested'
  | 'session.created'
  | 'session.resumed'
  | 'session.saved'
  | 'session.cleared'
  | 'session.forked'
  | 'session.gc'
  | 'transient.gc'
  | 'rollback.planned'
  | 'rollback.applied'
  | 'compact.started'
  | 'compact.completed'
  | 'compact.failed';

export interface RuntimeEvent<T = Record<string, unknown>> {
  readonly type: RuntimeEventType;
  readonly timestamp: string;
  readonly data: T;
}

export type RuntimeEventListener = (event: RuntimeEvent) => void | Promise<void>;

export interface RuntimeInit extends AgentRuntimeContextInit {
  /** Borrow an existing context and its stores instead of creating new infrastructure. */
  context?: AgentRuntimeContext;
  /** Runtime-owned context accounting. Defaults to a fresh state. */
  contextState?: ContextState;
  onStart?: (runtime: Runtime) => void | Promise<void>;
  onClose?: (runtime: Runtime) => void | Promise<void>;
}

export interface RuntimeSessionFacade {
  create(): string;
  resume(id: string): SessionRecord | null;
  save(history: ChatMessage[], id?: string, queryHistory?: readonly string[]): SessionMeta;
  list(limit?: number): SessionMeta[];
  clear(): string;
  /**
   * 分叉会话:把 sourceId(默认当前会话)的整个会话目录复制成新 id 会话,
   * 重写副本内的历史指针。**不**切换 currentSessionId——窗口留在原会话。
   * 返回新 id;源会话目录不存在(仅在归档 gz 等)时返回 null。
   */
  fork(sourceId?: string): string | null;
  /** 老会话 GC。dryRun(默认)仅返回计划不写盘;execute 执行归档/清除。当前会话永不归档。 */
  gc(opts: { dryRun: false }): Promise<RetentionResult>;
  gc(opts?: { dryRun?: boolean }): RetentionPlan;
  /** 跨会话搜索归档(episodic):BM25 over 首条用户消息+摘要。 */
  searchArchive(query: string, limit?: number): ArchiveSearchHit[];
  /**
   * 启动时限频自动 GC:距上次自动 GC ≥24h(或从未跑过)才执行,归档+purge 全做;
   * 顺带按 TTL 清理 mocode 自己的中间产物(scratch/screenshots/previews/...)。
   * 限频未到/被 MOCODE_AUTO_GC=false 关闭/没有可处理项时返回 null。
   */
  autoGc(): Promise<RetentionResult | null>;
  /** 中间产物 TTL GC 计划(不落盘)。 */
  planTransientGc(): TransientGcPlan;
  /** 中间产物 TTL GC:dryRun(默认)只回计划,--yes 才删。 */
  gcTransient(opts: { dryRun: false }): TransientGcResult;
  gcTransient(opts?: { dryRun?: boolean }): TransientGcPlan;
}

export interface RuntimeRollbackFacade {
  list(): Turn[];
  /** 菜单第 pickedIndex(0-based)轮对应的真实用户消息;续接历史缺轮时为 undefined。 */
  turnUserMessage(pickedIndex: number, history: ChatMessage[]): ChatMessage | undefined;
  plan(n: number, history: ChatMessage[]): RollbackPlan;
  apply(
    plan: RollbackPlan,
    history: ChatMessage[],
    revertPaths?: Set<string>,
  ): { deletedMsgs: number; revertedFiles: string[]; conflictedFiles: string[] };
}

const activeRuntimes = new AsyncLocalStorage<Runtime>();

/** Runtime facade active in the current agent async tree, used by nested agents to borrow the parent lifecycle. */
export function getActiveRuntime(): Runtime | undefined {
  return activeRuntimes.getStore();
}

function firstLineOf(input: string | ContentPart[]): string {
  const text = typeof input === 'string' ? input : (input.find((part) => part.type === 'text')?.text ?? '');
  return Array.from(text.split('\n')[0] ?? '')
    .slice(0, 40)
    .join('');
}

function toChatTools(context: AgentRuntimeContext): ChatTool[] {
  return context.toolRuntime.tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

/** High-level owner for one AgentRuntimeContext and all host-facing lifecycle operations. */
export class Runtime {
  readonly context: AgentRuntimeContext;
  readonly contextState: ContextState;
  readonly session: RuntimeSessionFacade;
  readonly rollback: RuntimeRollbackFacade;

  private readonly listeners = new Map<RuntimeEventType | '*', Set<RuntimeEventListener>>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly activeWork = new Set<Promise<void>>();
  private mainRunActive = false;
  private controlOperation: string | null = null;
  private readonly onStart?: RuntimeInit['onStart'];
  private readonly onClose?: RuntimeInit['onClose'];
  private startPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private closed = false;

  constructor(init: RuntimeInit = {}) {
    const { context, contextState, onStart, onClose, ...contextInit } = init;
    this.context = context ?? createAgentRuntimeContext(contextInit);
    this.contextState = contextState ?? createContextState({ archiveHistory: true });
    this.onStart = onStart;
    this.onClose = onClose;

    this.session = {
      create: () => this.createSession(false),
      resume: (id) => this.resumeSession(id),
      save: (history, id, queryHistory) => this.saveSession(history, id, queryHistory),
      list: (limit) => {
        this.assertOpen();
        return this.context.sessionStore.list(limit);
      },
      clear: () => this.createSession(true),
      fork: (sourceId) => this.forkSession(sourceId),
      gc: (async (opts: { dryRun?: boolean } = {}) => {
        this.assertIdle('gc sessions');
        const root = this.context.sessionStore.sessionsRoot;
        const currentId = this.context.sessionStore.getCurrentSessionId();
        const plan = planRetention(root, DEFAULT_RETENTION_POLICY, Date.now(), currentId);
        if (opts.dryRun !== false) return plan;
        const result = await runRetention(root, plan);
        this.emit('session.gc', { archived: result.archived, purged: result.purged });
        return result;
      }) as RuntimeSessionFacade['gc'],
      searchArchive: (query, limit) => {
        this.assertOpen();
        return searchArchiveIndex(this.context.sessionStore.sessionsRoot, query, limit ?? 10);
      },
      autoGc: async () => {
        this.assertOpen();
        const root = this.context.sessionStore.sessionsRoot;
        if (!shouldAutoGc(root)) return null;
        const currentId = this.context.sessionStore.getCurrentSessionId();
        const plan = planRetention(root, DEFAULT_RETENTION_POLICY, Date.now(), currentId);
        // 先写闸门:即使本次没有命中项,也 记录“已检查”,避免每次启动都重新扫描。
        writeLastAutoGc(root);
        if (plan.items.length === 0) return null;
        const result = await runRetention(root, plan);
        this.emit('session.gc', { archived: result.archived, purged: result.purged, auto: true });
        return result;
      },
      planTransientGc: () => {
        this.assertOpen();
        const root = this.context.sandboxRoot;
        return planTransientGc(root, { excludeSessionId: this.context.sessionStore.getCurrentSessionId() });
      },
      gcTransient: ((opts: { dryRun?: boolean } = {}) => {
        this.assertOpen();
        const root = this.context.sandboxRoot;
        const plan = planTransientGc(root, {
          excludeSessionId: this.context.sessionStore.getCurrentSessionId(),
        });
        if (opts.dryRun !== false) return plan;
        const result = runTransientGc(plan);
        this.emit('transient.gc', { removed: result.removed, bytesReclaimed: result.bytesReclaimed });
        return result;
      }) as RuntimeSessionFacade['gcTransient'],
    };
    this.rollback = {
      list: () => {
        this.assertOpen();
        return this.context.rollbackStore.listTurns();
      },
      turnUserMessage: (pickedIndex, history) => {
        this.assertOpen();
        return this.context.rollbackStore.turnUserMessage(pickedIndex, history);
      },
      plan: (n, history) => {
        this.assertIdle('plan rollback');
        const plan = this.context.rollbackStore.planRollback(n, history);
        this.emit('rollback.planned', { cutoffTurnId: plan.cutoffTurnId, retainedTurns: plan.n });
        return plan;
      },
      apply: (plan, history, revertPaths = new Set<string>()) => {
        this.assertIdle('apply rollback');
        const result = this.context.rollbackStore.applyRollback(plan, history, revertPaths);
        this.emit('rollback.applied', {
          cutoffTurnId: plan.cutoffTurnId,
          retainedTurns: plan.n,
          ...result,
        });
        return result;
      },
    };
  }

  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('Runtime is closed.'));
    if (this.startPromise) return this.startPromise;
    this.startPromise = Promise.resolve(this.onStart?.(this)).then(() => {
      this.emit('lifecycle.started', { sandboxRoot: this.context.sandboxRoot });
      // 启动时限频清理中间产物(24h 闸门)。fire-and-forget,失败静默。
      void this.autoTransientGc().catch(() => undefined);
    });
    return this.startPromise;
  }

  /** 启动时限频清理中间产物:24h 闸门,写闸门后再清;被 MOCODE_AUTO_GC=false 关闭。 */
  private async autoTransientGc(): Promise<void> {
    const root = this.context.sandboxRoot;
    if (!shouldAutoTransientGc(root)) return;
    writeLastAutoTransientGc(root);
    const plan = planTransientGc(root, { excludeSessionId: this.context.sessionStore.getCurrentSessionId() });
    if (plan.items.length === 0) return;
    runTransientGc(plan);
  }

  async run(options: RuntimeRunOptions): Promise<AgentRunResult> {
    await this.start();
    this.assertOpen();
    if (this.controlOperation) {
      throw new Error(`Runtime cannot start a run while ${this.controlOperation} is active.`);
    }

    const { turn = 'new', turnLabel, signal: callerSignal, traceContext, ...coreOptions } = options;
    let turnId = traceContext?.turnId;
    if (turn === 'new') {
      if (this.mainRunActive) {
        throw new Error("A main Runtime turn is already active. Use turn: 'inherit' for nested agents.");
      }
      this.mainRunActive = true;
      try {
        turnId = this.context.beginTurn(turnLabel ?? firstLineOf(options.userInput));
      } catch (cause) {
        this.mainRunActive = false;
        throw cause;
      }
    } else if (turn === 'inherit') {
      turnId = this.context.getCurrentTurnId();
    }

    const controller = new AbortController();
    // 登记 caller → 内部 signal 的转发关系：引导打断按根信号定向，打断方拿到的是
    // caller signal（host 的 activeRun.controller / 终端的运行态 listener），执行方持有的
    // 是本函数内部的 controller。没有这条边，定向会失效、退化成打断全部批次。
    linkAbortSignal(controller.signal, callerSignal);
    const relayAbort = (): void => controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) relayAbort();
    else callerSignal?.addEventListener('abort', relayAbort, { once: true });
    this.activeControllers.add(controller);
    const finishWork = this.beginTrackedWork();
    this.emit('run.started', { turn, turnId });

    try {
      const result = await activeRuntimes.run(this, () =>
        runAgentCore({
          ...coreOptions,
          contextState: coreOptions.contextState ?? this.contextState,
          signal: controller.signal,
          traceContext: turnId === undefined ? traceContext : { ...traceContext, turnId },
          runtimeContext: this.context,
        }),
      );
      this.emit('run.completed', {
        turn,
        turnId,
        terminationReason: result.terminationReason,
        completed: result.completed,
      });
      return result;
    } catch (cause) {
      this.emit('run.failed', {
        turn,
        turnId,
        aborted: controller.signal.aborted,
        message: cause instanceof Error ? cause.message : String(cause),
      });
      throw cause;
    } finally {
      callerSignal?.removeEventListener('abort', relayAbort);
      this.activeControllers.delete(controller);
      if (turn === 'new') this.mainRunActive = false;
      finishWork();
    }
  }

  cancel(reason?: unknown): number {
    let count = 0;
    for (const controller of this.activeControllers) {
      if (controller.signal.aborted) continue;
      controller.abort(reason);
      count += 1;
    }
    this.emit('run.cancel_requested', { count });
    return count;
  }

  async compact(history: ChatMessage[], options: RuntimeCompactOptions = {}): Promise<RuntimeCompactResult> {
    await this.start();
    this.assertIdle('compact');
    this.controlOperation = 'compact';
    const controller = new AbortController();
    const relayAbort = (): void => controller.abort(options.signal?.reason);
    if (options.signal?.aborted) relayAbort();
    else options.signal?.addEventListener('abort', relayAbort, { once: true });
    this.activeControllers.add(controller);
    const finishWork = this.beginTrackedWork();
    this.emit('compact.started', { focus: options.focus, force: options.force === true });
    try {
      const result = await this.context.runInScope(() =>
        manualCompact(history, options.focus, {
          force: options.force,
          signal: controller.signal,
          contextState: options.contextState ?? this.contextState,
          activeTools: options.activeTools ?? toChatTools(this.context),
          runtime: this.context,
        }),
      );
      this.emit('compact.completed', {
        compactHistoryCalled: result.compactHistoryCalled,
        historyMutation: result.historyMutation,
        reason: result.compactDetail?.reason,
      });
      return result;
    } catch (cause) {
      this.emit('compact.failed', { message: cause instanceof Error ? cause.message : String(cause) });
      throw cause;
    } finally {
      options.signal?.removeEventListener('abort', relayAbort);
      this.activeControllers.delete(controller);
      this.controlOperation = null;
      finishWork();
    }
  }

  on(type: RuntimeEventType | '*', listener: RuntimeEventListener): () => void {
    const listeners = this.listeners.get(type) ?? new Set<RuntimeEventListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
    return () => listeners.delete(listener);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.emit('lifecycle.closing', {});
    this.closePromise = (async () => {
      if (this.startPromise) await this.startPromise.catch(() => undefined);
      this.cancel(new DOMException('Runtime closed.', 'AbortError'));
      await Promise.allSettled([...this.activeWork]);
      try {
        // 运行结束:清理本会话的中间产物 scratch(约定落点 `.mocode/scratch/<sessionId>/`)。
        clearSessionScratch(this.context.sandboxRoot, this.context.sessionStore.getCurrentSessionId());
        await this.onClose?.(this);
      } finally {
        this.emit('lifecycle.closed', {});
        this.listeners.clear();
      }
    })();
    return this.closePromise;
  }

  private createSession(cleared: boolean): string {
    this.assertIdle(cleared ? 'clear session' : 'create session');
    const id = this.context.sessionStore.createId();
    this.context.sessionStore.setCurrentSessionId(id);
    this.context.rollbackStore.resetState();
    this.emit(cleared ? 'session.cleared' : 'session.created', { sessionId: id });
    return id;
  }

  private forkSession(sourceId?: string): string | null {
    this.assertIdle('fork session');
    const srcId = sourceId ?? this.context.sessionStore.getCurrentSessionId();
    if (!srcId) throw new Error('Cannot fork without an active session.');
    const newId = this.context.sessionStore.forkSession(srcId);
    if (!newId) return null;
    // 注意:不 setCurrentSessionId、不重置 rollback 状态——当前窗口继续原会话。
    this.emit('session.forked', { sourceSessionId: srcId, sessionId: newId });
    return newId;
  }

  private resumeSession(id: string): SessionRecord | null {
    this.assertIdle('resume session');
    const loaded = this.context.sessionStore.load(id, { restoreAssets: true });
    if (!loaded?.history.length) return null;
    this.context.sessionStore.setCurrentSessionId(loaded.id);
    this.context.rollbackStore.resetState();
    const snapshotsLoaded = this.context.rollbackStore.loadSnapshots(loaded.id);
    if (!snapshotsLoaded) this.context.rollbackStore.rebuildFromHistory(loaded.history);
    this.emit('session.resumed', { sessionId: loaded.id, snapshotsLoaded });
    return loaded;
  }

  private saveSession(
    history: ChatMessage[],
    id = this.context.sessionStore.getCurrentSessionId(),
    queryHistory: readonly string[] = [],
  ): SessionMeta {
    this.assertIdle('save session');
    if (!id) throw new Error('Cannot save without an active session.');
    this.context.sessionStore.setCurrentSessionId(id);
    const meta = this.context.sessionStore.save(history, id, queryHistory);
    this.context.rollbackStore.persistSnapshots(id);
    this.emit('session.saved', { sessionId: id });
    return meta;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('Runtime is closed.');
  }

  private assertIdle(operation: string): void {
    this.assertOpen();
    if (this.activeControllers.size > 0 || this.controlOperation) {
      const active = this.controlOperation ?? 'an agent run';
      throw new Error(`Runtime cannot ${operation} while ${active} is active.`);
    }
  }

  private beginTrackedWork(): () => void {
    let resolve!: () => void;
    const settled = new Promise<void>((done) => {
      resolve = done;
    });
    this.activeWork.add(settled);
    return () => {
      this.activeWork.delete(settled);
      resolve();
    };
  }

  private emit(type: RuntimeEventType, data: Record<string, unknown>): void {
    const event: RuntimeEvent = { type, timestamp: new Date().toISOString(), data };
    for (const key of [type, '*'] as const) {
      for (const listener of this.listeners.get(key) ?? []) {
        try {
          const result = listener(event);
          if (result && typeof result.then === 'function') {
            void Promise.resolve(result).catch(() => undefined);
          }
        } catch {
          // Runtime events are observational and must never affect hooks or lifecycle behavior.
        }
      }
    }
  }
}

export function createRuntime(init: RuntimeInit = {}): Runtime {
  return new Runtime(init);
}

/** Compatibility facade explicitly bound to all historical process-level singletons. */
export const defaultRuntime = new Runtime({ context: defaultAgentRuntimeContext, contextState: defaultContextState });
