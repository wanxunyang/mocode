import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';

/**
 * 「agent 运行中分叉会话」的行为边界：
 *   - sessions/fork 在 activeRun 期间必须被受理（不再回「有正在运行的任务」）；
 *   - 分叉只复制磁盘检查点，不能把轮次中途的半个回答写进会话；
 *   - 原任务的那一轮照常跑完，不被 fork 打断。
 */
test('sessions fork 在 agent 运行中可用且不打断当前轮', { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mocode-fork-running-'));
  const workspace = path.join(root, 'workspace');
  const userDir = path.join(root, 'user');
  mkdirSync(workspace);
  mkdirSync(userDir);
  const events: Array<{
    event?: string;
    type?: string;
    requestId?: string;
    error?: string;
    payload?: Record<string, unknown>;
  }> = [];
  let held: http.ServerResponse | undefined;
  const frame = (text: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (data) => {
      body += data;
    });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (!held) {
        held = res;
        res.write(frame('working'));
      } else {
        res.write(frame('done'));
        res.end('data: [DONE]\n\n');
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const repo = process.cwd();
  const args = [
    '--import',
    pathToFileURL(path.join(repo, 'node_modules/tsx/dist/esm/index.mjs')).href,
    path.join(repo, 'src/host/stdio.ts'),
  ];
  const child = spawn(process.execPath, args, {
    cwd: workspace,
    windowsHide: true,
    env: {
      ...process.env,
      HOME: userDir,
      USERPROFILE: userDir,
      LLM_PROVIDER: 'openai',
      LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
      LLM_API_KEY: 'fixture',
      LLM_MODEL: 'fixture',
      LLM_STREAM_USAGE: 'false',
      MOCODE_PERMISSION: 'false',
      MOCODE_MCP_ENABLED: 'false',
      MOCODE_AUTO_GC: 'false',
      MEMORY_ENABLED: 'false',
      AUTO_REFLECT: 'false',
      NODE_NO_WARNINGS: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  let diagnostics = '';
  let forkedSessionId: string | undefined;
  const send = (command: Record<string, unknown>) => child.stdin.write(JSON.stringify(command) + '\n');
  child.stderr.on('data', (data) => {
    diagnostics += data;
  });
  child.stdout.on('data', (data) => {
    buffer += data;
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        const event = JSON.parse(line);
        events.push(event);
        // host 起来先发一条真实请求，让 activeRun 真的存在。
        if (event.event === 'runtime_ready') {
          send({ type: 'run', id: 'running-task', prompt: 'first task' });
        }
        // 本轮已经开着（run_started 之后 session.json 已落盘），此刻请求分叉。
        if (event.event === 'run_started' && !forkedSessionId) {
          send({ type: 'sessions', id: 'fork-while-running', action: 'fork', sessionId: event.payload.sessionId });
        }
        if (event.event === 'session_forked') {
          forkedSessionId = String(event.payload.sessionId ?? '');
          held?.end('data: [DONE]\n\n');
        }
      } catch {
        /* 忽略非协议诊断输出 */
      }
    }
  });

  try {
    const deadline = Date.now() + 25000;
    while (!events.some((event) => event.event === 'run_completed' || event.event === 'run_failed')) {
      assert.ok(Date.now() < deadline, JSON.stringify(events) + diagnostics);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const source = events.find((event) => event.event === 'run_started')?.payload?.sessionId;
    assert.ok(source, 'run_started 必须带回会话 id：' + JSON.stringify(events));
    // 关键断言：运行中的 fork 没有被拒绝。
    assert.deepEqual(
      events.filter((event) => event.type === 'error').map((event) => event.error ?? event),
      [],
      JSON.stringify(events) + diagnostics,
    );
    const forked = events.find((event) => event.event === 'session_forked');
    assert.ok(forked, '运行中必须能分叉：' + JSON.stringify(events));
    assert.equal(forked?.payload?.sourceId, source);
    assert.notEqual(forked?.payload?.sessionId, source);
    assert.equal(forked?.requestId, 'fork-while-running');
    // 分叉落到磁盘上，是个可续聊的独立会话。
    assert.ok(existsSync(path.join(workspace, '.mocode', 'sessions', forkedSessionId!, 'session.json')));
    // 原任务那一轮照常收尾。
    assert.equal(
      events.some((event) => event.event === 'run_completed'),
      true,
      JSON.stringify(events) + diagnostics,
    );
    assert.equal(
      events.some((event) => event.event === 'run_failed'),
      false,
      JSON.stringify(events) + diagnostics,
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    held?.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    // Windows 上刚退出的子进程可能还短暂持有目录句柄：清理失败不该盖掉真正的断言错误。
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* 临时目录残留不影响结论 */
    }
  }
});
