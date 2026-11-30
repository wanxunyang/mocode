// 失败工具调用的会话内记录器。
//
// 为什么不在轮末回头翻 history:失败原因可能是 `outcome.code`(TIMEOUT / DENIED / CHANGE_CONFLICT),
// 也可能藏在 output 的前缀里,回头嗅探字符串既漏判又误判。工具结果本来就带着结构化 outcome,
// 在它到达的那一刻记一笔最省事、也最准。
//
// 只记 run_command:其余工具的失败是 agent 自己会当场处理的(重试 / 改参数),
// 拿来当"下一步"推荐会变成噪音。

import type { OutcomeLike } from './types.js';

export interface FailedCommand {
  command: string;
  code?: string;
}

let pending: FailedCommand[] = [];

/** 工具结果到达时调。非 run_command / 非失败 → 直接返回。 */
export function recordToolOutcome(
  name: string,
  args: Record<string, unknown> | null,
  outcome: OutcomeLike | undefined,
): void {
  if (name !== 'run_command') return;
  if (!outcome || outcome.status === 'success') return;
  const raw = args?.command;
  if (typeof raw !== 'string' || !raw.trim()) return;
  const command = raw.trim().split('\n')[0]!.slice(0, 80);
  if (pending.some((item) => item.command === command)) return;
  pending.push({ command, ...(outcome.code ? { code: outcome.code } : {}) });
  if (pending.length > 3) pending = pending.slice(-3);
}

/** 取走本轮失败命令(取走即清空)。 */
export function drainFailedCommands(): FailedCommand[] {
  const out = pending;
  pending = [];
  return out;
}

/** 新一轮开始:丢弃上一轮残留。 */
export function resetFailedCommands(): void {
  pending = [];
}
