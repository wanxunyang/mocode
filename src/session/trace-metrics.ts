import { readFileSync } from 'node:fs';
import type { AgentTraceEvent } from './trace.js';

export interface TraceMetrics {
  toolCalls: number;
  toolFailures: number;
  /** Whether at least one failed tool name succeeded in a later model step. */
  toolRecovery: boolean;
  /** Distinct tool names that produced a failure. */
  toolRecoveryAttempts: number;
  /** Distinct failed tool names that later produced a success. */
  toolRecoveries: number;
  firstSuccessRate: number;
  modelRetries: number;
  retries: number;
  tokens: number | null;
  durationMs: number;
  /** Successful ask_human calls observed in the structured trace. */
  askHumanCount: number;
}

function countAskHumanCalls(events: readonly AgentTraceEvent[]): number {
  return events.filter((event) => event.type === 'ask_human_call' && event.data.status === 'success').length;
}

export function reduceTraceMetrics(events: readonly AgentTraceEvent[]): TraceMetrics {
  // 主事件 + 顶层编排调用的 nestedUsage 覆盖整棵子代理树；
  // 子事件只用于按 parentCallId 诊断，不能再次累计，否则同一请求重复计数。
  const mainEvents = events.filter((event) => event.data.agentRole !== 'sub-agent');
  const ends = mainEvents.filter((event) => event.type === 'tool_call_end');
  const failedTools = new Set<string>();
  const earliestFailureStep = new Map<string, number>();
  const recoveredTools = new Set<string>();
  let successes = 0;
  let tokens = 0;
  let hasTokens = false;
  for (const event of ends) {
    const tool = typeof event.data.tool === 'string' ? event.data.tool : '';
    const status = String(event.data.status ?? 'error');
    if (status === 'success') {
      successes++;
      const failedStep = earliestFailureStep.get(tool);
      if (tool && failedStep !== undefined && event.step !== undefined && event.step > failedStep) {
        recoveredTools.add(tool);
      }
    } else if (tool) {
      failedTools.add(tool);
      if (event.step !== undefined) {
        const previousStep = earliestFailureStep.get(tool);
        if (previousStep === undefined || event.step < previousStep) earliestFailureStep.set(tool, event.step);
      }
    }
  }
  for (const event of mainEvents) {
    const value =
      event.type === 'model_end'
        ? event.data.totalTokens
        : event.type === 'tool_call_end'
          ? (event.data.nestedUsage as { totalTokens?: unknown } | undefined)?.totalTokens
          : undefined;
    if (typeof value === 'number' && Number.isFinite(value)) {
      tokens += value;
      hasTokens = true;
    }
  }
  const modelRetries = mainEvents.filter((event) => event.type === 'model_retry').length;
  const turnEnd = [...mainEvents].reverse().find((event) => event.type === 'turn_end');
  return {
    toolCalls: mainEvents.filter((event) => event.type === 'tool_call_start').length,
    toolFailures: ends.length - successes,
    toolRecovery: recoveredTools.size > 0,
    toolRecoveryAttempts: failedTools.size,
    toolRecoveries: recoveredTools.size,
    firstSuccessRate: ends.length ? successes / ends.length : 1,
    modelRetries,
    retries: modelRetries,
    tokens: hasTokens ? tokens : null,
    durationMs: Number(turnEnd?.data.durationMs ?? 0),
    askHumanCount: countAskHumanCalls(mainEvents),
  };
}

/** Reads event JSONL; malformed/legacy summary lines are ignored. */
export function readTraceEvents(file: string): AgentTraceEvent[] {
  const events: AgentTraceEvent[] = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as Partial<AgentTraceEvent>;
      if (
        value.schemaVersion === 1 &&
        typeof value.type === 'string' &&
        typeof value.sessionId === 'string' &&
        typeof value.turnId === 'number' &&
        value.data &&
        typeof value.data === 'object'
      ) {
        events.push(value as AgentTraceEvent);
      }
    } catch {
      // One corrupt best-effort trace line must not hide the remaining run.
    }
  }
  return events;
}

export function readTraceMetrics(file: string): TraceMetrics {
  return reduceTraceMetrics(readTraceEvents(file));
}
