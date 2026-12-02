/**
 * Supervisor 协议解析与版本一致性。
 *
 * 两条不变量与普通 Host 相同：
 *  ① 合法命令的必填字段被完整保留（否则 host 会按缺省值行事）；
 *  ② 非法输入一律 null（fail-closed）——尤其 `integrate_apply` 少了 `confirm: true`
 *    就可能把批处理写进真实工作区，绝不能靠默认值兜。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SUPERVISOR_EVENTS,
  SUPERVISOR_PROTOCOL_VERSION,
  parseSupervisorCommand,
  supervisorError,
  supervisorEvent,
} from '../../src/host/supervisor-protocol.js';

function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    const manifest = path.join(dir, 'package.json');
    if (existsSync(manifest) && readFileSync(manifest, 'utf8').includes('"name": "mocode-ai"')) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('找不到仓库根（package.json 里 name=mocode-ai）');
}

const repoRoot = findRepoRoot();
const protocolSource = readFileSync(path.join(repoRoot, 'packages/protocol/src/supervisor.ts'), 'utf8');

function declaredVersion(source: string, file: string): number {
  const match = /export const SUPERVISOR_PROTOCOL_VERSION = (\d+);/.exec(source);
  assert.ok(match, `${file} 里找不到 \`export const SUPERVISOR_PROTOCOL_VERSION = <数字>;\``);
  return Number(match[1]);
}

test('根包与协议包的 SUPERVISOR_PROTOCOL_VERSION 相等', () => {
  assert.equal(
    SUPERVISOR_PROTOCOL_VERSION,
    declaredVersion(protocolSource, 'packages/protocol/src/supervisor.ts'),
    'src/host/supervisor-protocol.ts 与 packages/protocol/src/supervisor.ts 版本不一致：' +
      'host 会按错的版本号回报 runtime_ready，客户端据此误判能力。',
  );
});

test('Supervisor 协议文件不得值导入 @mocode/protocol（tarball 安装后启动会崩）', () => {
  const source = readFileSync(path.join(repoRoot, 'src/host/supervisor-protocol.ts'), 'utf8');
  const valueImports = [...source.matchAll(/^import\s+(?!type\b)[^;]*from\s+'@mocode\/protocol[^']*';/gms)];
  assert.deepEqual(
    valueImports.map((match) => match[0].split('\n')[0]),
    [],
    'src/host/supervisor-protocol.ts 出现了对 @mocode/protocol 的值导入：根包发到 npm 后宿主会 ' +
      'ERR_MODULE_NOT_FOUND。常量请在本文件内定义，类型用 `import type`。',
  );
});

test('协议包只导出类型与版本号（解析实现留在根包，避免根包重复实现时漂移）', () => {
  assert.ok(
    !/export function parseSupervisorCommand/.test(protocolSource),
    'packages/protocol/src/supervisor.ts 不应包含解析实现：解析必须在根包，' +
      '否则协议包的值导出会被渲染层误用，两处校验也会逐渐漂移。',
  );
});

test('run 命令保留 prompt / sessionId / attachments / delivery', () => {
  const command = parseSupervisorCommand({
    id: 't1',
    type: 'run',
    prompt: '把登录页改成暗色',
    sessionId: 'sess-1',
    delivery: 'next-turn',
    attachments: [
      { name: 'a.png', dataUrl: 'data:image/png;base64,AAA' },
      { name: 'b.log', text: 'stack', truncated: true },
      { name: 'c.txt', dataUrl: 'data:text/plain;base64,AAA' },
    ],
  });
  assert.deepEqual(command, {
    id: 't1',
    type: 'run',
    prompt: '把登录页改成暗色',
    sessionId: 'sess-1',
    attachments: [
      { name: 'a.png', dataUrl: 'data:image/png;base64,AAA' },
      { name: 'b.log', text: 'stack', truncated: true },
    ],
    delivery: 'next-turn',
  });
});

test('run 命令：空 prompt、未知 delivery 一律 null', () => {
  assert.equal(parseSupervisorCommand({ id: 'x', type: 'run', prompt: '   ' }), null);
  assert.equal(parseSupervisorCommand({ id: 'x', type: 'run', prompt: 'hi', delivery: 'steer' }), null);
});

test('approval 命令：未知 action 按 cancelled 处理（fail-closed）', () => {
  assert.deepEqual(parseSupervisorCommand({ id: 'a', type: 'approval', approvalId: 'ap-1', action: 'ok' }), {
    id: 'a',
    type: 'approval',
    approvalId: 'ap-1',
    action: 'cancelled',
  });
  assert.equal(parseSupervisorCommand({ id: 'a', type: 'approval', action: 'selected' }), null);
});

test('integrate_apply 必须显式 confirm=true 且带 previewToken', () => {
  assert.equal(
    parseSupervisorCommand({ id: 'i', type: 'integrate_apply', runId: 'r1', previewToken: 'tok' }),
    null,
    'confirm 缺省不能当同意：否则客户端漏传字段就会把批处理写进真实工作区',
  );
  assert.equal(
    parseSupervisorCommand({ id: 'i', type: 'integrate_apply', runId: 'r1', confirm: true }),
    null,
    '缺 previewToken 无法校验计划是否过时',
  );
  assert.deepEqual(
    parseSupervisorCommand({ id: 'i', type: 'integrate_apply', runId: 'r1', previewToken: 'tok', confirm: true }),
    { id: 'i', type: 'integrate_apply', runId: 'r1', previewToken: 'tok', confirm: true },
  );
});

test('lane_turn 只接受 ask / tell，且必须带正文', () => {
  assert.equal(
    parseSupervisorCommand({ id: 'l', type: 'lane_turn', runId: 'r1', lane: 'L1', kind: 'write', text: 'hi' }),
    null,
  );
  assert.equal(
    parseSupervisorCommand({ id: 'l', type: 'lane_turn', runId: 'r1', lane: 'L1', kind: 'ask', text: ' ' }),
    null,
  );
  assert.deepEqual(
    parseSupervisorCommand({ id: 'l', type: 'lane_turn', runId: 'r1', lane: 'L1', kind: 'tell', text: '改用 zod' }),
    { id: 'l', type: 'lane_turn', runId: 'r1', lane: 'L1', kind: 'tell', text: '改用 zod' },
  );
});

test('attach / snapshot / cancel_run / prepare_integration 缺 runId 一律 null', () => {
  for (const type of ['attach', 'snapshot', 'cancel_run', 'prepare_integration'] as const) {
    assert.equal(parseSupervisorCommand({ id: 'x', type }), null, `${type} 缺 runId 应被拒`);
  }
  assert.deepEqual(parseSupervisorCommand({ id: 'x', type: 'attach', runId: 'r1' }), {
    id: 'x',
    type: 'attach',
    runId: 'r1',
  });
});

test('未知 type、缺 id 一律 null', () => {
  assert.equal(parseSupervisorCommand({ id: 'x', type: 'dispatch' }), null);
  assert.equal(parseSupervisorCommand({ type: 'cancel' }), null);
  assert.equal(parseSupervisorCommand(null), null);
});

test('事件信封：错误必须带 code 才能被界面区分处理', () => {
  assert.deepEqual(supervisorEvent('run_started', { ok: 1 }, 'req-1'), {
    type: 'event',
    requestId: 'req-1',
    event: 'run_started',
    payload: { ok: 1 },
  });
  assert.deepEqual(supervisorError('计划已过时', 'req-2', 'INTEGRATION_STALE'), {
    type: 'error',
    requestId: 'req-2',
    error: '计划已过时',
    code: 'INTEGRATION_STALE',
  });
  assert.equal(SUPERVISOR_EVENTS.orchestrationSnapshot, 'orchestration_snapshot');
});
