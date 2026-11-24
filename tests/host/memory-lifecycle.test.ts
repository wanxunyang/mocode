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
  { timeout: 45_000 },
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'mocode-host-memory-'));
    const workspace = path.join(root, 'repo');
    const home = path.join(root, 'home');
    const state = path.join(workspace, '.mocode');
    mkdirSync(state, { recursive: true });
    mkdirSync(home);
    const memoryPath = path.join(state, 'memory.jsonl');
    const ledgerPath = path.join(state, 'memory-adoption.jsonl');
    const graphPath = path.join(state, 'memory-graph.json');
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
    writeFileSync(
      graphPath,
      JSON.stringify({
        entities: ['instructions', 'state'].map((id) => ({
          id,
          name: id,
          aliases: [],
          summary: '',
          createdAt: at,
          updatedAt: at,
          scope: 'project',
        })),
        edges: [
          {
            id: 'orphan-fixture',
            src: 'instructions',
            dst: 'state',
            relation: 'related_to',
            fact: '',
            validAt: at,
            invalidAt: null,
            sourceEntry: null,
            scope: 'project',
          },
        ],
      }),
    );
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
    let toolSent = false;
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const prompt = JSON.stringify(JSON.parse(body).messages);
      prompts.push(prompt);
      const reflection = prompt.includes("mocode's memory reflector");
      const deliveryId = /deliveryId=([^;]+);/.exec(prompt)?.[1];
      if (!reflection && !toolSent) {
        toolSent = true;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const toolCalls = [
          {
            index: 0,
            id: 'fixture-glob',
            type: 'function',
            function: { name: 'glob', arguments: '{"pattern":"*.txt"}' },
          },
        ];
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: toolCalls }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`,
        );
        return;
      }
      const content = reflection
        ? JSON.stringify({
            adoptions: deliveryId ? [{ deliveryId, verdict: 'unclear', reason: 'fixture verdict' }] : [],
            saves: [
              {
                name: 'fixture snapshot convention',
                type: 'fact',
                summary: 'Use a snapshot worker before fixture rotation.',
                supersedes: memoryId,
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
    const diagnostics: string[] = [];
    host.onDiagnostic((message) => {
      diagnostics.push(message);
    });
    secondHost.onDiagnostic((message) => {
      diagnostics.push(message);
    });
    host.onEvent((envelope) => {
      envelopes.push(envelope);
    });
    secondHost.onEvent((envelope) => {
      envelopes.push(envelope);
    });
    const packagedHost = process.env.MOCODE_MEMORY_TEST_HOST;
    const hostPath = path.resolve(packagedHost ?? 'src/host/stdio.ts');
    const start = (client = host) =>
      client.start(
        {
          command: process.execPath,
          hostPath,
          usesElectronNode: false,
          args: packagedHost
            ? [hostPath]
            : ['--import', pathToFileURL(path.resolve('node_modules/tsx/dist/esm/index.mjs')).href, hostPath],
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
            MOCODE_PERMISSION: 'false',
            MOCODE_MCP_ENABLED: 'false',
            MOCODE_AUTO_GC: 'false',
            MEMORY_ENABLED: 'true',
            MOCODE_MEMORY_EPISODIC: 'true',
            MOCODE_MEMORY_TURN_RECALL: 'true',
            AUTO_REFLECT: 'true',
            REFLECT_EVERY_N: '2',
          },
        },
      );
    const waitFor = async <T>(find: () => T | undefined): Promise<T> => {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const result = find();
        if (result !== undefined) return result;
        await sleep(20);
      }
      assert.fail(
        `Host did not produce expected output after ${prompts.length} model requests: ${JSON.stringify(envelopes.slice(-4))}\n${diagnostics.slice(-5).join('\n')}`,
      );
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
      return result.payload?.entry as { anchors: Array<{ status: string; token?: string; movedTo?: string }> };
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
      mkdirSync(path.join(workspace, 'moved'));
      const movedFile = path.join(workspace, 'moved', 'removed.txt');
      writeFileSync(movedFile, 'original second anchor');
      const move = (await detail('detail-move')).anchors[1];
      assert.equal(move.movedTo, 'moved/removed.txt');
      assert.ok(move.token);
      writeFileSync(missingFile, 'the original path was restored');
      assert.equal((await refresh('stale-move', move.token, true)).type, 'error');
      rmSync(missingFile);
      const newMove = (await detail('detail-fresh-move')).anchors[1];
      assert.ok(newMove.token);
      const keptAnchor = entries()[0].anchors?.[0];
      assert.equal((await refresh('confirmed-move', newMove.token, true)).type, 'event');
      assert.deepEqual(entries()[0].anchors?.[0], keptAnchor);
      assert.equal(entries()[0].anchors?.[1].path, 'moved/removed.txt');

      const graph = await send({ id: 'orphan-report', type: 'memory', action: 'graph_orphans' }, 'memory_report');
      const [orphan] = graph.payload?.edges as Array<{ edgeId: string; token?: string }>;
      assert.equal(orphan.edgeId, 'orphan-fixture');
      assert.ok(orphan.token);
      const resolve = (id: string, confirm: boolean) =>
        send(
          {
            id,
            type: 'memory',
            action: 'resolve_graph_orphan',
            entryId: orphan.edgeId,
            reviewToken: orphan.token,
            confirm,
          },
          'memory_report',
        );
      assert.equal((await resolve('orphan-unconfirmed', false)).type, 'error');
      assert.equal(JSON.parse(readFileSync(graphPath, 'utf8')).edges[0].invalidAt, null);
      assert.equal((await resolve('orphan-confirmed', true)).type, 'event');
      assert.ok(JSON.parse(readFileSync(graphPath, 'utf8')).edges[0].invalidAt);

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
      await waitFor(() =>
        entries().some((entry) => entry.id === memoryId && entry.supersededBy === reflected.id) ? true : undefined,
      );
      assert.equal(entries().find((entry) => entry.id === memoryId)?.status, 'superseded');
      const evaluated = readFileSync(ledgerPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.ok(evaluated.some((row) => row.kind === 'evaluated' && row.sessionId === session1));
      const trace = readFileSync(path.join(state, 'sessions', session1, 'trace.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.ok(trace.some((event) => event.type === 'tool_call_start' && event.sessionId === session1));
      assert.ok(trace.some((event) => event.type === 'tool_call_end' && event.sessionId === session1));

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
