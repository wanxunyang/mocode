import { getJob, readJobLog, updateJob } from '../jobs/store.js';
import { buildScheduleResultMail } from '../mail/result-notification.js';
import { getMailStatus, sendConfiguredMail } from '../mail/index.js';
import { rememberScheduleFailure } from './memory-handoff.js';
import type { ScheduleRecord } from './store.js';
import { updateScheduleRun, type ScheduleRunRecord, type NotificationStatus } from './runs.js';

export type MailSender = (subject: string, text: string, html: string) => Promise<void>;

export async function finalizeScheduleRun(
  schedule: ScheduleRecord,
  run: ScheduleRunRecord,
  options: { sendMail?: MailSender } = {},
): Promise<ScheduleRunRecord> {
  const job = getJob(run.jobId);
  const status = job?.status === 'killed' ? 'killed' : job?.status === 'succeeded' ? 'succeeded' : 'failed';
  const log = readJobLog(run.jobId, 8_000);
  const finishedAt = new Date().toISOString();
  const error =
    status === 'failed' ? (job?.exitCode !== undefined ? `exit code ${job.exitCode}\n${log}` : log) : undefined;
  const summary = status === 'succeeded' ? log : undefined;
  let notification: NotificationStatus = 'skipped';
  if (status !== 'killed' && schedule.notifyEmail !== false) {
    let sender = options.sendMail;
    if (!sender)
      sender = async (subject, text, html) => {
        if (!(await sendConfiguredMail(subject, text, html))) throw new Error('mail-not-sent');
      };
    if (!getMailStatus().cfg && !options.sendMail) notification = 'skipped';
    else {
      try {
        const mail = buildScheduleResultMail(schedule, {
          jobId: run.jobId,
          status,
          startedAt: run.startedAt,
          finishedAt,
          summary,
          error,
        });
        await sender(mail.subject, mail.text, mail.html);
        notification = 'sent';
      } catch {
        notification = 'failed';
      }
    }
  }
  const updated = updateScheduleRun(run.id, { status, finishedAt, summary, error, notification }) ?? run;
  // G8:失败/被终止的运行落一条记忆,下次会话不必再翻 /jobs 才知道哪个定时任务挂了。
  //
  // 放在 updateScheduleRun **之后**:记忆里引用的 jobId/finishedAt 必须与运行记录一致,
  // 否则用户照着记忆去查 job 会看到「还在 running」。
  // 只记 failed/killed:成功的产物本来可查,而且每天一条会挤占 MAX_ACTIVE(见 handoff 注释)。
  // 这是 best-effort:rememberScheduleFailure 内部已 try/catch 且受记忆总闸约束。
  if (status === 'failed' || status === 'killed') {
    rememberScheduleFailure({
      schedule,
      status,
      jobId: run.jobId,
      startedAt: run.startedAt,
      finishedAt,
      // killed 没有 error(那只在 failed 时拼),但日志同样有诊断价值 ——
      // 例如被 SIGKILL 前最后一行输出往往就是线索。
      error: error ?? log,
    });
  }
  return updated;
}

export function markScheduleJob(jobId: string, scheduleId: string, runId: string): void {
  updateJob(jobId, { scheduleId, scheduleRunId: runId });
}
