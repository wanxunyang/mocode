import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseCron } from './schedule-cron.js';

// 表达式解析/匹配/下次时间只在 schedule-cron.ts 维护一份：renderer 也要用它算预览。
export { cronMatches, nextRunAt, parseCron } from './schedule-cron.js';

export type ScheduleRunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';
export interface DesktopSchedule {
  id: string; name: string; prompt: string; cron: string; enabled: boolean;
  projectId: string; projectRoot: string; notifyEmail: boolean; createdAt: string; lastRunAt?: string;
  /**
   * 绑定到该工作空间里的一条具体对话。
   *
   * 空 = 每次触发新建一个任务（默认行为）；有值 = 触发时在那条对话里追加一轮，
   * 不新建任务、不新开会话 —— 用户想看的是「同一个上下文里持续追加的结论」。
   */
  sessionId?: string;
}
export interface DesktopScheduleRun {
  id: string; scheduleId: string; taskId: string; status: ScheduleRunStatus;
  startedAt: string; finishedAt?: string; summary?: string; error?: string; notification?: 'sent' | 'skipped' | 'failed';
}

export interface ScheduleStore {
  list(): DesktopSchedule[];
  save(input: Omit<DesktopSchedule, 'id' | 'createdAt'> & { id?: string }): DesktopSchedule;
  remove(id: string): boolean;
  update(id: string, patch: Partial<DesktopSchedule>): DesktopSchedule | null;
  runs(scheduleId?: string): DesktopScheduleRun[];
  saveRun(run: DesktopScheduleRun): void;
  updateRun(id: string, patch: Partial<DesktopScheduleRun>): DesktopScheduleRun | null;
}

function atomicJson(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

export function createScheduleStore(root: string): ScheduleStore {
  const schedules = path.join(root, 'schedules');
  const runs = path.join(schedules, 'runs');
  mkdirSync(runs, { recursive: true });
  const read = <T>(file: string): T | null => { try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return null; } };
  const scheduleFile = (id: string) => path.join(schedules, `${id}.json`);
  const runFile = (id: string) => path.join(runs, `${id}.json`);
  const list = (): DesktopSchedule[] => {
    let files: string[] = [];
    try { files = readdirSync(schedules); } catch { return []; }
    return files.filter((file) => file.endsWith('.json')).flatMap((file) => { const value = read<DesktopSchedule>(path.join(schedules, file)); return value ? [value] : []; }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  };
  return {
    list,
    save(input) {
      // projectId 可以为空 = 不绑定工作空间（跑在 scratch 里），所以不强制要求 projectRoot。
      if (!input.name.trim() || !input.prompt.trim() || !input.cron.trim()) throw new Error('invalid scheduled task');
      parseCron(input.cron);
      const current = input.id ? read<DesktopSchedule>(scheduleFile(input.id)) : null;
      const record: DesktopSchedule = { ...input, id: input.id ?? `schedule-${randomUUID()}`, createdAt: current?.createdAt ?? new Date().toISOString(), name: input.name.trim(), prompt: input.prompt.trim(), cron: input.cron.trim() };
      atomicJson(scheduleFile(record.id), record); return record;
    },
    remove(id) { try { rmSync(scheduleFile(id)); return true; } catch { return false; } },
    update(id, patch) { const current = read<DesktopSchedule>(scheduleFile(id)); if (!current) return null; const next = { ...current, ...patch }; atomicJson(scheduleFile(id), next); return next; },
    runs(scheduleId) {
      let files: string[] = []; try { files = readdirSync(runs); } catch { return []; }
      return files.filter((file) => file.endsWith('.json')).flatMap((file) => { const value = read<DesktopScheduleRun>(path.join(runs, file)); return value && (!scheduleId || value.scheduleId === scheduleId) ? [value] : []; }).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    },
    saveRun(run) { atomicJson(runFile(run.id), run); },
    updateRun(id, patch) { const current = read<DesktopScheduleRun>(runFile(id)); if (!current) return null; const next = { ...current, ...patch }; atomicJson(runFile(id), next); return next; },
  };
}
