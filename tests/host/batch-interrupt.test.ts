import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';

interface SeenEnvelope {
  type?: string;
  event?: string;
  requestId?: string;
  payload?: Record<string, unknown>;
}

/**
 * Work App sends a second `run` with the same request id and delivery=steer. This host-level
 * regression covers the race that the core-only test cannot: the update arrives while the model
 * stream is still open, before a tool batch exists for interruptActiveBatches() to find.
 */
test(
  'public host interrupts both pre-batch and running tools without cancelling the run',
  { timeout: 40000 },
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'mocode-host-batch-interrupt-'));
    const workspace = path.join(root, 'workspace');
    const userDir = path.join(root, 'user');
    mkdirSync(workspace);
    mkdirSync(userDir);

    const events: SeenEnvelope[] = [];
    const requests: Array<Array<{ role: string; content?: unknown; tool_calls?: unknown }>> = [];
    let firstResponse: http.ServerResponse | undefined;
    let steeredAt = 0;
    let openingAt = 0;
    let activeSteeredAt = 0;
    let activeOpeningAt = 0;
    let steeringSent = false;
    let activeSteeringSent = false;
    let spawnedPid = 0;
    const opening = '收到，我会跳过旧的等待命令并按新要求继续。';
    const activeOpening = '收到，我会立即停掉正在运行的命令并继续。';
    const obsoleteArgs = {
      command: process.platform === 'win32' ? 'Start-Sleep -Seconds 5' : 'sleep 5',
      shell: process.platform === 'win32' ? 'powershell' : 'bash',
      timeout: 10_000,
    };
    const activeArgs = {
      command:
        `node -e "const fs=require('fs');fs.writeFileSync('steering-child.pid',String(process.pid));` +
        `console.log('STEERING_READY');setTimeout(()=>{},30000)"`,
      shell: process.platform === 'win32' ? 'powershell' : 'bash',
      timeout: 60_000,
    };
    const frame = (delta: Record<string, unknown>) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;

    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (data) => {
        body += data;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as {
          messages: Array<{ role: string; content?: unknown; tool_calls?: unknown }>;
        };
        requests.push(parsed.messages);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        if (requests.length === 1) {
          // Keep the model stream open. The client sends steer after seeing this text; only after the
          // host acknowledges it do we finish the *old* response with a tool call.
          firstResponse = res;
          res.write(frame({ content: '我准备执行旧方向的等待命令。' }));
          return;
        }
        if (requests.length === 2) {
          // The first steering opening must be visible before any new tool. Then start a real child
          // process so a second update can verify the active-batch signal and process-tree kill path.
          res.write(frame({ content: opening }));
          res.write(
            frame({
              tool_calls: [
                {
                  index: 0,
                  id: 'active-command',
                  function: { name: 'run_command', arguments: JSON.stringify(activeArgs) },
                },
              ],
            }),
          );
          res.end('data: [DONE]\n\n');
          return;
        }
        res.write(frame({ content: activeOpening }));
        res.end('data: [DONE]\n\n');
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
    const send = (prompt: string) =>
      child.stdin.write(JSON.stringify({ type: 'run', id: 'steering-race', prompt, delivery: 'steer' }) + '\n');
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
          const envelope = JSON.parse(line) as SeenEnvelope;
          events.push(envelope);
          if (envelope.event === 'text_delta' && envelope.payload?.text === opening) openingAt ||= Date.now();
          if (envelope.event === 'text_delta' && envelope.payload?.text === activeOpening)
            activeOpeningAt ||= Date.now();
          if (envelope.event === 'runtime_ready') send('执行原始任务');
          if (
            envelope.event === 'text_delta' &&
            envelope.payload?.text === '我准备执行旧方向的等待命令。' &&
            !steeringSent
          ) {
            steeringSent = true;
            steeredAt = Date.now();
            send('不要再执行等待命令，直接继续');
          }
          if (envelope.event === 'message_received' && firstResponse) {
            firstResponse.write(
              frame({
                tool_calls: [
                  {
                    index: 0,
                    id: 'obsolete-sleep',
                    function: { name: 'run_command', arguments: JSON.stringify(obsoleteArgs) },
                  },
                ],
              }),
            );
            firstResponse.end('data: [DONE]\n\n');
            firstResponse = undefined;
          }
          if (
            envelope.event === 'tool_output' &&
            envelope.payload?.id === 'active-command' &&
            String(envelope.payload?.chunk ?? '').includes('STEERING_READY') &&
            !activeSteeringSent
          ) {
            activeSteeringSent = true;
            activeSteeredAt = Date.now();
            send('现在立刻停止正在运行的命令');
          }
        } catch {
          /* Ignore non-protocol diagnostics. */
        }
      }
    });

    try {
      const deadline = Date.now() + 25_000;
      while (!events.some((event) => event.event === 'run_completed')) {
        assert.ok(Date.now() < deadline, JSON.stringify(events) + diagnostics);
        assert.equal(
          events.some(
            (event) => event.type === 'error' || event.event === 'run_failed' || event.event === 'run_aborted',
          ),
          false,
          JSON.stringify(events) + diagnostics,
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      const receiptIndexes = events.flatMap((event, index) => (event.event === 'message_received' ? [index] : []));
      const receiptIndex = receiptIndexes[0] ?? -1;
      const activeReceiptIndex = receiptIndexes[1] ?? -1;
      const toolStartIndex = events.findIndex(
        (event) => event.event === 'tool_started' && event.payload?.id === 'obsolete-sleep',
      );
      const toolEndIndex = events.findIndex(
        (event) => event.event === 'tool_completed' && event.payload?.id === 'obsolete-sleep',
      );
      const openingIndex = events.findIndex((event) => event.event === 'text_delta' && event.payload?.text === opening);
      const activeStartIndex = events.findIndex(
        (event) => event.event === 'tool_started' && event.payload?.id === 'active-command',
      );
      const activeOutputIndex = events.findIndex(
        (event) =>
          event.event === 'tool_output' &&
          event.payload?.id === 'active-command' &&
          String(event.payload?.chunk ?? '').includes('STEERING_READY'),
      );
      const activeEndIndex = events.findIndex(
        (event) => event.event === 'tool_completed' && event.payload?.id === 'active-command',
      );
      const activeOpeningIndex = events.findIndex(
        (event) => event.event === 'text_delta' && event.payload?.text === activeOpening,
      );

      assert.ok(receiptIndex >= 0 && receiptIndex < toolStartIndex, JSON.stringify(events));
      assert.ok(toolStartIndex < toolEndIndex && toolEndIndex < openingIndex, JSON.stringify(events));
      assert.ok(
        openingIndex < activeStartIndex &&
          activeStartIndex < activeOutputIndex &&
          activeOutputIndex < activeReceiptIndex &&
          activeReceiptIndex < activeEndIndex &&
          activeEndIndex < activeOpeningIndex,
        JSON.stringify(events),
      );
      assert.equal(events[toolEndIndex]?.payload?.status, 'aborted');
      assert.equal(events[toolEndIndex]?.payload?.code, 'ABORTED');
      assert.equal(events[activeEndIndex]?.payload?.status, 'aborted');
      assert.equal(events[activeEndIndex]?.payload?.code, 'ABORTED');
      assert.ok(openingAt - steeredAt < 3_000, 'steering response must not wait for the obsolete 5s command');
      assert.ok(activeOpeningAt - activeSteeredAt < 3_000, 'active 30s command must be interrupted immediately');
      assert.equal(events.filter((event) => event.event === 'run_started').length, 1);
      assert.equal(requests.length, 3);

      const secondRoles = requests[1]!.map((message) => message.role);
      const firstAssistantIndex = secondRoles.lastIndexOf('assistant');
      const firstToolIndex = secondRoles.lastIndexOf('tool');
      const firstUserIndex = secondRoles.lastIndexOf('user');
      assert.ok(
        firstAssistantIndex >= 0 && firstAssistantIndex < firstToolIndex && firstToolIndex < firstUserIndex,
        secondRoles.join(','),
      );
      assert.match(JSON.stringify(requests[1]![firstToolIndex]), /ABORTED|中断|interrupt/i);
      assert.match(JSON.stringify(requests[1]![firstUserIndex]), /不要再执行等待命令/);

      const thirdRoles = requests[2]!.map((message) => message.role);
      const secondAssistantIndex = thirdRoles.lastIndexOf('assistant');
      const secondToolIndex = thirdRoles.lastIndexOf('tool');
      const secondUserIndex = thirdRoles.lastIndexOf('user');
      assert.ok(
        secondAssistantIndex >= 0 && secondAssistantIndex < secondToolIndex && secondToolIndex < secondUserIndex,
        thirdRoles.join(','),
      );
      assert.match(JSON.stringify(requests[2]![secondToolIndex]), /ABORTED|中断|interrupt/i);
      assert.match(JSON.stringify(requests[2]![secondUserIndex]), /现在立刻停止正在运行的命令/);

      for (const request of [requests[1]!, requests[2]!]) {
        const ephemeral = request
          .filter((message) => message.role === 'system')
          .map((message) => String(message.content ?? ''))
          .join('\n');
        assert.match(ephemeral, /## Steering opening/);
        assert.match(ephemeral, /## Current task contract/);
      }

      const pidPath = path.join(workspace, 'steering-child.pid');
      assert.equal(existsSync(pidPath), true, 'the active command must start before the second steer');
      spawnedPid = Number(readFileSync(pidPath, 'utf8').trim());
      assert.ok(Number.isInteger(spawnedPid) && spawnedPid > 0 && spawnedPid !== process.pid);
      const processAlive = (): boolean => {
        try {
          process.kill(spawnedPid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const killDeadline = Date.now() + 2_000;
      while (processAlive() && Date.now() < killDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(processAlive(), false, `run_command child ${spawnedPid} survived the steering interrupt`);
      t.diagnostic(
        `pre-batch steer→opening ${openingAt - steeredAt}ms; active steer→opening ${activeOpeningAt - activeSteeredAt}ms; child ${spawnedPid} terminated`,
      );
    } finally {
      if (spawnedPid > 0) {
        try {
          process.kill(spawnedPid, 'SIGKILL');
        } catch {
          /* Expected when run_command already killed the process tree. */
        }
      }
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill();
        await exited;
      }
      firstResponse?.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        /* Windows can briefly retain child-process handles; cleanup must not hide the assertion. */
      }
    }
  },
);
