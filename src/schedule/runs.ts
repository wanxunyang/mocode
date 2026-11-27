import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { getSandboxRoot } from '../sandbox/index.js';

export type ScheduleRunStatus = 'running' | 'succeeded' | 'failed' | 'killed';
export type NotificationStatus = 'sent' | 'skipped' | 'failed';

export interface ScheduleRunRecord {
  id: string;
  scheduleId: string;
  jobId: string;
  status: ScheduleRunStatus;
  startedAt: string;
  finishedAt?: string;
  summary?: string;
  error?: string;
  notification?: NotificationStatus;
}

function root(): string {
  return path.join(getSandboxRoot() ?? process.cwd(), '.mocode', 'schedules', 'runs');
}
function file(id: string): string {
  return path.join(root(), `${id}.json`);
}
export function createScheduleRunId(): string {
  return `run-${Date.now()}-${randomBytes(2).toString('hex')}`;
}
export function saveScheduleRun(record: ScheduleRunRecord): void {
  fs.mkdirSync(root(), { recursive: true });
  const target = file(record.id);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, target);
}
export function getScheduleRun(id: string): ScheduleRunRecord | null {
  try {
    return JSON.parse(fs.readFileSync(file(id), 'utf8')) as ScheduleRunRecord;
  } catch {
    return null;
  }
}
export function updateScheduleRun(id: string, patch: Partial<ScheduleRunRecord>): ScheduleRunRecord | null {
  const current = getScheduleRun(id);
  if (!current) return null;
  const next = { ...current, ...patch };
  saveScheduleRun(next);
  return next;
}
export function listScheduleRuns(scheduleId?: string): ScheduleRunRecord[] {
  let files: string[];
  try {
    files = fs.readdirSync(root());
  } catch {
    return [];
  }
  return files
    .filter((name) => name.endsWith('.json'))
    .flatMap((name) => {
      try {
        const record = JSON.parse(fs.readFileSync(path.join(root(), name), 'utf8')) as ScheduleRunRecord;
        return !scheduleId || record.scheduleId === scheduleId ? [record] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
