import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';

/**
 * delivery: 'next-turn' 的行为边界（与 steer 分开的那一档）：
 *   - 不打断当前轮：排队期间只允许有 1 个 run_started；
 *   - 本轮正常收尾后自动开下一轮（用户不敲第二遍）；
 *   - 排队的那条以真实 user 轮进入第二次请求。
 */
test('delivery: next-turn queues behind the current run instead of interrupting it', { timeout: 30000 }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'mocode-next-turn-'));
  const workspace = path.join(root, 'workspace');
  const userDir = path.join(root, 'user');
  mkdirSync(workspace);
  mkdirSync(userDir);
  const events: Array<{ event?: string; type?: string; payload?: Record<string, unknown> }> = [];
  const requests: Array<Array<{ role: string; content: unknown }>> = [];
  let held: http.ServerResponse | undefined;
  // 收到排队回执的那一瞬「已有几个 run_started」。断言不能写在 data 事件回调里：
  // 那里抛出的异常会被算成未捕获错误而不是测试失败，定位也随之丢失。
  let startedAtReceipt: number | null = null;
  const frame = (text: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (data) => {
      body += data;
    });
    req.on('end', () => {
      requests.push(JSON.parse(body).messages);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (requests.length === 1) {
        held = res;
        res.write(frame('working'));
      } else {
        res.write(frame('second'));
        res.end('data: [DONE]\n\n');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const repo = process.cwd();
  const entry = process.env.MOCODE_STEERING_TEST_HOST;
  const args = entry
    ? [path.resolve(entry)]
    : [
        '--import',
        pathToFileURL(path.join(repo, 'node_modules/tsx/dist/esm/index.mjs')).href,
        path.join(repo, 'src/host/stdio.ts'),
      ];
  if (entry) assert.ok(existsSync(entry));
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
      MOCODE_ROUTER_ENABLED: 'false',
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
  const send = (prompt: string, extra: Record<string, unknown> = {}) =>
    child.stdin.write(JSON.stringify({ type: 'run', id: 'queue', prompt, ...extra }) + '\n');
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
        if (event.event === 'runtime_ready') send('first task');
        // 第三轮：本轮在流式输出时再追加一条，但要求排到下一轮。
        if (event.event === 'text_delta' && event.payload.text === 'working')
          send('second task', { delivery: 'next-turn' });
        if (event.event === 'message_received' && event.payload?.delivery === 'next-turn') {
          startedAtReceipt = events.filter((item) => item.event === 'run_started').length;
          held?.end('data: [DONE]\n\n');
        }
      } catch {
        /* 忽略非协议诊断输出 */
      }
    }
  });
  try {
    const deadline = Date.now() + 25000;
    while (events.filter((event) => event.event === 'run_completed').length < 2) {
      assert.ok(Date.now() < deadline, JSON.stringify(events) + diagnostics);
      assert.equal(
        events.some((event) => event.type === 'error' || event.event === 'run_failed' || event.event === 'run_aborted'),
        false,
        JSON.stringify(events),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(startedAtReceipt, 1, '收到排队回执时本轮仍在跑，next-turn 不得打断它');
    assert.equal(events.filter((event) => event.event === 'run_started').length, 2);
    const receipt = events.find((event) => event.event === 'message_received');
    assert.equal(receipt?.payload?.queued, 1);
    assert.equal(receipt?.payload?.pending, 0);
    assert.equal(requests.length, 2);
    // 排队的指令在下一轮里是一条真实用户轮，而不是塞进上一轮上下文。
    const queuedUsers = requests[1]!.filter((message) => message.role === 'user');
    assert.match(JSON.stringify(queuedUsers.at(-1)!.content), /second task/);
    assert.equal(
      requests[0]!.some((message) => JSON.stringify(message.content).includes('second task')),
      false,
      '排队的那条不能提前进入本轮的请求体',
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
