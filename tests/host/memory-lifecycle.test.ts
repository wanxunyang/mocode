import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { AgentHostClient, type HostCommand, type HostEnvelope } from '../../packages/runtime/src/host-client.js';
import { buildAnchor } from '../../src/memory/anchor.js';
import type { MemoryEntry } from '../../src/memory/store.js';

test(
  'Work App host persists delivery, reflects, closes sessions and confirms a single reviewed anchor',
  { timeout: 30_000 },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'mocode-host-memory-'));
    const workspace = path.join(root, 'repo');
    const home = path.join(root, 'home');
    const state = path.join(workspace, '.mocode');
    mkdirSync(state, { recursive: true });
    mkdirSync(home);
    const memoryPath = path.join(state, 'memory.jsonl');
    const ledgerPath = path.join(state, 'memory-adoption.jsonl');
    const entries = (): MemoryEntry[] =>
      readFileSync(memoryPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    const changedFile = path.join(workspace, 'protocol.txt');
    const missingFile = path.join(workspace, 'removed.txt');
    writeFileSync(changedFile, 'original database protocol');
    writeFileSync(missingFile, 'original second anchor');
    const changed = buildAnchor({ path: 'protocol.txt' }, workspace);
    const missing = buildAnchor({ path: 'removed.txt' }, workspace);
    assert.ok(changed.ok && missing.ok);
    writeFileSync(changedFile, 'revised database protocol');
    rmSync(missingFile);
    const at = new Date().toISOString();
    const memoryId = 'database-rollback-protocol';
    writeFileSync(
      memoryPath,
      `${JSON.stringify({
        id: memoryId,
        name: 'database rollback protocol',
        summary: 'Database rollback protocol for migration testing',
        body: 'Run one reversible database migration before rotating fixtures.',
        scope: 'project',
        type: 'fact',
        status: 'active',
        createdAt: at,
        updatedAt: at,
        recallCount: 0,
        anchors: [changed.anchor, missing.anchor],
      })}\n`,
    );
    const suppression =
      JSON.stringify({
        id: 'old-event',
        at,
        memoryId,
        channel: 'proactive_trigger',
        kind: 'suppressed',
        reason: 'already_fired',
      }) + '\n';
    writeFileSync(ledgerPath, suppression.repeat(16_000));
    assert.ok(statSync(ledgerPath).size > 2 * 1024 * 1024);

    const prompts: string[] = [];
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const prompt = JSON.stringify(JSON.parse(body).messages);
      prompts.push(prompt);
      const content = prompt.includes("mocode's memory reflector")
        ? JSON.stringify({
            saves: [
              {
                name: 'fixture snapshot convention',
                type: 'fact',
                summary: 'Use a snapshot worker before fixture rotation.',
              },
            ],
          })
        : 'done';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const host = new AgentHostClient();
    const secondHost = new AgentHostClient();
    const envelopes: HostEnvelope[] = [];
    host.onEvent((envelope) => {
      envelopes.push(envelope);
    });
    secondHost.onEvent((envelope) => {
      envelopes.push(envelope);
    });
    const start = (client = host) =>
      client.start(
        {
          command: process.execPath,
          hostPath: path.resolve('src/host/stdio.ts'),
          usesElectronNode: false,
          args: [
            '--import',
            pathToFileURL(path.resolve('node_modules/tsx/dist/esm/index.mjs')).href,
            path.resolve('src/host/stdio.ts'),
          ],
        },
        {
          cwd: workspace,
          env: {
            HOME: home,
            USERPROFILE: home,
            LLM_PROVIDER: 'openai',
            LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
            LLM_API_KEY: 'fixture',
            LLM_MODEL: 'fixture',
            LLM_STREAM_USAGE: 'false',
            MOCODE_ROUTER_ENABLED: 'false',
            MOCODE_MCP_ENABLED: 'false',
            MOCODE_AUTO_GC: 'false',
            MEMORY_ENABLED: 'true',
            MOCODE_MEMORY_EPISODIC: 'true',
            MOCODE_MEMORY_TURN_RECALL: 'true',
            AUTO_REFLECT: 'true',
            REFLECT_EVERY_N: '1',
          },
        },
      );
    const waitFor = async <T>(find: () => T | undefined): Promise<T> => {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        const result = find();
        if (result !== undefined) return result;
        await sleep(20);
      }
      assert.fail(`Host did not produce expected output: ${JSON.stringify(envelopes.slice(-4))}`);
    };
    const send = async (command: HostCommand, event: string, client = host) => {
      await client.send(command);
      return waitFor(() =>
        envelopes.find(
          (item) =>
            item.requestId === command.id &&
            (item.type === 'error' || item.event === event || item.event === 'run_failed'),
        ),
      );
    };
    const detail = async (id: string) => {
      const result = await send(
        { id, type: 'memory', action: 'anchor_detail', entryId: memoryId, entryScope: 'project' },
        'memory_report',
      );
      assert.equal(result.type, 'event');
      return result.payload?.entry as { anchors: Array<{ status: string; token?: string }> };
    };
    const refresh = (id: string, anchorToken: string, confirm: boolean) =>
      send(
        {
          id,
          type: 'memory',
          action: 'refresh_anchor',
          entryId: memoryId,
          entryScope: 'project',
          anchorToken,
          confirm,
        },
        'memory_report',
      );
    const prompt = 'Tell me about the database rollback protocol for migration testing in this repository.';
    try {
      await start();
      const health = await send({ id: 'health', type: 'memory', action: 'health' }, 'memory_report');
      assert.equal(health.type, 'event');
      assert.deepEqual(health.payload?.anchorIssues, [
        { id: memoryId, scope: 'project', name: 'database rollback protocol', changed: 1, missing: 1 },
      ]);
      const first = await detail('detail-1');
      assert.deepEqual(
        first.anchors.map((anchor) => anchor.status),
        ['stale', 'missing'],
      );
      const oldToken = first.anchors[0].token;
      assert.ok(oldToken);
      assert.equal((await refresh('unconfirmed', oldToken, false)).type, 'error');
      writeFileSync(changedFile, 'content changed while reviewing it');
      assert.equal((await refresh('outdated', oldToken, true)).type, 'error');
      const currentToken = (await detail('detail-2')).anchors[0].token;
      assert.ok(currentToken);
      assert.equal((await refresh('confirmed', currentToken, true)).type, 'event');
      assert.deepEqual(entries()[0].anchors?.[1], missing.anchor);
      assert.deepEqual(
        (await detail('detail-3')).anchors.map((anchor) => anchor.status),
        ['fresh', 'missing'],
      );

      const run1 = await send({ type: 'run', id: 'turn-1', prompt }, 'run_completed');
      assert.equal(run1.event, 'run_completed');
      const session1 = String(run1.payload?.sessionId);
      assert.ok(entries().find((entry) => entry.id === memoryId)?.lastDeliveredAt);
      assert.ok(existsSync(path.join(state, 'memory-turn-recall-stats.json')));
      assert.ok(statSync(ledgerPath).size < 10_000);
      const ledger = readFileSync(ledgerPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.ok(ledger.some((row) => row.kind === 'suppressed' && row.count === 16_000));
      assert.ok(ledger.some((row) => row.kind === 'delivered' && row.sessionId === session1));
      const reflected = await waitFor(() => entries().find((entry) => entry.id === 'fixture-snapshot-convention'));
      assert.equal(reflected.source?.session, session1);

      assert.ok(entries().some((entry) => entry.type === 'episode' && entry.source?.session === session1));
      await start(secondHost);
      assert.equal(host.isRunning, true);
      const run2 = await send({ type: 'run', id: 'turn-2', prompt }, 'run_completed', secondHost);
      assert.equal(run2.event, 'run_completed');
      const session2 = String(run2.payload?.sessionId);
      assert.notEqual(session1, session2);
      assert.ok(prompts.some((value) => value.includes('## Recent sessions') && value.includes(`session-${session1}`)));
      await host.stop();
      const resume = await send(
        { type: 'sessions', action: 'resume', id: 'resume', sessionId: session1 },
        'session_resumed',
        secondHost,
      );
      assert.equal(resume.event, 'session_resumed');
      await secondHost.stop();
      assert.deepEqual(
        entries()
          .filter((entry) => entry.type === 'episode')
          .map((entry) => entry.source?.session)
          .sort(),
        [session1, session2].sort(),
      );
    } finally {
      await Promise.all([host.stop(), secondHost.stop()]);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  },
);
