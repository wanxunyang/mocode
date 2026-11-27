import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

export type ScheduleRunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';
export interface DesktopSchedule {
  id: string; name: string; prompt: string; cron: string; enabled: boolean;
  projectId: string; projectRoot: string; notifyEmail: boolean; createdAt: string; lastRunAt?: string;
}
export interface DesktopScheduleRun {
  id: string; scheduleId: string; taskId: string; status: ScheduleRunStatus;
  startedAt: string; finishedAt?: string; summary?: string; error?: string; notification?: 'sent' | 'skipped' | 'failed';
}

export function cronMatches(expression: string, date = new Date()): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('cron must have exactly 5 fields');
  const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]] as const;
  const values = fields.map((field, index) => {
    const set = new Set<number>();
    for (const part of field.split(',')) {
      const [body, stepText] = part.split('/'); const step = stepText ? Number(stepText) : 1;
      const [min, max] = ranges[index]; let lo = body === '*' ? min : Number(body); let hi = body === '*' ? max : lo;
      if (body.includes('-')) [lo, hi] = body.split('-').map(Number) as [number, number];
      if (!Number.isInteger(step) || step < 1 || lo < min || hi > max || lo > hi) throw new Error('invalid cron field');
      for (let value = lo; value <= hi; value += step) set.add(value);
    }
    return set;
  });
  const actual = [date.getMinutes(), date.getHours(), date.getDate(), date.getMonth() + 1, date.getDay()];
  return values.every((set, index) => set.has(actual[index]!));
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
      if (!input.name.trim() || !input.prompt.trim() || !input.cron.trim() || !input.projectId || !input.projectRoot) throw new Error('invalid scheduled task');
      cronMatches(input.cron, new Date(0));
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
