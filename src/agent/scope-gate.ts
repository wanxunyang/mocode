// 范围确认闸:有活动计划时,该计划范围内的首批文件写操作必须先有一次「已回答的 ask_human」。
//
// 动机(2026-12-12,MemoryBear 权限会话复盘):agent 把自己上一轮写的设计文档当需求源,
// 一句「按照文档开始实现」后 6 小时 533 次工具调用零提问,全部跑偏。提示词层的 ASK 清单
// 六条全命中却零执行——背景建议在长上下文里被稀释,唯一被证明有效的通道是近场工具结果。
// 所以把「确认」做成写操作的硬前置:denied outcome 是模型必须回应的近场输入。
//
// 三条边界(与用户确认过的设计):
//   1. 无活动计划 → 完全不设闸(单点聚焦小改零摩擦)。
//   2. 确认绑定**范围指纹**(标题+Goal+各步骤正文),排除勾选状态/序号/◀进行时后缀/Progress
//      ——plan_update 是全量替换,每勾一步都会重写计划;若绑定全文哈希会变成逐步骚扰。
//      勾进度不失效;模型真的改了「要做什么」(增删步骤/改目标文件)才重新落闸。
//   3. ask_human 被取消或通道不可用不算确认——用户没回答就没有授权。
//
// 状态按 notesFilePath(会话+notesScope)键控:子代理有自己的 sub-agents/<uuid> 工作面,
// 通常无计划 → 天然不设闸;父计划的确认也不会泄漏给子代理。进程内存活即可:确认是
// 「本次运行中用户点过头」的语义,重启后重新确认一次是合理代价。
import { createHash } from 'node:crypto';
import { extractActivePlanSection } from '../config/index.js';
import { getNotesFilePath } from '../session/notes.js';
import { t } from '../i18n/index.js';
import type { ToolOutcome } from '../tools/types.js';

/** notesFilePath → 已确认的范围指纹。 */
const confirmedScopes = new Map<string, string>();

/**
 * 计划段的范围指纹(纯函数,可单测)。只取「要做什么」:
 * 标题、Goal、每个步骤去掉复选框/序号/◀后缀后的正文(含 **title** — content)。
 * 排除:勾选状态([ ]/[x])、步骤序号、进行时标签、### Progress 计数。
 */
export function planScopeFingerprint(section: string): string {
  const lines = section.replace(/\r\n?/g, '\n').split('\n');
  const title = lines[0]?.replace(/^## Plan:\s*/, '').trim() ?? '';
  const goal =
    lines
      .find((l) => /^Goal:\s*/.test(l))
      ?.replace(/^Goal:\s*/, '')
      .trim() ?? '';
  const steps: string[] = [];
  for (const line of lines) {
    const m = line.match(/^- \[[ x]\]\s*\d+\.\s*(.+)$/);
    if (!m) continue;
    // ◀ 之后是 in_progress 的进行时展示文案,不属于范围。
    const body = m[1];
    const cut = body.lastIndexOf('◀');
    steps.push((cut >= 0 ? body.slice(0, cut) : body).trim());
  }
  return createHash('sha256').update(JSON.stringify({ title, goal, steps })).digest('hex');
}

/** 当前工作面的范围指纹;无会话/无活动计划返 null。 */
function currentScope(): { key: string; fingerprint: string } | null {
  const key = getNotesFilePath();
  if (!key) return null;
  const section = extractActivePlanSection();
  if (!section) return null;
  return { key, fingerprint: planScopeFingerprint(section) };
}

/**
 * 写操作前置检查:有活动计划且当前范围未确认 → 返回 denied outcome(调用方直接回灌,
 * 不执行工具);其余一律 undefined(放行)。isMutation 由调用方用 toolRuntime 判定,
 * 本模块不依赖 registry。MODE_DENIED 是确定性错误码:模型连续 5 次无视本闸会触发
 * progress-guard 的 stall 熔断收口,不会无限撞闸。
 */
export function checkScopeGate(name: string, isMutation: (name: string) => boolean): ToolOutcome | undefined {
  if (!isMutation(name)) return undefined;
  const scope = currentScope();
  if (!scope) return undefined;
  if (confirmedScopes.get(scope.key) === scope.fingerprint) return undefined;
  return {
    status: 'denied',
    code: 'MODE_DENIED',
    retryable: false,
    output:
      `错误:范围未确认——当前有活动计划,但用户还没确认过这份计划的改动范围,禁止执行 ${name}。\n` +
      '先调用 ask_human 向用户确认:列出「要改的文件 → 每个动什么 → 为什么」;方向性决定' +
      '(新增表/改 schema/架构选型/两种实质不同做法)给 2-4 个选项,各附代价与影响和你的推荐,由用户决断。\n' +
      '用户回答后本闸自动放行;只读探查不受限制。用户取消提问不算确认。',
    changedFiles: [],
    durationMs: 0,
  };
}

/**
 * 工具结果后置观察:ask_human 成功且用户真的回答了(非取消、非 supervised 不可用)
 * → 把**此刻**的范围指纹记为已确认。计划刚被更新过也正确:确认的是最新范围。
 */
export function recordScopeGateAnswer(name: string, outcome: ToolOutcome): void {
  if (name !== 'ask_human' || outcome.status !== 'success') return;
  const output = outcome.output ?? '';
  if (output === t('askHuman.cancelled') || output.startsWith('ask_human is unavailable')) return;
  const scope = currentScope();
  if (!scope) return;
  confirmedScopes.set(scope.key, scope.fingerprint);
}

/** 测试隔离:清空进程内确认状态。 */
export function resetScopeGate(): void {
  confirmedScopes.clear();
}
