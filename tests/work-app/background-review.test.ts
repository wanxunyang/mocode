import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// 仅执行真实回收与接收逻辑，不启动 Electron 或实际子进程。
const source = readFileSync('packages/work-app/src/main.ts', 'utf8');
function section(start: string, end: string) {
  const a = source.indexOf(start),
    b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a);
  return source.slice(a, b);
}
function fixture() {
  const sent: Record<string, unknown>[] = [];
  const echoed: string[] = [];
  const snippet = `
    const agents = new Map(), superAgents = new Map(), agentLastUsed = new Map();
    const state = { selectedTaskId: 'other' }, AGENT_MAX_LIVE = 1, AGENT_IDLE_TIMEOUT_MS = 600000;
    function reapAgent(id) { agents.delete(id) }
    ${section('function reapIdleAgents()', '\n}') + '\n}'}
    const taskById = () => ({ sessionId: 'original', status: 'running' });
    const memoryEmbedding = () => ({ enabled: false });
    const taskRecovery = () => ({ user() {} });
    const broadcastUserPrompt = (id, cmd, text) => echoed.push(id + ':' + text);
    class Agent {
      ${section('  private backgroundCount', '  /** 本实例是否有一轮')}
      taskId = 'owner'; isBusy = true;
      client = { isRunning: true, send: async cmd => sent.push(cmd) };
      ${section("  private receive(envelope: HostEnvelope): void {\n    if (envelope.type === 'event' && (envelope.event === 'background_status'", "    if (envelope.type === 'event') desktopActivity.receive")}
      }
    }
    const owner = new Agent(); agents.set('owner', owner);
    return { agents, owner, agentLastUsed, reapIdleAgents };
  `;
  const js = ts.transpile(snippet, { target: ts.ScriptTarget.ES2022 });
  return { ...new Function('sent', 'echoed', js)(sent, echoed), sent, echoed };
}

test('background status protects against idle timeout and capacity eviction, resets idle clock on last exit', () => {
  const { agents, owner, agentLastUsed, reapIdleAgents } = fixture();
  owner.isBusy = false;
  const status = (count: number) => owner.receive({ type: 'event', event: 'background_status', payload: { count } });
  status(2);
  reapIdleAgents();
  assert.equal(agents.get('owner'), owner);
  status(1);
  agents.set('idle', {});
  agentLastUsed.set('idle', Date.now());
  reapIdleAgents();
  assert.equal(agents.size, 2);
  agents.delete('idle');
  status(0);
  reapIdleAgents();
  assert.ok(agents.has('owner'));
  agentLastUsed.set('owner', 0);
  reapIdleAgents();
  assert.ok(!agents.has('owner'));
});

test('review goes immediately to the original busy host only once without auto-approval', async () => {
  const { agents, owner, sent, echoed } = fixture();
  const review = (sessionId: string, serverId: string) =>
    owner.receive({ type: 'event', event: 'background_review', payload: { sessionId, serverId, prompt: '验收' } });
  review('different', 'a');
  review('original', 'a');
  review('original', 'a');
  await Promise.resolve();
  agents.delete('owner');
  review('original', 'b');
  assert.deepEqual(sent, [
    {
      id: 'owner',
      sessionId: 'original',
      type: 'run',
      prompt: '验收',
      backgroundReviewId: 'a',
      autoApprove: false,
      memorySemantic: false,
    },
  ]);
  assert.deepEqual(echoed, ['owner:验收']);
});
