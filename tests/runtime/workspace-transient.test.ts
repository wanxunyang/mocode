/**
 * 中间产物治理(src/runtime/workspace-transient.js)测试。
 *
 * 覆盖:
 *  - planTransientGc:超龄条目入计划、新鲜条目不动、scratch 下当前会话豁免、只扫 mocode 自己目录
 *  - runTransientGc:删条目并回报字节数
 *  - clearSessionScratch:删本会话 scratch、MOCODE_SCRATCH_KEEP=true 保留
 *  - 限频闸门读写 + MOCODE_AUTO_GC=false 关闭
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearSessionScratch,
  mocodeStateDir,
  planTransientGc,
  readLastAutoTransientGc,
  runTransientGc,
  sessionScratchDir,
  shouldAutoTransientGc,
  writeLastAutoTransientGc,
} from '../../src/runtime/workspace-transient.js';

const DAY_MS = 86_400_000;
// 用真实当前时间作基准:新鲜文件的 mtime 就是此刻,age≈0;aging 把文件 mtime 拨回 N 天前。
const NOW = Date.now();

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'mocode-transient-'));
}

function age(target: string, ageDays: number): void {
  const t = new Date(NOW - ageDays * DAY_MS);
  utimesSync(target, t, t);
}

test('planTransientGc:超龄的 screenshots/previews 入计划,新鲜的不动', () => {
  const root = tempRoot();
  try {
    const state = mocodeStateDir(root);
    mkdirSync(join(state, 'screenshots'), { recursive: true });
    mkdirSync(join(state, 'previews'), { recursive: true });
    const oldShot = join(state, 'screenshots', 'old.png');
    const freshShot = join(state, 'screenshots', 'fresh.png');
    const oldPreview = join(state, 'previews', 'ui-old.html');
    writeFileSync(oldShot, 'x'.repeat(100));
    writeFileSync(freshShot, 'y');
    writeFileSync(oldPreview, '<html>');
    age(oldShot, 10);
    age(oldPreview, 30);

    const plan = planTransientGc(root, { ttlDays: 7, now: NOW });
    const rels = plan.items.map((i) => i.rel).sort();
    assert.deepEqual(rels, ['.mocode/previews/ui-old.html', '.mocode/screenshots/old.png']);
    assert.equal(plan.bytesReclaimable, 106);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('planTransientGc:scratch 下当前会话豁免、其它会话超龄即入计划', () => {
  const root = tempRoot();
  try {
    const current = sessionScratchDir(root, 'cur');
    const old = sessionScratchDir(root, 'old');
    mkdirSync(current, { recursive: true });
    mkdirSync(old, { recursive: true });
    writeFileSync(join(current, 'probe.mjs'), '');
    writeFileSync(join(old, 'dump.zip'), 'zz');
    age(join(current, 'probe.mjs'), 100);
    age(join(old, 'dump.zip'), 15);
    // 目录自身 mtime 记的是创建/增删时刻,aging 文件后也要把目录拨老,才等于"整个目录久未活动"。
    age(current, 100);
    age(old, 15);

    const plan = planTransientGc(root, { ttlDays: 7, now: NOW, excludeSessionId: 'cur' });
    assert.deepEqual(
      plan.items.map((i) => i.rel),
      ['.mocode/scratch/old'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('planTransientGc:不碰其它 agent 的目录与会话状态', () => {
  const root = tempRoot();
  try {
    mkdirSync(join(root, '.claude'), { recursive: true });
    mkdirSync(join(root, '.mocode', 'sessions', '20260101-000000-x'), { recursive: true });
    const claudeFile = join(root, '.claude', 'settings.json');
    const sessionFile = join(root, '.mocode', 'sessions', '20260101-000000-x', 'session.json');
    writeFileSync(claudeFile, '{}');
    writeFileSync(sessionFile, '{}');
    age(claudeFile, 100);
    age(sessionFile, 100);

    const plan = planTransientGc(root, { ttlDays: 1, now: NOW });
    assert.equal(plan.items.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runTransientGc:按计划删除并回报回收量', () => {
  const root = tempRoot();
  try {
    const dir = join(mocodeStateDir(root), 'dev-servers');
    mkdirSync(dir, { recursive: true });
    const log = join(dir, 'srv-1.log');
    writeFileSync(log, 'hello');
    age(log, 20);

    const plan = planTransientGc(root, { ttlDays: 7, now: NOW });
    const result = runTransientGc(plan);
    assert.equal(result.removed, 1);
    assert.equal(result.bytesReclaimed, 5);
    assert.equal(existsSync(log), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('clearSessionScratch:删本会话目录;MOCODE_SCRATCH_KEEP=true 保留', () => {
  const root = tempRoot();
  const dir = sessionScratchDir(root, 's1');
  const prev = process.env.MOCODE_SCRATCH_KEEP;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.txt'), 'a');

    process.env.MOCODE_SCRATCH_KEEP = 'true';
    assert.equal(clearSessionScratch(root, 's1'), false);
    assert.equal(existsSync(dir), true);

    delete process.env.MOCODE_SCRATCH_KEEP;
    assert.equal(clearSessionScratch(root, 's1'), true);
    assert.equal(existsSync(dir), false);
    assert.equal(clearSessionScratch(root, undefined), false);
  } finally {
    if (prev === undefined) delete process.env.MOCODE_SCRATCH_KEEP;
    else process.env.MOCODE_SCRATCH_KEEP = prev;
    rmSync(root, { recursive: true, force: true });
  }
});

test('自动清理闸门:24h 限频 + MOCODE_AUTO_GC=false 关闭', () => {
  const root = tempRoot();
  const prevAuto = process.env.MOCODE_AUTO_GC;
  try {
    delete process.env.MOCODE_AUTO_GC;
    assert.equal(shouldAutoTransientGc(root, NOW), true, '从未跑过应允许');
    writeLastAutoTransientGc(root, NOW);
    assert.equal(readLastAutoTransientGc(root), NOW);
    assert.equal(shouldAutoTransientGc(root, NOW + DAY_MS - 1), false);
    assert.equal(shouldAutoTransientGc(root, NOW + DAY_MS), true);

    process.env.MOCODE_AUTO_GC = 'false';
    assert.equal(shouldAutoTransientGc(root, NOW + 10 * DAY_MS), false);
  } finally {
    if (prevAuto === undefined) delete process.env.MOCODE_AUTO_GC;
    else process.env.MOCODE_AUTO_GC = prevAuto;
    rmSync(root, { recursive: true, force: true });
  }
});
