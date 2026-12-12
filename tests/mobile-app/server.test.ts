/**
 * 手机内嵌服务：配对鉴权、REST 数据面、WS 双向同步、撤销。
 * 宿主回调用桩注入 —— 服务本身不依赖 Electron，可在 node --test 里直接跑。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import { MobileServer, lanAddresses, type MobileBridgeHost } from '../../packages/mobile-app/src/server.js';

function stubHost(sent: Record<string, unknown>[]): MobileBridgeHost {
  return {
    bootstrap: () => ({
      device: 'TEST-PC',
      projects: [{ id: 'p1', name: 'mocode', root: '/repo' }],
      workspaces: [{ id: 'p1', name: 'mocode', root: '/repo' }],
      tasks: [{ id: 't1', projectId: 'p1', title: '任务', status: 'running', createdAt: '', updatedAt: '' }],
      selectedTaskId: 't1',
    }),
    openTask: async (id) =>
      id === 't1' ? { task: { id: 't1' }, history: [], recovery: { items: [], running: true } } : null,
    sessions: () => [{ id: 's1' }],
    createTask: (title, projectId) => {
      sent.push({ kind: 'create', title, projectId });
      return { task: { id: 't2', projectId: projectId ?? '', title, status: 'queued', createdAt: '', updatedAt: '' } };
    },
    adopt: async (payload) => ({ ok: true, payload }),
    send: (value) => sent.push(value),
  };
}

async function waitFrame(frames: Array<{ t?: string }>, kind: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!frames.some((f) => f.t === kind)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${kind}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('手机服务：配对、鉴权、REST、WS 双向、撤销', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mocode-mobile-test-'));
  const sent: Record<string, unknown>[] = [];
  const server = new MobileServer({
    userDataDir: dir,
    webRoot: path.resolve('packages/mobile-app/web'),
    host: stubHost(sent),
  });
  try {
    const pair = await server.pair();
    assert.ok(pair.qrSvg.includes('<svg'), '二维码必须是 SVG');
    const token = pair.url.split('#t=')[1];
    assert.ok(token && token.length >= 16);
    const base = `http://127.0.0.1:${pair.port}`;

    // 无 token / 错 token 一律 401；静态页不鉴权。
    assert.equal((await fetch(`${base}/api/bootstrap`)).status, 401);
    assert.equal((await fetch(`${base}/api/bootstrap?token=wrong`)).status, 401);
    assert.ok((await (await fetch(`${base}/`)).text()).includes('MoCode'));

    const boot = (await (await fetch(`${base}/api/bootstrap?token=${token}`)).json()) as {
      ok: boolean;
      device: string;
      tasks: unknown[];
    };
    assert.equal(boot.ok, true);
    assert.equal(boot.device, 'TEST-PC');
    assert.equal(boot.tasks.length, 1);

    const task = (await (await fetch(`${base}/api/task?id=t1&token=${token}`)).json()) as { ok: boolean };
    assert.equal(task.ok, true);
    assert.equal((await fetch(`${base}/api/task?id=nope&token=${token}`)).status, 404);

    const created = (await (
      await fetch(`${base}/api/task?token=${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '新会话', projectId: 'p1' }),
      })
    ).json()) as { ok: boolean; task: { id: string } };
    assert.equal(created.ok, true);
    assert.equal(created.task.id, 't2');

    // WS：hello 快照、send 转发到宿主同一入口、broadcast 推给客户端。
    const ws = new WebSocket(`ws://127.0.0.1:${pair.port}/ws?token=${token}`);
    const frames: Array<{ t?: string; d?: Record<string, unknown> }> = [];
    ws.on('message', (raw) => frames.push(JSON.parse(String(raw))));
    await new Promise<void>((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    });
    await waitFrame(frames, 'hello');
    ws.send(JSON.stringify({ t: 'send', d: { type: 'run', id: 't1', prompt: '来自手机' } }));
    const deadline = Date.now() + 3000;
    while (!sent.some((v) => v.type === 'run' && v.prompt === '来自手机')) {
      if (Date.now() > deadline) throw new Error('send 未转发到宿主');
      await new Promise((r) => setTimeout(r, 25));
    }
    server.broadcast('agent-event', { type: 'event', event: 'text_delta', requestId: 't1', payload: { text: '同步' } });
    await waitFrame(frames, 'agent-event');

    // 错 token 的 WS 升级被拒。
    const badWs = new WebSocket(`ws://127.0.0.1:${pair.port}/ws?token=bad`);
    await new Promise<void>((resolve) => {
      badWs.on('error', () => resolve());
      badWs.on('unexpected-response', () => resolve());
    });

    // 撤销：旧 token 立即失效，新二维码 token 不同。
    const revoked = await server.revoke();
    assert.notEqual(revoked.url.split('#t=')[1], token);
    assert.equal((await fetch(`${base}/api/bootstrap?token=${token}`)).status, 401);
    ws.close();
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lanAddresses 只回 IPv4 且排除链路本地地址', async () => {
  for (const address of await lanAddresses()) {
    assert.match(address, /^\d+\.\d+\.\d+\.\d+$/);
    assert.ok(!address.startsWith('169.254.'));
    assert.notEqual(address, '127.0.0.1');
  }
});

test('pair(preferredAddress) 可显式选网卡重生成二维码', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mocode-mobile-addr-'));
  const server = new MobileServer({
    userDataDir: dir,
    webRoot: path.resolve('packages/mobile-app/web'),
    host: stubHost([]),
  });
  try {
    const first = await server.pair();
    const addresses = await lanAddresses();
    if (addresses.length >= 2) {
      const second = await server.pair(addresses[1]);
      assert.ok(second.url.includes(`//${addresses[1]}:`), '二维码必须用选中的网卡地址');
      assert.equal(second.addresses[0], addresses[1], '选中地址排第一');
      assert.ok(second.qrSvg.includes('<svg'));
    }
    // 非法地址回退默认，不报错。
    const fallback = await server.pair('999.1.1.1');
    assert.equal(fallback.url, first.url);
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
