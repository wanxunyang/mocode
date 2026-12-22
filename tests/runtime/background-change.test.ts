import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  onBackgroundChange,
  startDevServer,
  stopDevServer,
  stopAllDevServersSync,
  getDevServerStatus,
} from '../../src/runtime/dev-server-manager.js';
import { withCurrentSessionIdProvider } from '../../src/session/state.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';
import { devServerTool } from '../../src/tools/builtins/dev-server.js';

test('dev_server: 后台任务保活、快速结束与非零退出只验收一次，手动停止及失败不唤醒', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mocode-review-'));
  const prev = setSandboxRoot(dir);
  const counts: number[] = [];
  const reviews: { serverId: string; sessionId: string; prompt: string }[] = [];
  let session = 'original';
  const launch = (command: string, readyPattern?: string) =>
    withCurrentSessionIdProvider(
      () => session,
      () => startDevServer({ command, readyPattern, shell: 'bash', reviewOnExit: 'check output', timeoutMs: 1500 }),
    );
  try {
    await assert.rejects(launch('exit 0'), /desktop session/);
    const off = onBackgroundChange((count, review) => {
      counts.push(count);
      if (review) reviews.push(review);
    });
    try {
      const ongoing = await startDevServer({ command: 'sleep 30', shell: 'bash' });
      const quick = await launch('echo PRIVATE; echo READY', 'READY');
      const failing = await launch('exit 7');
      session = 'other';
      for (let i = 0; reviews.length < 2 && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(reviews.length, 2);
      assert.match(reviews.find((r) => r.serverId === quick.id)!.prompt, /exitCode=0/);
      assert.match(reviews.find((r) => r.serverId === failing.id)!.prompt, /exitCode=7/);
      for (const r of reviews) {
        assert.equal(r.sessionId, 'original');
        assert.ok(r.prompt.includes(r.serverId) && r.prompt.includes('check output'));
        assert.doesNotMatch(r.prompt, /PRIVATE/);
      }
      assert.equal(counts.at(-1), 1);
      await stopDevServer(ongoing.id);
      const stopped = await launch('sleep 30');
      await stopDevServer(stopped.id);
      await assert.rejects(launch('exit 2', 'never'), /before becoming ready/);
      await assert.rejects(launch('sleep 30', 'never'), /did not become ready/);
      await launch('sleep 30');
      stopAllDevServersSync();
      getDevServerStatus();
      assert.equal(counts.at(-1), 0);
      assert.ok(counts.includes(2) && counts.every((n) => n >= 0));
      assert.equal(reviews.length, 2);
      const invalid = await devServerTool.execute({ action: 'status', review_on_exit: 'test' });
      assert.ok(typeof invalid !== 'string' && invalid.code === 'INVALID_ARGUMENTS');
    } finally {
      off();
    }
  } finally {
    stopAllDevServersSync();
    setSandboxRoot(prev);
    rmSync(dir, { recursive: true, force: true });
  }
});
