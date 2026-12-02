import { createHash } from 'node:crypto';
import type { ToolOutcome } from '../tools/types.js';

const WINDOW_STEPS = 6;
const REPEATED_STEPS = 3;
const MAX_REMINDERS = 3;

/**
 * #convergence B:长探索连击阈值。连续这么多个「只有代码探查三件套、无提交、无失败、
 * 无外部观测变化」的批次后,给一次 advisory——这是「乱撞」的另一种实测形态:不重复
 * 调用(上面的重复检测抓不到),但每步都在换新目标读,产出为零。指标侧对照:
 * session/short-path-metrics.ts 的 readCallsBeforeFirstEdit(健康路径通常 1-3);
 * 阈值取 7 兼顾审计类正当深读(提醒一次性且措辞允许继续)。
 */
const EXPLORATION_STREAK_STEPS = 7;
/** 探索连击每 turn 至多提醒一次:它是 advisory,连发就成了噪声。 */
const EXPLORATION_REMINDERS_MAX = 1;

/** 代码探查三件套,与 short-path-metrics 的 READ_ONLY_TOOLS 保持同集合。 */
const EXPLORATION_TOOLS = new Set(['read_file', 'grep', 'glob']);

/**
 * #stall 同一组确定性失败连续出现 5 次才停止；前 4 次仍让模型有机会修正。
 * 网络错/进程失败这类 retryable 错误不在其中——重试本身是正当策略。
 */
const DETERMINISTIC_FAILURE_STEPS = 5;

const DETERMINISTIC_CODES = new Set<string>([
  'INVALID_ARGUMENTS',
  'INVALID_JSON',
  'INVALID_TOOL_SCHEMA',
  'UNKNOWN_TOOL',
  'TOOL_DISABLED',
  'MODE_DENIED',
  'PERMISSION_DENIED',
  'SANDBOX_DENIED',
  'CHANGE_CONFLICT',
  'EDIT_CONFLICT',
  'PATCH_INVALID',
  'POSTCONDITION_FAILED',
]);

export interface StallInfo {
  tool: string;
  code: string;
}

interface StepObservations {
  successes: Set<string>;
  failures: Set<string>;
  observedChange: boolean;
  committed: boolean;
  /** 本批含探查三件套的成功调用(探索连击的构成要件)。 */
  explored: boolean;
}

/** 每次模型决策只计一轮。观察重复的结果或错误类型，工具本身始终照常执行。 */
export class TurnProgressGuard {
  private recent: StepObservations[] = [];
  private current?: StepObservations;
  private remindersSent = 0;
  private explorationStreak = 0;
  private explorationRemindersSent = 0;
  /** 上一批唯一的那条确定性失败签名及其连续批次数；只统计相邻模型步。 */
  private lastFailureKey?: string;
  private lastFailureCount = 0;
  /**
   * 熔断专用记账:独立于 `current`。`current` 是提醒桶,takeReminder 会在下次模型请求前
   * 取走并清空;若熔断复用它,提醒一取走就再也看不到重复。这里按批累积,endStep 结算。
   */
  private stallKeys = new Set<string>();
  private stallProgressed = false;

  record(tool: string, argsHash: string, outcome: ToolOutcome): void {
    if (outcome.status === 'aborted') return;
    // 熔断用的记账不受提醒额度/清空影响:提醒是 advisory,与是否停止重复无关。
    if (outcome.status !== 'success') {
      if (!outcome.retryable && DETERMINISTIC_CODES.has(outcome.code)) {
        this.stallKeys.add(`${tool}\u0000${outcome.code}\u0000${argsHash}`);
      }
    } else if (outcome.changeSet?.changedFiles.length || outcome.changedFiles?.length) {
      this.stallProgressed = true;
    }

    // 提醒通道:额度用尽后不再观测(与旧语义一致)。熔断记账已在上面独立完成。
    if (this.remindersSent >= MAX_REMINDERS) return;
    const step = (this.current ??= {
      successes: new Set(),
      failures: new Set(),
      observedChange: false,
      committed: false,
      explored: false,
    });
    if (outcome.status !== 'success') {
      step.failures.add(`${tool} (${outcome.code})`);
    } else if (outcome.changeSet?.changedFiles.length) {
      step.committed = true;
    } else if (outcome.changedFiles?.length || outcome.modelAttachments?.length) {
      // 进程周围的文件扫描也能看到外部写入。保留本批观察，但只有明确提交的改动重置历史。
      step.observedChange = true;
    } else {
      const hash = createHash('sha256').update(outcome.output).digest('hex');
      step.successes.add(`${tool}/${argsHash}/${hash}`);
      if (EXPLORATION_TOOLS.has(tool)) step.explored = true;
    }
  }

  /**
   * #stall 每个工具批结束后调用一次：同一工具、同一参数、同一确定性错误码在相邻模型步
   * 连续出现 5 次才熔断。判据刻意收窄——同一步内并发重复不算（模型还没看到结果），
   * 参数或错误码变了算换做法，本步提交过改动算状态已变化。不结算提醒也不清 current：
   * 提醒仍由 takeReminder 在下次模型请求前取走，两条通道互不干扰。
   */
  endStep(): StallInfo | undefined {
    const keys = [...this.stallKeys];
    const progressed = this.stallProgressed;
    // 结算即清空：下一批从零开始，提醒通道完全独立。
    this.stallKeys.clear();
    this.stallProgressed = false;
    if (progressed || keys.length !== 1) {
      this.lastFailureKey = undefined;
      this.lastFailureCount = 0;
      return undefined;
    }
    const key = keys[0];
    if (this.lastFailureKey !== key) {
      this.lastFailureKey = key;
      this.lastFailureCount = 1;
      return undefined;
    }
    this.lastFailureCount += 1;
    if (this.lastFailureCount < DETERMINISTIC_FAILURE_STEPS) return undefined;
    this.lastFailureKey = undefined;
    this.lastFailureCount = 0;
    const [tool, code] = key.split('\u0000');
    return { tool, code };
  }

  /** 下一次模型请求前结算整批。并行工具的完成顺序不影响判断。 */
  takeReminder(): string | undefined {
    const step = this.current;
    if (!step) return;
    this.current = undefined;
    if (step.committed) {
      this.recent = [];
      this.explorationStreak = 0;
      this.lastFailureKey = undefined;
      this.lastFailureCount = 0;
      // 提交是真实产出:新一轮漫游是独立事件,提醒额度随之重置(每段连击各一次)。
      this.explorationRemindersSent = 0;
      return;
    }
    // #convergence B:探索连击计数。探查三件套 + 无失败 + 无外部观测 → 连击 +1;
    // 失败/观测变化/非探查批只**冻结**计数(那是诊断或验证,不是漫游,但也不算产出)。
    if (step.explored && step.failures.size === 0 && !step.observedChange) this.explorationStreak += 1;

    // ── 重复检测(与旧逻辑同语义:窗口照推、条件不满足就跳过) ──
    if (this.recent.length === WINDOW_STEPS) this.recent.shift();
    const previous = this.recent.slice();
    this.recent.push(step);
    if (!step.observedChange && previous.length >= REPEATED_STEPS - 1) {
      const hasNewEvidence = [...step.successes].some((key) => !previous.some((s) => s.successes.has(key)));
      if (!hasNewEvidence) {
        const repeated = (key: string, kind: 'failures' | 'successes'): boolean =>
          previous.filter((s) => s[kind].has(key)).length >= REPEATED_STEPS - 1;
        const failure = [...step.failures].find((key) => repeated(key, 'failures'));
        const repeatedResult = [...step.successes].some((key) => repeated(key, 'successes'));
        if (failure || repeatedResult) {
          // 重复提醒比连击更具体,触发即结算连击——它已让模型停下用已有证据。
          this.remindersSent++;
          this.recent = [];
          this.explorationStreak = 0;
          const evidence = failure ? `${failure} recurred` : 'The same call returned the same result';
          return (
            `## Repeated tool results\n${evidence} on at least ${REPEATED_STEPS} recent model steps. ` +
            'Use the evidence already gathered. If the requested outcome is verified, finish. ' +
            'Otherwise choose a check or action that can resolve the remaining uncertainty.'
          );
        }
      }
    }

    // ── 探索连击(排在重复检测之后:更具体的提醒优先;重复路径的「不满足」不拦截这里,
    // 换着新目标读正是要走得到本分支的形态) ──
    if (
      this.explorationStreak >= EXPLORATION_STREAK_STEPS &&
      this.explorationRemindersSent < EXPLORATION_REMINDERS_MAX
    ) {
      const streak = this.explorationStreak;
      this.explorationRemindersSent++;
      this.explorationStreak = 0;
      return (
        `## Long exploration without a change\n${streak} recent steps were read-only ` +
        'with no edit committed and no failure to diagnose. If the gathered evidence already supports the ' +
        'requested change or answer, act or answer now; if one specific fact is still missing, get exactly that ' +
        'fact next — not another broad read. If this is deliberate methodical research, cover the remaining ' +
        'ground and deliver. Further undirected browsing spends steps and context for no progress.'
      );
    }
    return undefined;
  }
}

export function createTurnProgressGuard(): TurnProgressGuard {
  return new TurnProgressGuard();
}
