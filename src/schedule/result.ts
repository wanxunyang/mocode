import { getJob, readJobLog, updateJob } from '../jobs/store.js';
import { buildScheduleResultMail } from '../mail/result-notification.js';
import { getMailStatus, sendConfiguredMail } from '../mail/index.js';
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
          finishedAt: new Date().toISOString(),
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
  return (
    updateScheduleRun(run.id, { status, finishedAt: new Date().toISOString(), summary, error, notification }) ?? run
  );
}

export function markScheduleJob(jobId: string, scheduleId: string, runId: string): void {
  updateJob(jobId, { scheduleId, scheduleRunId: runId });
}
