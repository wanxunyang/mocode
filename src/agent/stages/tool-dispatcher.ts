import { ComputerBatch } from '../../runtime/computer-batch.js';
import { config, isMemoryEnabled } from '../../config/index.js';
import { isProactiveEnabled, proactiveHint } from '../../memory/proactive.js';
import { checkPermission as defaultCheckPermission, type PermissionCheckOptions } from '../../permissions/index.js';
import { jailResolve as defaultJailResolve } from '../../sandbox/index.js';
import { summarizeToolArguments } from '../../session/index.js';
import { withReadFileBatch } from '../../tools/builtins/read-file.js';
import { defaultToolRuntime, type ToolOutcome, type ToolRuntime } from '../../tools/registry.js';
import {
  interruptedOutcome,
  permissionDeniedOutcome,
  isParallelTool,
  isParallelOrchestrationCall,
  isPlanBlocked,
  isResourceLockedCall,
  parseArgs,
  readDiffContext,
  disabledToolOutcome,
  resolvePermissionTarget,
  resolveMutationTarget,
} from '../tool-helpers.js';
import type {
  OrderedToolCallResult,
  ToolDiffContext,
  ToolDispatchRequest,
  ToolDispatchResult,
  ToolDispatcher,
} from './contracts.js';

export interface ToolDispatcherDependencies {
  toolRuntime: ToolRuntime;
  checkPermission: (
    tool: NonNullable<ReturnType<ToolRuntime['findTool']>>,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    options?: PermissionCheckOptions,
  ) => Promise<'allow' | 'deny'>;
  jailResolve: (path: string) => string;
}

const DEFAULT_DEPENDENCIES: ToolDispatcherDependencies = {
  toolRuntime: defaultToolRuntime,
  checkPermission: defaultCheckPermission,
  jailResolve: defaultJailResolve,
};

interface ResourceEntry {
  call: ToolDispatchRequest['calls'][number];
  parsed: Record<string, unknown> | null;
  diff: ToolDiffContext;
  denied?: ToolOutcome;
}

class LegacyCompatibleToolDispatcher implements ToolDispatcher {
  private readonly dependencies: ToolDispatcherDependencies;

  constructor(
    readonly implementation: 'legacy' | 'staged',
    dependencies: Partial<ToolDispatcherDependencies> = {},
  ) {
    this.dependencies = { ...DEFAULT_DEPENDENCIES, ...dependencies };
  }

  async dispatch(request: ToolDispatchRequest): Promise<ToolDispatchResult> {
    const { toolRuntime, checkPermission, jailResolve } = this.dependencies;
    const calls = request.calls;
    // R3.5:每批只判一次开关。memory 总开关 veto 优先于前摄独立开关——用户关掉记忆就不该
    // 再有记忆注入,否则"关闭"只关了一半。
    const proactiveOn = isMemoryEnabled() && isProactiveEnabled();
    const argumentSummaries = calls.map((call) => summarizeToolArguments(call.arguments));
    const orderedResults: Array<OrderedToolCallResult | undefined> = new Array(calls.length);
    const modelAttachments: ToolDispatchResult['modelAttachments'][number][] = [];
    const changedFiles = new Set<string>();

    const desktop = new Map<number, Record<string, unknown>>();
    if (calls.length > 1)
      calls.forEach((call, i) => {
        if (call.name !== 'computer' && call.name !== 'defer_execute' && call.name !== 'run_flow') return;
        const parsed = parseArgs(call.arguments);
        const name = call.name === 'defer_execute' && typeof parsed?.tool === 'string' ? parsed.tool.trim() : call.name;
        const args = call.name === 'defer_execute' ? parsed?.arguments : parsed;
        if (name === 'computer' || name === 'run_flow')
          desktop.set(
            i,
            name === 'computer' && args && typeof args === 'object' ? (args as Record<string, unknown>) : {},
          );
      });
    const fields = [...desktop.values()];
    const batch = fields.length > 1 ? new ComputerBatch() : undefined;
    const independent =
      fields.every((a) => a.action === 'set_value' && a.via === 'pattern' && typeof a.ref === 'string') &&
      new Set(fields.map((a) => a.ref)).size === fields.length;
    const observations = fields.every((a) =>
      ['inspect', 'screenshot', 'list_windows', 'zoom', 'wait_until'].includes(String(a.action)),
    );
    const record = (index: number, outcome: ToolOutcome): void => {
      if (batch && desktop.has(index) && outcome.status !== 'success') batch.stopped = true;
      orderedResults[index] = { call: calls[index], outcome };
      if (outcome.status === 'success' && outcome.modelAttachments?.length) {
        modelAttachments.push(...outcome.modelAttachments);
      }
      for (const file of outcome.changedFiles ?? []) changedFiles.add(file);
    };
    const traceEnd = (index: number, outcome: ToolOutcome): void =>
      request.onEvent({
        type: 'trace_end',
        call: calls[index],
        callIndex: index,
        argumentSummary: argumentSummaries[index],
        outcome,
      });
    const execute = (
      call: ToolDispatchRequest['calls'][number],
      hint?: string,
      onLockAcquired?: (args: Record<string, unknown>) => void,
    ) => {
      const pending = toolRuntime.executeToolOutcome(call.name, call.arguments, request.signal, {
        callId: call.id,
        onOutput: (chunk) => request.onToolOutput?.(call, chunk),
        allowedToolNames: request.currentAllowedToolNames(),
        delegation: request.delegation(),
        readDedup: request.readDedup,
        ...(hint ? { argumentErrorHint: hint } : {}),
        ...(request.finishReason ? { finishReason: request.finishReason } : {}),
        ...(onLockAcquired ? { onLockAcquired } : {}),
      });
      if (!proactiveOn) return pending;
      // R3.3:前摄注入挂在**这一个**统一出口上,四种调度分支(并行只读 / 编排 / 资源锁 /
      // 串行)自然全覆盖,无须各写一遍。放在 outcome 落地后做:被拒绝或未执行的调用
      // 根本不经过这里,不会白烧一次匹配。
      return pending.then((outcome) => {
        if (outcome.status !== 'success' && outcome.status !== 'error') return outcome;
        const proactive = proactiveHint(call.name, parseArgs(call.arguments), true, request.proactiveContext);
        if (!proactive) return outcome;
        const base = outcome.output ?? '';
        return { ...outcome, output: base ? `${base}\n\n${proactive}` : proactive };
      });
    };
    const executionEvents = (index: number, parsed: Record<string, unknown> | null, outcome: ToolOutcome): void => {
      request.onEvent({ type: 'usage', usage: outcome.usage });
      request.onEvent({ type: 'host_outcome', call: calls[index], parsed: parsed ?? {}, outcome });
      traceEnd(index, outcome);
    };
    const resultEvent = (
      index: number,
      outcome: ToolOutcome,
      parsed: Record<string, unknown> | null,
      diff: ToolDiffContext = { preWriteOld: null, editStartLine: 1 },
      includeContextState = true,
    ): void =>
      request.onEvent({
        type: 'result',
        call: calls[index],
        outcome,
        parsed,
        diff,
        succeeded: outcome.status === 'success',
        includeContextState,
      });
    const invalidate = (outcome: ToolOutcome): void => {
      const files = [...new Set([...(outcome.changedFiles ?? []), ...(outcome.staleFiles ?? [])])];
      if (files.length > 0) request.onEvent({ type: 'invalidate', files });
    };

    for (let index = 0; index < calls.length; index++) {
      request.onEvent({
        type: 'call_start',
        call: calls[index],
        callIndex: index,
        argumentSummary: argumentSummaries[index],
      });
    }

    // 引导若在模型流式期间到达，本批 signal 会在 dispatch 前就被置为 aborted。
    // 这里必须整批短路，任何调度器内建控制调用都不能绕过 ToolRuntime 继续生效。
    // 先建齐工具行，再按 provider 原序回灌 ABORTED，history 配对与 UI 顺序都稳定。
    if (request.signal?.aborted) {
      for (const call of calls) request.onEvent({ type: 'header', call });
      for (let index = 0; index < calls.length; index++) {
        const outcome = interruptedOutcome();
        record(index, outcome);
        request.onEvent({
          type: 'host_outcome',
          call: calls[index],
          parsed: parseArgs(calls[index].arguments) ?? {},
          outcome,
        });
        resultEvent(index, outcome, null);
        traceEnd(index, outcome);
      }
      return {
        orderedResults: orderedResults as OrderedToolCallResult[],
        changedFiles: [],
        modelAttachments: [],
      };
    }

    let index = 0;
    while (index < calls.length) {
      const current = calls[index];
      if (
        batch &&
        desktop.has(index) &&
        !request.signal?.aborted &&
        ((!observations && !independent) || !batch.canContinue())
      ) {
        request.onEvent({ type: 'header', call: current });
        const outcome = {
          ...interruptedOutcome(),
          output:
            'Desktop batch not executed: interrupted or unsafe sequence. Inspect again; only batch independent set_value via pattern on distinct refs.',
        };
        record(index, outcome);
        executionEvents(index, parseArgs(current.arguments), outcome);
        resultEvent(index, outcome, null);
        index++;
        continue;
      }
      if (request.isDenied(current.name)) {
        request.onEvent({ type: 'header', call: current });
        const outcome: ToolOutcome = disabledToolOutcome(current.name, toolRuntime);
        record(index, outcome);
        resultEvent(index, outcome, null);
        traceEnd(index, outcome);
        index++;
        continue;
      }

      // 带 args 判定:合并工具(memory)只有 op=search 是只读并发,写 op 必须走串行分支。
      if (isParallelTool(current.name, toolRuntime, parseArgs(current.arguments) ?? undefined)) {
        let end = index;
        while (
          end < calls.length &&
          isParallelTool(calls[end].name, toolRuntime, parseArgs(calls[end].arguments) ?? undefined) &&
          !request.isDenied(calls[end].name)
        )
          end++;
        const batch = calls.slice(index, end);
        for (const call of batch) request.onEvent({ type: 'header', call });
        request.onEvent({ type: 'start', tool: batch[0].name });
        const started = withReadFileBatch(() => batch.map((call) => execute(call)));
        // 完成即发:usage/host_outcome/trace_end 在各 outcome 落地瞬间发出(1s 的 grep 不再
        // 被 60s 的 run_command 卡住可见性);result(history 回灌)严格保持原序。
        await Promise.all(
          started.map(async (pending, offset) => {
            const outcome = await pending;
            executionEvents(index + offset, parseArgs(batch[offset].arguments), outcome);
          }),
        );
        for (let offset = 0; offset < batch.length; offset++) {
          const callIndex = index + offset;
          const outcome = await started[offset];
          record(callIndex, outcome);
          resultEvent(callIndex, outcome, null);
        }
        request.onEvent({ type: 'done' });
        index = end;
        continue;
      }

      if (
        isParallelOrchestrationCall(current.name, toolRuntime) &&
        !(request.policy.mode === 'plan' && isPlanBlocked(current, toolRuntime))
      ) {
        // 连续编排调用(sub-agent)：按并发上限分块,块内并发。权限确认按原序;全部 header
        // 必须先于首个 execute——渲染侧靠 header 建组容器批,先收口会让后续 header 另起新组。
        const concurrency = Math.max(1, request.orchestrationConcurrency ?? config.subAgentConcurrency);
        let end = index;
        while (
          end < calls.length &&
          isParallelOrchestrationCall(calls[end].name, toolRuntime) &&
          !request.isDenied(calls[end].name) &&
          !(request.policy.mode === 'plan' && isPlanBlocked(calls[end], toolRuntime))
        )
          end++;
        const batch = calls.slice(index, end);
        const entries: ResourceEntry[] = [];

        for (let offset = 0; offset < batch.length; offset++) {
          const call = batch[offset];
          const parsed = parseArgs(call.arguments);
          const target = resolvePermissionTarget(call, parsed, toolRuntime);
          let denied: ToolOutcome | undefined;
          if (request.signal?.aborted) {
            denied = interruptedOutcome();
          } else if (target.tool && target.valid) {
            const decision = await checkPermission(target.tool, target.args ?? {}, request.signal, {
              prompt: request.permissionPrompt,
            });
            request.onEvent({ type: 'permission', call, callIndex: index + offset, decision });
            // 引导打断也会让 checkPermission 返回 deny；那不是用户拒绝，必须回灌 aborted。
            if (decision === 'deny') denied = permissionDeniedOutcome(target.name, request.signal);
          }
          entries.push({
            call,
            parsed,
            diff: { preWriteOld: null, editStartLine: 1 },
            ...(denied ? { denied } : {}),
          });
        }

        for (const entry of entries) request.onEvent({ type: 'header', call: entry.call });
        const firstAllowed = entries.find((entry) => !entry.denied);
        if (firstAllowed) request.onEvent({ type: 'start', tool: firstAllowed.call.name });

        // 动态补位池:启动上限 concurrency,任意一个完成立即补位下一个——静态分块时
        // 「7 个任务、1 个跑 10 分钟」会让第 5 分钟起 4 个槽位空转而 6/7 号干等,总耗时
        // ≈最慢链;补位后 ≈最满调度。
        // 完成即发:usage/host_outcome/trace_end 在各 outcome 落地瞬间发出(快完成的
        // 子 agent 不再被批内前面的慢调用卡住可见性)。history 回灌(result 事件)严格
        // 保持 provider 原调用序——批校验按 assistant tool_calls 逐位配对 id。
        // 实现用 worker 循环而非「补位回调 + outcomes.map」:outcomes 是稀疏数组,
        // Array.prototype.map 会跳过未启动槽位的洞,补位链条会在第 N+1 个断掉。
        const outcomes: Array<Promise<ToolOutcome>> = new Array(entries.length);
        let cursor = 0;
        const runWorker = async (): Promise<void> => {
          while (cursor < entries.length) {
            const position = cursor++;
            const entry = entries[position];
            const outcome = entry.denied
              ? entry.denied
              : await execute(entry.call, request.argumentErrorHint(entry.call.name), (lockedArgs) => {
                  entry.diff = readDiffContext(entry.call, lockedArgs, jailResolve);
                });
            outcomes[position] = Promise.resolve(outcome);
            executionEvents(index + position, entry.parsed, outcome);
          }
        };
        await Promise.all(Array.from({ length: Math.min(concurrency, entries.length) }, () => runWorker()));

        for (let offset = 0; offset < entries.length; offset++) {
          const outcome = await outcomes[offset];
          const callIndex = index + offset;
          record(callIndex, outcome);
          resultEvent(callIndex, outcome, entries[offset].denied ? null : entries[offset].parsed, entries[offset].diff);
          invalidate(outcome);
        }
        if (firstAllowed) request.onEvent({ type: 'done' });
        index = end;
        continue;
      }

      if (
        isResourceLockedCall(current, toolRuntime) &&
        !(request.policy.mode === 'plan' && isPlanBlocked(current, toolRuntime))
      ) {
        let end = index;
        while (
          end < calls.length &&
          isResourceLockedCall(calls[end], toolRuntime) &&
          !request.isDenied(calls[end].name) &&
          !(request.policy.mode === 'plan' && isPlanBlocked(calls[end], toolRuntime))
        )
          end++;
        const batch = calls.slice(index, end);
        const entries: ResourceEntry[] = [];

        for (let offset = 0; offset < batch.length; offset++) {
          const call = batch[offset];
          const parsed = parseArgs(call.arguments);
          const target = resolvePermissionTarget(call, parsed, toolRuntime);
          let denied: ToolOutcome | undefined;
          if (request.signal?.aborted) {
            denied = interruptedOutcome();
          } else if (target.tool && target.valid) {
            const decision = await checkPermission(target.tool, target.args ?? {}, request.signal, {
              prompt: request.permissionPrompt,
            });
            request.onEvent({ type: 'permission', call, callIndex: index + offset, decision });
            // 引导打断也会让 checkPermission 返回 deny；那不是用户拒绝，必须回灌 aborted。
            if (decision === 'deny') denied = permissionDeniedOutcome(target.name, request.signal);
          }
          entries.push({
            call,
            parsed,
            diff: { preWriteOld: null, editStartLine: 1 },
            ...(denied ? { denied } : {}),
          });
        }

        for (const entry of entries) request.onEvent({ type: 'header', call: entry.call });
        const firstAllowed = entries.find((entry) => !entry.denied);
        if (firstAllowed) request.onEvent({ type: 'start', tool: firstAllowed.call.name });
        const started = entries.map((entry) => {
          if (entry.denied) return Promise.resolve(entry.denied);
          return execute(entry.call, request.argumentErrorHint(entry.call.name), (lockedArgs) => {
            entry.diff = readDiffContext(entry.call, lockedArgs, jailResolve);
          });
        });

        // 完成即发:usage/host_outcome/trace_end 落地瞬间发出;result(history 回灌)严格原序
        // ——批校验按 assistant tool_calls 逐位配对 id,同文件排队由 canonical file 锁保证。
        await Promise.all(
          started.map(async (pending, offset) => {
            const outcome = await pending;
            executionEvents(index + offset, entries[offset].parsed, outcome);
          }),
        );
        for (let offset = 0; offset < entries.length; offset++) {
          const callIndex = index + offset;
          const entry = entries[offset];
          const outcome = await started[offset];
          record(callIndex, outcome);
          resultEvent(callIndex, outcome, entry.denied ? null : entry.parsed, entry.diff);
          invalidate(outcome);
        }
        if (firstAllowed) request.onEvent({ type: 'done' });
        index = end;
        continue;
      }

      const call = calls[index];
      // 串行批中前一条被引导打断后，后续调用还没有开始；直接配对 ABORTED，绝不再做
      // 权限确认、模式拒绝或真实执行。
      if (request.signal?.aborted) {
        request.onEvent({ type: 'header', call });
        const outcome = interruptedOutcome();
        record(index, outcome);
        request.onEvent({ type: 'host_outcome', call, parsed: parseArgs(call.arguments) ?? {}, outcome });
        resultEvent(index, outcome, null);
        traceEnd(index, outcome);
        index++;
        continue;
      }
      if (request.policy.mode === 'plan' && isPlanBlocked(call, toolRuntime)) {
        request.onEvent({ type: 'header', call });
        const output = `错误:计划模式下禁用工具 ${call.name}(仅读探查,不改动文件 / 不跑命令)`;
        const outcome: ToolOutcome = {
          status: 'denied',
          code: 'MODE_DENIED',
          retryable: false,
          output,
          changedFiles: [],
          durationMs: 0,
        };
        record(index, outcome);
        resultEvent(index, outcome, null, undefined, false);
        traceEnd(index, outcome);
        index++;
        continue;
      }

      const parsed = parseArgs(call.arguments);
      const target = resolvePermissionTarget(call, parsed, toolRuntime);
      if (target.tool && target.valid) {
        const decision = await checkPermission(target.tool, target.args ?? {}, request.signal, {
          prompt: request.permissionPrompt,
        });
        request.onEvent({ type: 'permission', call, callIndex: index, decision });
        if (decision === 'deny') {
          request.onEvent({ type: 'header', call });
          // 引导打断也会让 checkPermission 返回 deny；那不是用户拒绝，必须回灌 aborted。
          const outcome = permissionDeniedOutcome(target.name, request.signal);
          record(index, outcome);
          resultEvent(index, outcome, null);
          traceEnd(index, outcome);
          index++;
          continue;
        }
      }

      request.onEvent({ type: 'header', call });
      const mutationCall = resolveMutationTarget(call, parsed, toolRuntime);
      const mutationParsed = toolRuntime.isFileMutationTool(mutationCall.call.name) ? mutationCall.parsed : null;
      let diff = readDiffContext(mutationCall.call, mutationParsed, jailResolve);
      request.onEvent({ type: 'start', tool: call.name });
      const perform = () =>
        execute(call, request.argumentErrorHint(call.name), (lockedArgs) => {
          if (mutationParsed) diff = readDiffContext(mutationCall.call, lockedArgs, jailResolve);
        });
      const outcome = batch && independent && desktop.has(index) ? await batch.run(perform) : await perform();
      record(index, outcome);
      executionEvents(index, parsed, outcome);
      request.onEvent({ type: 'done' });
      resultEvent(index, outcome, mutationParsed, diff);
      invalidate(outcome);
      index++;
    }

    if (orderedResults.some((result) => !result)) {
      throw new Error('Tool dispatcher did not settle every provider tool call.');
    }
    return {
      orderedResults: orderedResults as OrderedToolCallResult[],
      changedFiles: [...changedFiles],
      modelAttachments,
    };
  }
}

class LegacyToolDispatcher extends LegacyCompatibleToolDispatcher {
  constructor(dependencies: Partial<ToolDispatcherDependencies> = {}) {
    super('legacy', dependencies);
  }
}

class StagedToolDispatcher extends LegacyCompatibleToolDispatcher {
  constructor(dependencies: Partial<ToolDispatcherDependencies> = {}) {
    super('staged', dependencies);
  }
}

export function createLegacyToolDispatcher(dependencies: Partial<ToolDispatcherDependencies> = {}): ToolDispatcher {
  return new LegacyToolDispatcher(dependencies);
}

export function createStagedToolDispatcher(dependencies: Partial<ToolDispatcherDependencies> = {}): ToolDispatcher {
  return new StagedToolDispatcher(dependencies);
}
