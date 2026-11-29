/**
 * G8 定时任务 → 记忆:把**失败的**定时任务运行落一条记忆。
 *
 * 为什么只记 failed / killed,不记 succeeded:
 *  - 成功的定时任务是可预期的常态,而且它的产物本来就在文件/邮件里可查,
 *    记忆里再存一条「今天也成功了」信息量接近零;
 *  - 真正的复用价值在失败——「昨天那个日报任务挂了、原因是 X」是下次会话
 *    唯一想立刻拿到的信息,而它现在只能靠 `/jobs` 翻日志。
 *  - 每天都成功的任务每天一条,30 天内就会把 `MAX_ACTIVE` 撑满并挤掉长期知识,
 *    这正是 R6 情节记忆当初要绕开的同一个坑。
 *
 * 为什么这个模块只接受扁平输入、不自己 `getJob`/`readJobLog`:
 *  - `readJobLog` 是 IO 且会读到很长的日志,放进可单测的纯逻辑里会让测试必须
 *    伪造 job 目录;
 *  - `finalizeScheduleRun` 已经算好 status/summary/error,再算一遍等于两份真相。
 *    这里只负责「把已算好的东西写成一条记忆」。
 *
 * 为什么失败必须静默:观测/记录不该拖垮主流程。定时任务的核心职责是跑完并
 * 发通知;写记忆失败(磁盘满、记忆关闭、被暂停)时,调用方拿到的东西不能变。
 * 与 `appendTrace` 同一口径。
 */

import { isMemoryEnabled } from '../config/index.js';
import { saveEntry, updateEntry } from '../memory/store.js';
import { memoryWriteBlockReason } from '../memory/write-gate.js';
import type { ScheduleRecord } from './store.js';

/**
 * 日志截断:保留头部与尾部,中间折叠。
 *
 * 为什么两头都要:头部通常写着这一步在干什么(命令、目标),尾部是真正的报错行与
 * 退出摘要。只留头部会丢掉「为什么失败」,只留尾部会丢掉「失败在哪一步」。
 * 中间大段是重复的输出,没有复用价值。
 */
const HEAD_CHARS = 600;
const TAIL_CHARS = 200;

const STATUS_LABEL: Record<'failed' | 'killed', string> = {
  failed: '运行失败',
  killed: '被强制终止',
};

export interface ScheduleFailureInput {
  schedule: Pick<ScheduleRecord, 'id' | 'name' | 'cron'>;
  /** 只有这两种会写记忆;succeeded 由调用方在进入本模块之前就排除掉。 */
  status: 'failed' | 'killed';
  jobId: string;
  startedAt: string;
  finishedAt: string;
  /** 已含 exit code 与日志(由 finalizeScheduleRun 拼好),这里只负责截断。 */
  error?: string;
}

/** 头尾保留 + 中间折叠。空/短文本原样返回,不加任何标记。 */
export function clipFailureLog(text: string): string {
  const raw = String(text ?? '');
  if (raw.length <= HEAD_CHARS + TAIL_CHARS) return raw;
  const removed = raw.length - HEAD_CHARS - TAIL_CHARS;
  return `${raw.slice(0, HEAD_CHARS)}\n…[截断 ${removed} 字符]…\n${raw.slice(-TAIL_CHARS)}`;
}

/**
 * 确定性条目名。
 *
 * 用 `schedule.id` 而不是 `schedule.name`:name 可以被用户改,改名后若换了 id
 * 就会在同一件事上留下第二条记忆,而「这个任务一直挂」应该是一条记录被刷新。
 * id 是 `sch-<时间戳>-<随机>`,slugify 后仍是稳定字符串。
 */
export function scheduleFailureMemoryName(scheduleId: string): string {
  return `定时任务失败记录 ${scheduleId}`;
}

/**
 * 拼出可写进记忆的三段文本。
 *
 * trigger 必须带任务名,不能写成「定时任务失败时」——那会被**所有** schedule 的
 * 运行失败命中,前摄通道会在无关任务上反复弹一条不相关的记录。
 */
export function buildScheduleFailureMemory(input: ScheduleFailureInput): {
  name: string;
  summary: string;
  body: string;
  trigger: string;
  action: string;
} {
  const label = STATUS_LABEL[input.status];
  const summary = `定时任务「${input.schedule.name}」${label}`;
  const log = clipFailureLog(input.error ?? '');
  const body = [
    `定时任务「${input.schedule.name}」${label}。`,
    '',
    `- schedule: ${input.schedule.id}${input.schedule.cron ? `(cron: ${input.schedule.cron})` : '(仅 webhook 触发)'}`,
    `- job: ${input.jobId}`,
    `- 开始: ${input.startedAt}`,
    `- 结束: ${input.finishedAt}`,
    '',
    log ? `错误与日志(头尾保留):\n${log}` : '没有可用的错误输出(job 只留下了状态)。',
  ].join('\n');
  return {
    name: scheduleFailureMemoryName(input.schedule.id),
    summary,
    body,
    trigger: `定时任务「${input.schedule.name}」${label}或需要排查它的执行结果时`,
    action: `先看 .mocode/jobs/${input.jobId}/ 的完整日志与本文的 error 根因;修好后用 mocode schedule run 复跑验证。`,
  };
}

/**
 * 写入或刷新这条记录。**永不抛出**。
 *
 * 返回 `'written' | 'updated' | 'skipped' | 'failed'`,只为测试与将来的观测留下
 * 一个可断言的结果;生产调用方忽略返回值即可。
 */
export function rememberScheduleFailure(input: ScheduleFailureInput): 'written' | 'updated' | 'skipped' | 'failed' {
  // 两道闸:关闭(配置)与暂停(本会话)。任一成立就什么都不做——
  // 与 saveEntry/updateEntry 内部的总闸同口径,但在这里先判一次可以省掉
  // 拼装文本与读全库的开销。
  if (!isMemoryEnabled() || memoryWriteBlockReason()) return 'skipped';
  try {
    const draft = buildScheduleFailureMemory(input);
    const saved = saveEntry({
      name: draft.name,
      summary: draft.summary,
      body: draft.body,
      // pitfall:这不是「事实」也不是「决策」,是一条「别再踩」的教训。
      type: 'pitfall',
      // 定时任务属于这个工作区,跨工作区共享它会变成别人的噪音。
      scope: 'project',
      trigger: draft.trigger,
      action: draft.action,
      // source 留 null 是有意的:source.session 的语义是「某个会话里产生的」,
      // 而定时任务运行不是会话。硬填一个 run.id 会让 `/memory show` 把它显示成
      // 「会话内工具写入」,那是错的归属,比不填更糟。
    });
    if (saved.ok) return 'written';
    if ('exists' in saved && saved.exists) {
      // 同一个任务再次失败:刷新同一条,而不是新增。这里必须带上 trigger/action,
      // 否则「刷新」会把上一轮写的条件与动作丢掉,只留下新日志。
      const updated = updateEntry(saved.exists, {
        summary: draft.summary,
        body: draft.body,
        trigger: draft.trigger,
        action: draft.action,
        reason: `定时任务「${input.schedule.name}」再次${STATUS_LABEL[input.status]}`,
      });
      return updated.ok ? 'updated' : 'failed';
    }
    return 'failed';
  } catch {
    // 观测失败绝不冒泡:调用方还要发邮件、更新运行记录。
    return 'failed';
  }
}
