import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SupervisorHostClient } from '@mocode/runtime';

// 端到端烟囱：真实拉起 supervisor 宿主，走完握手 → snapshot 控制命令 → 错误回执。
// 不跑模型回合（那需要 API key）；这里验证的是「通道 + 投影 + 错误码」这条骨架。
const workspace = mkdtempSync(path.join(os.tmpdir(), 'mocode-supervisor-'));
const client = new SupervisorHostClient({ startupTimeoutMs: 25_000 });
const events = [];
const errors = [];
client.onEnvelope((envelope) => {
  if (envelope.type === 'error') errors.push(envelope);
  else events.push(envelope.event);
});

try {
  await client.start({ cwd: workspace, env: { MOCODE_MCP_ENABLED: 'false' } });
  if (!client.current.ready) throw new Error('no runtime_ready');
  if (client.current.protocolVersion !== 1) throw new Error(`unexpected protocol version ${client.current.protocolVersion}`);
  if (!client.current.hostBootId) throw new Error('runtime_ready did not carry hostBootId');

  await client.snapshot('run-that-does-not-exist');
  // 轮询而不是睡固定时长：`findRun` 要遍历工作区注册表（本机上有上百条已失效的临时目录），
  // 单次投影实测 2 秒级，固定 400ms 会假失败。
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !errors.some((item) => item.code === 'RUN_NOT_FOUND')) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const missing = errors.find((item) => item.code === 'RUN_NOT_FOUND');
  if (!missing) throw new Error(`expected RUN_NOT_FOUND, got ${JSON.stringify(errors)}`);

  console.log(`Supervisor host smoke passed: events=${[...new Set(events)].join(',')}`);
} finally {
  await client.stop();
  rmSync(workspace, { recursive: true, force: true });
}