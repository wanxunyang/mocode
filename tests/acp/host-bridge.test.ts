/**
 * ACP 桥接层的协议级测试。
 *
 * 用注入的假 host 代替真子进程：这一层要守的是「翻译是否正确」，
 * 不是「host 能不能跑起来」（那是 tests/host/* 的事）。四条不变量：
 *  ① prompt 必须等到本轮真的结束才回 stopReason（不能立即 ack）；
 *  ② 权限选项必须把**原始文案**回传给 host（权限层按文案比对，换成语义值会静默变拒绝）；
 *  ③ 客户端的反向响应要能正确认领到我方请求（id 空间与客户端请求共享）；
 *  ④ 没声明的能力不许发（notice 需要 session.notices、表单需要 elicitation.form）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpAgent, type HostBridge } from '../../src/acp/agent.js';
import { JsonRpcPeer, RpcError } from '../../src/acp/jsonrpc.js';
import { JSON_RPC_ERRORS, type AcpSessionUpdate } from '../../src/acp/protocol.js';
import { permissionKindOf, readSessionHeaders, stopReasonOf, toolKind, translatePrompt } from '../../src/acp/agent.js';
import type { HostEvent, HostProcessOptions } from '../../src/acp/host-client.js';

interface FakeHost {
  bridge: HostBridge;
  /** 桥收到的命令（按顺序）。 */
  commands: Array<Record<string, unknown>>;
  /** 从 host 这一侧模拟发事件（hostFactory 被调用后才能用）。 */
  emit: (event: HostEvent) => void;
  /** hostFactory 收到的选项；emit 靠它把事件送回 agent。 */
  attach: (options: HostProcessOptions) => void;
}

function makeFakeHost(): FakeHost {
  const commands: Array<Record<string, unknown>> = [];
  let options: HostProcessOptions | null = null;
  return {
    bridge: {
      send: (command) => {
        commands.push(command);
      },
      close: async () => undefined,
    },
    commands,
    attach: (next) => {
      options = next;
    },
    emit: (event) => {
      if (!options) throw new Error('host was not attached yet');
      options.onEvent(event);
    },
  };
}

/** 组装一个带假 host 的 agent，并记录它对客户端发出的 session/update。 */
function makeAgent(options: { notices?: boolean; elicitation?: boolean } = {}): {
  agent: AcpAgent;
  host: FakeHost;
  updates: Array<{ sessionId: string; update: AcpSessionUpdate }>;
  notifications: Array<{ method: string; params: unknown }>;
  requests: Array<{ method: string; params: unknown }>;
  respond: (result: unknown) => void;
  rejectPending: (error: RpcError) => void;
  cwd: string;
} {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'mocode-acp-'));
  const host = makeFakeHost();
  const updates: Array<{ sessionId: string; update: AcpSessionUpdate }> = [];
  const notifications: Array<{ method: string; params: unknown }> = [];
  const requests: Array<{ method: string; params: unknown }> = [];
  let resolvePending: ((value: unknown) => void) | null = null;
  let rejectPendingFn: ((error: Error) => void) | null = null;

  const agent = new AcpAgent({
    cwd,
    hostFactory: (hostOptions) => {
      host.attach(hostOptions);
      return host.bridge;
    },
  });
  agent.attach({
    notify: (method, params) => {
      notifications.push({ method, params });
      if (method === 'session/update') {
        const payload = params as { sessionId: string; update: AcpSessionUpdate };
        updates.push({ sessionId: payload.sessionId, update: payload.update });
      }
    },
    request: (method, params) => {
      requests.push({ method, params });
      return new Promise((resolve, reject) => {
        resolvePending = resolve;
        rejectPendingFn = reject;
      });
    },
  });
  agent.initialize({
    protocolVersion: 1,
    clientCapabilities: {
      ...(options.notices ? { session: { notices: {} } } : {}),
      ...(options.elicitation ? { elicitation: { form: {} } } : {}),
    },
  });
  return {
    agent,
    host,
    updates,
    notifications,
    requests,
    respond: (result) => resolvePending?.(result),
    rejectPending: (error) => rejectPendingFn?.(error),
    cwd,
  };
}

test('translatePrompt：文本合并、图片转附件、资源链接变文本', () => {
  const { prompt, attachments } = translatePrompt([
    { type: 'text', text: '看看这个' },
    { type: 'image', data: 'AAA', mimeType: 'image/png' },
    { type: 'image', data: 'BBB', mimeType: 'image/jpeg' },
    { type: 'resource_link', uri: 'file:///a.ts', name: 'a.ts' },
    { type: 'resource', resource: { text: 'console.log(1)' } },
  ]);
  assert.equal(prompt, '看看这个\n\n[a.ts](file:///a.ts)');
  assert.equal(attachments.length, 3);
  assert.equal(attachments[0]!.dataUrl, 'data:image/png;base64,AAA');
  assert.equal(attachments[1]!.name, 'image-2.jpg');
  assert.equal(attachments[2]!.text, 'console.log(1)');
});

test('toolKind / stopReasonOf / permissionKindOf 的映射口径', () => {
  assert.equal(toolKind('edit_file'), 'edit');
  assert.equal(toolKind('run_command'), 'execute');
  assert.equal(toolKind('web_fetch'), 'fetch');
  assert.equal(toolKind('不存在的工具'), 'other');

  assert.equal(stopReasonOf('completed'), 'end_turn');
  assert.equal(stopReasonOf('max_steps'), 'max_turn_requests');
  assert.equal(stopReasonOf('aborted'), 'cancelled');
  assert.equal(stopReasonOf('stalled'), 'refusal');

  assert.equal(permissionKindOf('允许一次', 0, 5), 'allow_once');
  assert.equal(permissionKindOf('以后不再询问', 1, 5), 'allow_always');
  assert.equal(permissionKindOf('拒绝', 4, 5), 'reject_once');
  // 最后一项即使文案看不出来也按拒绝处理：权限面板的末项永远是拒绝。
  assert.equal(permissionKindOf('Whatever', 2, 3), 'reject_once');
});

test('initialize 只声明做得到的能力', () => {
  const { agent } = makeAgent();
  const result = agent.initialize({ protocolVersion: 1 });
  assert.equal(result.protocolVersion, 1);
  assert.equal(result.agentInfo?.name, 'mocode');
  assert.equal(result.agentCapabilities.loadSession, true);
  assert.equal(result.agentCapabilities.promptCapabilities?.image, true);
  assert.equal(result.agentCapabilities.sessionCapabilities?.list !== undefined, true);
});

test('prompt 一轮：事件翻译成 update，结束后才回 stopReason', async () => {
  const { agent, host, updates } = makeAgent();
  const { sessionId } = agent.newSession({ cwd: undefined });

  const pending = agent.prompt(sessionId, {
    sessionId,
    prompt: [{ type: 'text', text: '修复登录' }],
  });

  // 首个 run 命令：带 mode、不带 sessionId（新会话由 host 自己建）。
  const run = host.commands.at(-1)!;
  assert.equal(run.type, 'run');
  assert.equal(run.prompt, '修复登录');
  assert.equal(run.mode, 'auto');
  assert.equal(run.sessionId, undefined);
  const runId = run.id as string;

  // 用户消息先回显给客户端（标题更新可能排在它前面，两条都该有）。
  assert.ok(updates.some((u) => u.update.sessionUpdate === 'user_message_chunk'));
  assert.ok(updates.some((u) => u.update.sessionUpdate === 'session_info_update'));

  host.emit({
    event: 'tool_started',
    requestId: runId,
    payload: { id: 't1', name: 'read_file', arguments: '{"path":"src/a.ts"}' },
  });
  const toolCall = updates.find((u) => u.update.sessionUpdate === 'tool_call')!.update as {
    toolCallId: string;
    kind: string;
    locations: Array<{ path: string }>;
  };
  assert.equal(toolCall.toolCallId, 't1');
  assert.equal(toolCall.kind, 'read');
  assert.equal(toolCall.locations[0]!.path, 'src/a.ts');

  host.emit({ event: 'text_delta', requestId: runId, payload: { text: '改好了' } });
  assert.ok(
    updates.some(
      (u) =>
        u.update.sessionUpdate === 'agent_message_chunk' &&
        (u.update as { content: { text: string } }).content.text === '改好了',
    ),
  );

  host.emit({
    event: 'run_completed',
    requestId: runId,
    payload: { sessionId: 'mocode-session-1', terminationReason: 'completed' },
  });
  assert.deepEqual(await pending, { stopReason: 'end_turn' });

  // 后续同一会话的 prompt 必须带上 host 回报的 mocode 会话 id。
  const second = agent.prompt(sessionId, { sessionId, prompt: [{ type: 'text', text: '继续' }] });
  const run2 = host.commands.at(-1)!;
  assert.equal(run2.sessionId, 'mocode-session-1');
  host.emit({ event: 'run_completed', requestId: run2.id as string, payload: { terminationReason: 'completed' } });
  await second;
});

test('运行中再发 prompt 走 steer，并立即收尾', async () => {
  const { agent, host } = makeAgent();
  const { sessionId } = agent.newSession({ cwd: undefined });
  const first = agent.prompt(sessionId, { sessionId, prompt: [{ type: 'text', text: '第一个任务' }] });
  const runId = host.commands[0]!.id as string;

  const second = agent.prompt(sessionId, { sessionId, prompt: [{ type: 'text', text: '补充一点' }] });
  const steer = host.commands.at(-1)!;
  assert.equal(steer.delivery, 'steer');
  assert.deepEqual(await second, { stopReason: 'end_turn' });

  host.emit({ event: 'run_completed', requestId: runId, payload: { terminationReason: 'completed' } });
  assert.deepEqual(await first, { stopReason: 'end_turn' });
});

test('权限选项把原始文案回传给 host（不是 allow/deny 语义值）', async () => {
  const { agent, host, requests, respond } = makeAgent();
  const { sessionId } = agent.newSession({ cwd: undefined });
  const pending = agent.prompt(sessionId, { sessionId, prompt: [{ type: 'text', text: '删掉旧文件' }] });
  const runId = host.commands[0]!.id as string;

  host.emit({
    event: 'approval_requested',
    requestId: runId,
    payload: {
      approvalId: 'ap-1',
      kind: 'permission',
      title: '允许执行 run_command？',
      detail: 'rm -rf build',
      options: ['允许一次', '本会话允许', '拒绝'],
      type: 'choice',
      allowCustom: false,
      defaultIndex: 2,
    },
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.method, 'session/request_permission');
  const params = requests[0]!.params as {
    options: Array<{ optionId: string; name: string; kind: string }>;
  };
  assert.deepEqual(
    params.options.map((option) => option.name),
    ['允许一次', '本会话允许', '拒绝'],
  );
  assert.equal(params.options[2]!.kind, 'reject_once');

  // 用户选了第二项（本会话允许）→ host 收到的必须是那串中文，不是 optionId。
  respond({ outcome: { outcome: 'selected', optionId: params.options[1]!.optionId } });
  await new Promise((resolve) => setImmediate(resolve));
  const approval = host.commands.at(-1)!;
  assert.equal(approval.type, 'approval');
  assert.equal(approval.approvalId, 'ap-1');
  assert.equal(approval.action, 'selected');
  assert.equal(approval.value, '本会话允许');

  host.emit({ event: 'run_completed', requestId: runId, payload: { terminationReason: 'completed' } });
  await pending;
});

test('ask_human 在客户端无 elicitation 能力时降级为选项，无选项则如实取消', async () => {
  const { agent, host, requests } = makeAgent();
  const { sessionId } = agent.newSession({ cwd: undefined });
  const pending = agent.prompt(sessionId, { sessionId, prompt: [{ type: 'text', text: '问个问题' }] });
  const runId = host.commands[0]!.id as string;

  host.emit({
    event: 'approval_requested',
    requestId: runId,
    payload: { approvalId: 'ap-2', kind: 'ask_human', title: '用哪个分支？', options: ['main', 'dev'] },
  });
  assert.equal(requests[0]!.method, 'session/request_permission');

  // 没有 elicitation 能力且模型不给选项：不能替用户作答。
  host.emit({
    event: 'approval_requested',
    requestId: runId,
    payload: { approvalId: 'ap-3', kind: 'ask_human', title: '给我一个路径', options: [] },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const cancelled = host.commands.at(-1)!;
  assert.equal(cancelled.type, 'approval');
  assert.equal(cancelled.approvalId, 'ap-3');
  assert.equal(cancelled.action, 'cancelled');

  host.emit({ event: 'run_completed', requestId: runId, payload: { terminationReason: 'completed' } });
  await pending;
});

test('有 elicitation 能力时 ask_human 走表单，命中选项算 selected、自由文本算 submitted', async () => {
  const { agent, host, requests, respond } = makeAgent({ elicitation: true });
  const { sessionId } = agent.newSession({ cwd: undefined });
  const pending = agent.prompt(sessionId, { sessionId, prompt: [{ type: 'text', text: '问' }] });
  const runId = host.commands[0]!.id as string;

  host.emit({
    event: 'approval_requested',
    requestId: runId,
    payload: { approvalId: 'ap-4', kind: 'ask_human', title: '选一个', options: ['a', 'b'], allowCustom: true },
  });
  assert.equal(requests[0]!.method, 'elicitation/create');
  respond({ action: 'accept', content: { answer: '别的' } });
  await new Promise((resolve) => setImmediate(resolve));
  const submitted = host.commands.at(-1)!;
  assert.equal(submitted.action, 'submitted');
  assert.equal(submitted.value, '别的');

  host.emit({ event: 'run_completed', requestId: runId, payload: { terminationReason: 'completed' } });
  await pending;
});

test('notice 只在客户端声明 session.notices 时发送', () => {
  // host 是懒建的（首个 prompt 才起），所以两条用例都要先跑一轮才有事件来源。
  const silent = makeAgent();
  const quiet = silent.agent.newSession({ cwd: undefined }).sessionId;
  void silent.agent.prompt(quiet, { sessionId: quiet, prompt: [{ type: 'text', text: 'x' }] });
  silent.host.emit({ event: 'model_retry', payload: { attempt: 1 } });
  assert.equal(
    silent.updates.some((u) => u.update.sessionUpdate === 'notice'),
    false,
  );

  const loud = makeAgent({ notices: true });
  const noisy = loud.agent.newSession({ cwd: undefined }).sessionId;
  void loud.agent.prompt(noisy, { sessionId: noisy, prompt: [{ type: 'text', text: 'x' }] });
  loud.host.emit({ event: 'model_retry', payload: { attempt: 1 } });
  assert.equal(
    loud.updates.some((u) => u.update.sessionUpdate === 'notice'),
    true,
  );
});

test('cancel 转成 host 的 cancel 命令', () => {
  const { agent, host } = makeAgent();
  const { sessionId } = agent.newSession({ cwd: undefined });
  // 没有在跑的轮次时 cancel 是空操作（host 还没建）：没有可取消的东西。
  agent.cancel(sessionId);
  assert.equal(host.commands.length, 0);

  void agent.prompt(sessionId, { sessionId, prompt: [{ type: 'text', text: 'x' }] });
  agent.cancel(sessionId);
  assert.equal(host.commands.at(-1)!.type, 'cancel');
});

test('setMode 落成 host 命令并广播 current_mode_update', () => {
  const { agent, host, updates } = makeAgent();
  const { sessionId } = agent.newSession({ cwd: undefined });
  // 首次 prompt 才会建 host；先跑一轮让 host 就位。
  void agent.prompt(sessionId, { sessionId, prompt: [{ type: 'text', text: 'x' }] });
  agent.setMode(sessionId, 'plan');
  assert.deepEqual(host.commands.filter((command) => command.type === 'set_mode').at(-1), {
    id: host.commands.filter((command) => command.type === 'set_mode').at(-1)!.id,
    type: 'set_mode',
    mode: 'plan',
  });
  assert.ok(
    updates.some(
      (u) =>
        u.update.sessionUpdate === 'current_mode_update' &&
        (u.update as { currentModeId: string }).currentModeId === 'plan',
    ),
  );
});

test('loadSession 复用同一个 ACP 会话；未知会话在 setMode 时报 resourceNotFound', () => {
  const { agent } = makeAgent();
  const { sessionId } = agent.newSession({ cwd: undefined });
  const loaded = agent.loadSession({ sessionId, cwd: undefined });
  assert.equal(loaded.modes.currentModeId, 'auto');
  assert.throws(
    () => agent.setMode('nope', 'plan'),
    (error: unknown) => error instanceof RpcError && error.code === JSON_RPC_ERRORS.resourceNotFound,
  );
});

test('session/list 直接读磁盘，不需要 host', () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'mocode-acp-list-'));
  try {
    const id = '20260101-120000-000-abcdef01';
    const dir = path.join(cwd, '.mocode', 'sessions', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'session.json'),
      JSON.stringify({ id, createdAt: '2026-01-01T12:00:00.000Z', model: 'm', firstUser: '修一个 bug', history: [] }),
    );
    const headers = readSessionHeaders(cwd);
    assert.equal(headers.length, 1);
    assert.equal(headers[0]!.id, id);
    assert.equal(headers[0]!.firstUser, '修一个 bug');

    const hostStarted = { value: false };
    const agent = new AcpAgent({
      cwd,
      hostFactory: () => {
        hostStarted.value = true;
        throw new Error('list 不该拉 host');
      },
    });
    const listed = agent.listSessions({ cwd });
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0]!.sessionId, id);
    assert.equal(hostStarted.value, false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('JSON-RPC：请求/响应/通知与双向请求的 id 认领', async () => {
  const written: string[] = [];
  const seen: Array<{ kind: string; method: string; params: unknown }> = [];
  const peer = new JsonRpcPeer({
    output: { write: (chunk: string) => written.push(chunk) },
    onRequest: (method, params) => {
      seen.push({ kind: 'request', method, params });
      return Promise.resolve({ ok: true });
    },
    onNotification: (method, params) => {
      seen.push({ kind: 'notification', method, params });
    },
  });

  // 客户端 → agent 请求：必须有响应。
  peer.feed(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  const response = JSON.parse(written.at(-1)!) as { id: number; result: { ok: boolean } };
  assert.equal(response.id, 1);
  assert.equal(response.result.ok, true);

  // 客户端 → agent 通知：不回任何东西。
  const before = written.length;
  peer.feed(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's' } })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(written.length, before);
  assert.equal(seen.at(-1)!.kind, 'notification');

  // agent → 客户端请求，客户端响应必须被认领（而不是当成本地请求的迟到响应）。
  const pending = peer.request('session/request_permission', { sessionId: 's' });
  const outbound = JSON.parse(written.at(-1)!) as { id: number; method: string };
  assert.equal(outbound.method, 'session/request_permission');
  peer.feed(`${JSON.stringify({ jsonrpc: '2.0', id: outbound.id, result: { outcome: { outcome: 'cancelled' } } })}\n`);
  assert.deepEqual(await pending, { outcome: { outcome: 'cancelled' } });
  assert.equal(peer.pendingCount, 0);

  // 未知 id 的响应被忽略而不是报错。
  peer.feed(`${JSON.stringify({ jsonrpc: '2.0', id: 999, result: {} })}\n`);

  // 非 JSON 行只落诊断，不抛。
  peer.feed('not json\n');
});

test('JSON-RPC：handler 抛错变成 error 响应；close 让未结算请求失败', async () => {
  const written: string[] = [];
  const peer = new JsonRpcPeer({
    output: { write: (chunk: string) => written.push(chunk) },
    onRequest: () => {
      throw new RpcError({ code: JSON_RPC_ERRORS.invalidParams, message: 'bad params' });
    },
  });
  peer.feed(`${JSON.stringify({ jsonrpc: '2.0', id: 'a', method: 'session/new', params: {} })}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  const failure = JSON.parse(written.at(-1)!) as { error: { code: number; message: string } };
  assert.equal(failure.error.code, JSON_RPC_ERRORS.invalidParams);
  assert.equal(failure.error.message, 'bad params');

  const pending = peer.request('session/request_permission', {}, { timeoutMs: 0 });
  peer.close(new Error('client disconnected'));
  await assert.rejects(pending, /client disconnected/);
  assert.equal(peer.pendingCount, 0);
});
