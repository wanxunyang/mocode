/**
 * G8:定时任务的**失败**运行落一条记忆。
 *
 * 钉的是「下次会话不必翻 /jobs 才知道哪个定时任务挂了」。四条边界:
 *  1. 只记 failed / killed —— 成功是常态且产物可查,每天一条会挤占 MAX_ACTIVE;
 *  2. 同一个任务连续失败只刷新**一条**(确定性 name),不是十条;
 *  3. 日志必须截断,但头尾都要留(头部说明失败在哪一步,尾部才是报错行);
 *  4. 受记忆总闸约束,且写失败绝不冒泡——发邮件与状态更新不能因为记忆而中断。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildScheduleFailureMemory,
  clipFailureLog,
  rememberScheduleFailure,
  scheduleFailureMemoryName,
} from '../../src/schedule/memory-handoff.js';
import { finalizeScheduleRun } from '../../src/schedule/result.js';
import { saveScheduleRun, type ScheduleRunRecord } from '../../src/schedule/runs.js';
import { saveJob } from '../../src/jobs/store.js';
import type { ScheduleRecord } from '../../src/schedule/store.js';
import { loadAll, __resetPendingRecallForTests } from '../../src/memory/store.js';
import { setMemoryWritesPaused, __resetMemoryPauseForTests } from '../../src/memory/write-gate.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';

function isolated(fn: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    // home / proj 必须分离:global 记忆落 $HOME/.mocode,project 落 $cwd/.mocode。
    const root = mkdtempSync(join(tmpdir(), 'mocode-schedule-mem-'));
    const homeDir = join(root, 'home');
    const projDir = join(root, 'proj');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    const home = process.env.HOME;
    const up = process.env.USERPROFILE;
    const cwd = process.cwd();
    const memEnv = process.env.MEMORY_ENABLED;
    const prevRoot = setSandboxRoot(projDir);
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.MEMORY_ENABLED = 'true';
    process.chdir(projDir);
    try {
      await fn();
    } finally {
      __resetPendingRecallForTests();
      __resetMemoryPauseForTests();
      setSandboxRoot(prevRoot);
      process.chdir(cwd);
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      if (up === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = up;
      if (memEnv === undefined) delete process.env.MEMORY_ENABLED;
      else process.env.MEMORY_ENABLED = memEnv;
      rmSync(root, { recursive: true, force: true });
    }
  };
}

const memoryFile = (): string => join(process.cwd(), '.mocode', 'memory.jsonl');

function baseSchedule(over: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id: 'sch-test-1',
    name: '每日巡检',
    prompt: '检查项目',
    cron: '0 9 * * *',
    enabled: true,
    createdAt: '2026-11-27T00:00:00.000Z',
    notifyEmail: false,
    ...over,
  };
}

function failureInput(over: Partial<Parameters<typeof rememberScheduleFailure>[0]> = {}) {
  return {
    schedule: baseSchedule(),
    status: 'failed' as const,
    jobId: 'job-abc',
    startedAt: '2026-11-29T09:00:00.000Z',
    finishedAt: '2026-11-29T09:02:00.000Z',
    error: 'exit code 2\nTypeError: cannot read property of undefined',
    ...over,
  };
}

// ── 纯逻辑 ────────────────────────────────────────────────────────────────

test('clipFailureLog: 短文本原样返回,不加任何标记', () => {
  const short = 'exit code 1\nboom';
  assert.equal(clipFailureLog(short), short);
});

test('clipFailureLog: 长文本保留头尾、折叠中间,尾部报错行不会丢', () => {
  const head = 'H'.repeat(600);
  const middle = 'M'.repeat(5000);
  const tail = 'FATAL: module not found';
  const out = clipFailureLog(head + middle + tail);
  assert.ok(out.length < head.length + middle.length + tail.length, '必须真的变短');
  assert.ok(out.includes('…[截断 '), '必须有截断标记');
  assert.ok(out.endsWith(tail), '尾部报错行必须保留');
  assert.ok(out.startsWith('HHHH'), '头部必须保留');
});

test('scheduleFailureMemoryName: 由 schedule.id 派生,稳定且不随 name 变', () => {
  assert.equal(scheduleFailureMemoryName('sch-1'), scheduleFailureMemoryName('sch-1'));
  assert.notEqual(scheduleFailureMemoryName('sch-1'), scheduleFailureMemoryName('sch-2'));
});

test('buildScheduleFailureMemory: trigger 必须带任务名,避免命中所有定时任务', () => {
  const draft = buildScheduleFailureMemory(failureInput());
  assert.match(draft.trigger, /每日巡检/, 'trigger 要含任务名');
  assert.ok(!/^定时任务失败时$/.test(draft.trigger), '不能是泛化措辞');
  assert.match(draft.action, /mocode\/jobs|\.mocode\/jobs/);
});

test('buildScheduleFailureMemory: killed 与 failed 措辞不同', () => {
  const failed = buildScheduleFailureMemory(failureInput({ status: 'failed' }));
  const killed = buildScheduleFailureMemory(failureInput({ status: 'killed' }));
  assert.notEqual(failed.summary, killed.summary);
  assert.match(killed.summary, /终止/);
});

// ── 写入 ──────────────────────────────────────────────────────────────────

test(
  'rememberScheduleFailure(failed): 写入一条 pitfall/project 条目,含 exit code 与截断标记',
  isolated(() => {
    const result = rememberScheduleFailure(failureInput({ error: `exit code 2\n${'X'.repeat(4000)}\nFATAL: boom` }));
    assert.equal(result, 'written');
    const entries = loadAll().filter((e) => e.scope === 'project');
    assert.equal(entries.length, 1, `应只写一条,实际 ${entries.length}`);
    const e = entries[0]!;
    assert.equal(e.type, 'pitfall');
    assert.match(e.body, /exit code 2/);
    assert.match(e.body, /FATAL: boom/);
    assert.ok(!e.body.includes('X'.repeat(4000)), '中间长段必须被折叠');
    assert.ok(e.trigger && e.action, '必须带 trigger 与 action');
  }),
);

test(
  'rememberScheduleFailure(killed): 写入且与 failed 可区分',
  isolated(() => {
    assert.equal(rememberScheduleFailure(failureInput({ status: 'killed', jobId: 'job-k' })), 'written');
    const all = loadAll();
    assert.equal(all.length, 1);
    assert.match(all[0]!.summary, /终止/);
  }),
);

test(
  'rememberScheduleFailure: 连续两次失败只保留一条,内容刷新为最新',
  isolated(() => {
    assert.equal(rememberScheduleFailure(failureInput({ error: 'exit code 1\n第一次失败' })), 'written');
    // 第二次换成不同错误:若走新增会得到 2 条,走刷新则仍是 1 条。
    assert.equal(
      rememberScheduleFailure(failureInput({ error: 'exit code 9\n第二次失败', jobId: 'job-2' })),
      'updated',
    );
    const all = loadAll();
    assert.equal(all.length, 1, `同一任务应只有一条记忆,实际 ${all.length}`);
    assert.match(all[0]!.body, /第二次失败/);
    assert.ok(!all[0]!.body.includes('第一次失败'), 'body 应被最新一次覆盖');
  }),
);

test(
  'rememberScheduleFailure: MEMORY_ENABLED=false 时零写入,且不抛',
  isolated(() => {
    process.env.MEMORY_ENABLED = 'false';
    assert.equal(rememberScheduleFailure(failureInput()), 'skipped');
    assert.ok(!existsSync(memoryFile()), '关闭时连文件都不该建');
  }),
);

test(
  'rememberScheduleFailure: /memory pause 时零写入,且不抛',
  isolated(() => {
    setMemoryWritesPaused(true);
    assert.equal(rememberScheduleFailure(failureInput()), 'skipped');
    assert.ok(!existsSync(memoryFile()));
  }),
);

// ── 与 finalizeScheduleRun 的接线 ───────────────────────────────────────────

function seedJob(jobId: string, status: 'failed' | 'killed' | 'succeeded', log: string, exitCode?: number): void {
  saveJob({
    id: jobId,
    prompt: '检查项目',
    status,
    cwd: process.cwd(),
    logPath: join(process.cwd(), '.mocode', 'jobs', `${jobId}.log`),
    startedAt: '2026-11-29T09:00:00.000Z',
    ...(exitCode === undefined ? {} : { exitCode }),
  });
  mkdirSync(join(process.cwd(), '.mocode', 'jobs'), { recursive: true });
  writeFileSyncSafe(join(process.cwd(), '.mocode', 'jobs', `${jobId}.log`), log);
}

function writeFileSyncSafe(p: string, text: string): void {
  writeFileSync(p, text, 'utf8');
}

function seedRun(jobId: string): ScheduleRunRecord {
  const run: ScheduleRunRecord = {
    id: `run-${jobId}`,
    scheduleId: 'sch-test-1',
    jobId,
    status: 'running',
    startedAt: '2026-11-29T09:00:00.000Z',
  };
  saveScheduleRun(run);
  return run;
}

test(
  'finalizeScheduleRun(failed): 运行时记一条记忆,且返回值仍是更新后的 run',
  isolated(async () => {
    seedJob('job-fail', 'failed', 'FATAL: compile error', 3);
    const run = seedRun('job-fail');
    const updated = await finalizeScheduleRun(baseSchedule(), run);
    assert.equal(updated.status, 'failed');
    assert.equal(updated.notification, 'skipped');
    const all = loadAll();
    assert.equal(all.length, 1, '失败必须留下一条记忆');
    assert.match(all[0]!.body, /FATAL: compile error/);
    assert.match(all[0]!.body, /exit code 3/);
  }),
);

test(
  'finalizeScheduleRun(succeeded): 零写入 —— 成功不占记忆名额',
  isolated(async () => {
    seedJob('job-ok', 'succeeded', 'all good', 0);
    const run = seedRun('job-ok');
    const updated = await finalizeScheduleRun(baseSchedule(), run);
    assert.equal(updated.status, 'succeeded');
    assert.equal(loadAll().length, 0, '成功不该写记忆');
  }),
);

test(
  'finalizeScheduleRun: 记忆写入失败不影响运行记录更新(总闸关闭时仍然收尾)',
  isolated(async () => {
    process.env.MEMORY_ENABLED = 'false';
    seedJob('job-paused', 'failed', 'boom', 1);
    const run = seedRun('job-paused');
    const updated = await finalizeScheduleRun(baseSchedule(), run);
    assert.equal(updated.status, 'failed', '状态更新不受记忆总闸影响');
    assert.ok(updated.finishedAt, '必须写完成时间');
    assert.equal(loadAll().length, 0);
  }),
);

test(
  'finalizeScheduleRun: 超长日志写进记忆时受控,尾部报错仍在',
  isolated(async () => {
    // 超过 readJobLog 的 8000 字节上限,保证走完截断链路。
    seedJob('job-long', 'failed', `head line\n${'Z'.repeat(12000)}\nFINAL: disk full`, 1);
    const run = seedRun('job-long');
    await finalizeScheduleRun(baseSchedule(), run);
    const all = loadAll();
    assert.equal(all.length, 1);
    const body = all[0]!.body;
    assert.ok(body.length < 12000, `body 必须被截断,实际 ${body.length}`);
    assert.match(body, /FINAL: disk full/, '尾部报错行必须保留');
  }),
);

test(
  'finalizeScheduleRun: 记忆库文件内容里不出现 scheduler 的内部字段噪音',
  isolated(async () => {
    seedJob('job-noise', 'failed', 'err', 1);
    await finalizeScheduleRun(baseSchedule(), seedRun('job-noise'));
    const raw = readFileSync(memoryFile(), 'utf8');
    assert.ok(!raw.includes('"notification"'), '不该把 run 记录整条塞进记忆');
  }),
);
