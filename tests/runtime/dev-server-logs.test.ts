/**
 * dev_server logs 的 waitFor:阻塞到日志出现目标输出,替代「sleep 猜时长 + 反复轮询」。
 *
 * 背景:真实会话里模型为等后台构建先后 sleep 60/90/120s,共 270s,占整轮工具时间 72%。
 * 猜短了要再来一次,猜长了纯等待 —— 本文件锁住「一次调用等到匹配」的行为。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDevServer, stopDevServer, waitForDevServerLogs } from '../../src/runtime/dev-server-manager.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';

const root = mkdtempSync(join(tmpdir(), 'mocode-dev-logs-'));
const started: string[] = [];

after(async () => {
  for (const id of started) await stopDevServer(id).catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
});

async function start(command: string): Promise<string> {
  const prev = setSandboxRoot(root);
  try {
    const server = await startDevServer({ command, shell: 'bash' });
    started.push(server.id);
    return server.id;
  } finally {
    setSandboxRoot(prev);
  }
}

async function wait(id: string, pattern: string, timeoutMs: number) {
  const prev = setSandboxRoot(root);
  try {
    return await waitForDevServerLogs(id, { pattern, timeoutMs });
  } finally {
    setSandboxRoot(prev);
  }
}

test('waitFor: 输出出现后立即返回 matched,不必等到超时', async () => {
  const id = await start("printf 'compiling...\\n'; sleep 0.3; printf 'build succeeded\\n'; sleep 30");
  const result = await wait(id, 'build succeeded', 20_000);
  assert.equal(result.matched, true);
  assert.equal(result.timedOut, false);
  assert.match(result.content, /build succeeded/);
  // 必须远早于 20s 超时返回,证明是「等到匹配就返回」而非固定等待。
  assert.ok(result.waitedMs < 15_000, `waitedMs=${result.waitedMs}`);
});

test('waitFor: 超时返回 timedOut 且进程仍在跑,不当成错误', async () => {
  const id = await start('sleep 30');
  const result = await wait(id, 'never-appears-in-this-log', 600);
  assert.equal(result.matched, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.state, 'running');
  assert.ok(result.waitedMs >= 500, `waitedMs=${result.waitedMs}`);
});

test('waitFor: 进程退出后立刻结束等待', async () => {
  const id = await start("printf 'done\\n'");
  const result = await wait(id, 'will-never-match', 20_000);
  assert.equal(result.matched, false);
  assert.equal(result.timedOut, false, '进程已退出不应标记为超时');
  assert.notEqual(result.state, 'running');
});

test('waitFor: 非法正则报参数错误', async () => {
  const id = await start('sleep 30');
  const prev = setSandboxRoot(root);
  try {
    await assert.rejects(() => waitForDevServerLogs(id, { pattern: '(', timeoutMs: 500 }), /Invalid waitFor pattern/);
  } finally {
    setSandboxRoot(prev);
  }
});
