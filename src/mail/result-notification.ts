import type { ScheduleRecord } from '../schedule/store.js';

export interface ScheduleRunMailInput {
  jobId: string;
  status: 'succeeded' | 'failed' | 'killed';
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  error?: string;
}

export interface ScheduleResultMail {
  subject: string;
  text: string;
  html: string;
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function statusLabel(status: ScheduleRunMailInput['status']): string {
  return status === 'succeeded' ? '成功' : status === 'failed' ? '失败' : '已终止';
}

export function buildScheduleResultMail(schedule: ScheduleRecord, run: ScheduleRunMailInput): ScheduleResultMail {
  const status = statusLabel(run.status);
  const detail = run.error ?? run.summary ?? '(无摘要)';
  const workspace = schedule.projectRoot ?? '(未绑定工作空间)';
  const subject = `[mocode] 定时任务${status} · ${schedule.name}`;
  const text = [
    `定时任务${status}`,
    `任务: ${schedule.name}`,
    `工作空间: ${workspace}`,
    `Job: ${run.jobId}`,
    `开始: ${run.startedAt}`,
    `结束: ${run.finishedAt ?? '(未结束)'}`,
    '',
    run.error ? `错误: ${run.error}` : `结果: ${run.summary ?? '(无摘要)'}`,
  ].join('\n');
  const html = `<h2>定时任务${escapeHtml(status)}</h2><p><b>任务:</b> ${escapeHtml(schedule.name)}<br><b>工作空间:</b> ${escapeHtml(workspace)}<br><b>Job:</b> ${escapeHtml(run.jobId)}<br><b>开始:</b> ${escapeHtml(run.startedAt)}<br><b>结束:</b> ${escapeHtml(run.finishedAt ?? '(未结束)')}</p><pre>${escapeHtml(detail)}</pre>`;
  return { subject, text, html };
}
