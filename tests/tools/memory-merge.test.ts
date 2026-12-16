/**
 * 合并后的 `memory` 工具回归用例。
 *
 * 背景:六个 memory_* 工具合并成一个带 `op` 枚举的工具后,静态声明只剩一份语义,
 * 于是「一个工具在四个维度上不是单一语义」这件事全靠按 op 动态判定:
 *   - risk         → search/list 只读,不该每次弹权限确认
 *   - capabilities → search 该走读锁并发(写 op 串行)
 *   - planAllowed  → plan 模式只读,但只读子操作仍应可用
 *   - 编码器/截断上限 → search 走 memory 卡片 + 64000,list 走 table,其余 status + 32000
 *
 * 任何一条塌回静态判定,合并都会静默退化(不报错、只是弹窗变多/并发丢失/plan 下搜不到
 * 记忆/长记忆被劈断)。这组用例逐条锁住。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultToolRuntime } from '../../src/tools/registry.js';
import { BUILTIN_TOOLS, builtinTools } from '../../src/tools/builtins/index.js';
import { memoryTool } from '../../src/tools/builtins/memory.js';
import { getToolRisk } from '../../src/permissions/index.js';
import { classify } from '../../src/context/classifier.js';
import { capToolResultForHistory } from '../../src/session/compact.js';
import { MAX_HISTORY_RESULT, MAX_MEMORY_RESULT, PLAN_DISABLED_TOOLS } from '../../src/tools/constants.js';
import { isPlanBlocked } from '../../src/agent/tool-helpers.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';

/** 隔离的记忆目录:save/search 会落盘,不能写进仓库真实 .mocode/memory.jsonl。 */
function isolated(fn: () => Promise<void>): () => Promise<void> {
  return async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mocode-mem-merge-'));
    const cwd = process.cwd();
    const memEnv = process.env.MEMORY_ENABLED;
    process.chdir(dir);
    const prevRoot = setSandboxRoot(dir);
    process.env.MEMORY_ENABLED = 'true';
    try {
      await fn();
    } finally {
      process.chdir(cwd);
      setSandboxRoot(prevRoot);
      if (memEnv === undefined) delete process.env.MEMORY_ENABLED;
      else process.env.MEMORY_ENABLED = memEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

const READ_ONLY_OPS = ['search', 'list', 'neighbors', 'path', 'stats', 'orphans'];
const WRITE_OPS = ['save', 'update', 'forget', 'add', 'resolve_orphan'];

function call(name: string, args: Record<string, unknown>) {
  return { id: 'call-1', name, arguments: JSON.stringify(args) };
}

test('注册表:六个 memory_* 已消失,只剩合并后的 memory', () => {
  const names = defaultToolRuntime.tools.map((t) => t.name);
  for (const gone of [
    'memory_save',
    'memory_search',
    'memory_list',
    'memory_update',
    'memory_forget',
    'memory_graph',
  ]) {
    assert.ok(!names.includes(gone), `${gone} 应已并入 memory,不能再作为独立工具出现`);
    assert.ok(!(gone in BUILTIN_TOOLS), `${gone} 不应再出现在 BUILTIN_TOOLS`);
  }
  assert.ok(names.includes('memory'), '合并后的 memory 必须在注册表里');
  // 不受合并影响的只读会话检索仍独立存在。
  assert.ok(names.includes('session_search'));
});

test('合并后 op 枚举覆盖全部十一个原子操作', () => {
  const opSchema = (memoryTool.parameters as { properties: { op: { enum: string[] } } }).properties.op;
  assert.deepEqual([...opSchema.enum].sort(), [...READ_ONLY_OPS, ...WRITE_OPS].sort());
  // 合并只能声明 op 必填:不同 op 的必填集互斥(save 要 name/summary/body,forget 只要 id),
  // 放在 schema 层会把所有 op 都变成全字段必填。
  assert.deepEqual((memoryTool.parameters as { required: string[] }).required, ['op']);
});

test('必填参数按 op 校验,且一次性报全(不在重试时只补一个)', async () => {
  const saveMissing = String(await memoryTool.execute({ op: 'save' }, {} as never));
  assert.match(saveMissing, /缺少必填参数/);
  // save 的三个必填要一次报全,否则模型会连发三轮 tool call。
  assert.match(saveMissing, /name/);
  assert.match(saveMissing, /summary/);
  assert.match(saveMissing, /body/);

  const forgetMissing = String(await memoryTool.execute({ op: 'forget' }, {} as never));
  assert.match(forgetMissing, /缺少必填参数 id/);
  assert.doesNotMatch(forgetMissing, /name/, 'forget 不该要求 save 的字段');

  const unknown = String(await memoryTool.execute({ op: 'db_wipe' }, {} as never));
  assert.match(unknown, /未知 op/);
  const noOp = String(await memoryTool.execute({}, {} as never));
  assert.match(noOp, /缺少 op/);
});

test('risk 按 op 分流:只读 op 不弹权限确认,写 op 必须确认', () => {
  for (const op of READ_ONLY_OPS) {
    assert.equal(getToolRisk(memoryTool, { op }), 'safe', `${op} 是只读子操作,不该弹确认`);
  }
  for (const op of WRITE_OPS) {
    assert.equal(getToolRisk(memoryTool, { op }), 'confirm', `${op} 会改持久状态,必须确认`);
  }
  // 拿不到参数时退回静态最严等级——绝不因为参数缺失把写操作当只读放过。
  assert.equal(getToolRisk(memoryTool), 'confirm');
  // 未知 op 按最严处理。
  assert.equal(getToolRisk(memoryTool, { op: 'nope' }), 'confirm');
});

test('capabilities 按 op 分流:search 保留读锁并发,写 op 串行', () => {
  const search = defaultToolRuntime.getToolCapabilities('memory', { op: 'search' });
  assert.equal(search.effect, 'read', 'search 自 R0.2 起不写盘,必须是 read');
  assert.equal(search.concurrency, 'parallel', 'search 必须可并发,否则同批多路检索互相排队');

  const list = defaultToolRuntime.getToolCapabilities('memory', { op: 'list' });
  assert.equal(list.effect, 'read');
  assert.equal(list.concurrency, 'serial', 'list 每次重建索引视图,串行');

  for (const op of ['save', 'update', 'forget', 'add', 'resolve_orphan']) {
    const caps = defaultToolRuntime.getToolCapabilities('memory', { op });
    assert.equal(caps.effect, 'write', `${op} 会改持久状态`);
    assert.equal(caps.concurrency, 'serial', `${op} 必须串行,避免同批写交错`);
  }

  // 同一份 memory-store 资源键:读锁 vs 写锁由 effect 决定,不能落到 workspace 全域锁。
  assert.deepEqual(defaultToolRuntime.getToolResourceKeys('memory', { op: 'search' }), ['memory-store']);
  assert.deepEqual(defaultToolRuntime.getToolResourceKeys('memory', { op: 'save' }), ['memory-store']);

  // 无参数时退回静态声明(保守)。
  assert.equal(defaultToolRuntime.getToolCapabilities('memory').effect, 'write');
});

test('plan 模式:只读 op 放行,写 op 拦截(含记忆工具本身在屏蔽集里)', () => {
  assert.ok(PLAN_DISABLED_TOOLS.has('memory'), 'memory 整体仍在 plan 屏蔽集里,由 planAllowed 按 op 放行');

  for (const op of READ_ONLY_OPS) {
    assert.equal(isPlanBlocked(call('memory', { op })), false, `plan 下 ${op} 应可用`);
  }
  for (const op of WRITE_OPS) {
    assert.equal(isPlanBlocked(call('memory', { op })), true, `plan 下 ${op} 必须拦截`);
  }

  // 其它工具不受影响:写盘仍拦,只读仍放,plan_update 这类不写项目的仍放行。
  assert.equal(isPlanBlocked(call('write_file', { path: 'a.ts' })), true);
  assert.equal(isPlanBlocked(call('read_file', { path: 'a.ts' })), false);
  assert.equal(isPlanBlocked(call('plan_update', { steps: [] })), false);

  // 参数坏掉时按「拦截」处理:宁可少给一个只读操作,也不能把写操作放进 plan。
  assert.equal(isPlanBlocked({ id: 'c', name: 'memory', arguments: '{oops' }), true);
  assert.equal(isPlanBlocked({ id: 'c', name: 'memory', arguments: '' }), true);
});

test('classifier 按 op 选编码器:search→memory,list→table,其余→status', () => {
  assert.equal(classify('memory', '', { op: 'search' }), 'memory');
  assert.equal(classify('memory', '', { op: 'list' }), 'table');
  for (const op of ['save', 'update', 'forget', 'neighbors', 'path', 'add', 'stats', 'orphans', 'resolve_orphan']) {
    assert.equal(classify('memory', '', { op }), 'status', `${op} 是单行状态输出`);
  }
  // 无参数(旧路径)按 status 兜底,不能抛错。
  assert.equal(classify('memory', '', null), 'status');
});

test('截断上限:只有 op=search 走 64000,其余走通用 32000', () => {
  const big = 'x'.repeat(MAX_MEMORY_RESULT + 2000);
  const searchCapped = capToolResultForHistory('memory', big, { op: 'search' });
  assert.ok(searchCapped.length > MAX_HISTORY_RESULT, 'search 的召回正文是长指令,不能被压到通用上限');
  assert.ok(searchCapped.length <= MAX_MEMORY_RESULT, '仍受 64000 硬上限约束');

  for (const op of ['list', 'save', 'neighbors', 'stats']) {
    assert.ok(
      capToolResultForHistory('memory', big, { op }).length <= MAX_HISTORY_RESULT,
      `${op} 的输出是短状态,走通用上限即可`,
    );
  }
  // 未传参数时退回通用上限(不默认放宽)。
  assert.ok(capToolResultForHistory('memory', big).length <= MAX_HISTORY_RESULT);
});

test(
  '九条 op 真的分派到对应子工具实现(端到端)',
  isolated(async () => {
    const run = async (op: string, extra: Record<string, unknown> = {}) =>
      String(await memoryTool.execute({ op, ...extra }, {} as never));

    assert.match(await run('save', { name: 'merge-e2e', summary: '合并端到端', body: '正文' }), /已保存|已存在/);

    const listed = await run('list');
    assert.match(listed, /merge-e2e/, 'list 必须真读到刚存的条目');

    const searched = await run('search', { query: 'merge-e2e' });
    assert.match(searched, /合并端到端/, 'search 必须返回正文');

    assert.ok((await run('add', { src: 'ent-a', relation: 'uses', dst: 'ent-b' })).length > 0);
    assert.match(await run('neighbors', { query: 'ent-a' }), /ent-b/, 'neighbors 必须读到刚写的边');
    assert.ok((await run('stats')).length > 0);
    // path/orphans 走图谱子工具的对应 action,不应落到「未知 action」。
    assert.doesNotMatch(await run('path', { src: 'ent-a', dst: 'ent-b' }), /未知 action/);
    assert.doesNotMatch(await run('orphans', {}), /未知 action/);

    assert.match(await run('update', { id: 'merge-e2e', summary: '改过' }), /已更新/);
    assert.match(await run('forget', { id: 'merge-e2e' }), /已归档|已遗忘|archived/i);

    // 图谱 op 不能把 action 字段透传成模型可见的 API 差异:op=neighbors 等价于旧 action=neighbors。
    const viaOp = await run('neighbors', { query: 'ent-a' });
    const viaAction = String(
      await memoryTool.execute({ op: 'neighbors', action: 'neighbors', query: 'ent-a' }, {} as never),
    );
    assert.equal(viaOp, viaAction, 'op 必须覆盖 action,结果与显式 action 一致');
  }),
);

test('plan 模式工具面:memory 按需加载且写盘工具剔除', async () => {
  const { refreshChatTools, chatTools, planChatTools } = await import('../../src/llm/index.js');
  refreshChatTools();
  const full = chatTools.map((t) => t.function.name);
  const plan = planChatTools.map((t) => t.function.name);
  // memory 属延迟层：默认不进 legacy chatTools，schema 由 search_tools 返回、defer_execute 执行。
  assert.ok(!full.includes('memory'), 'memory 默认不在工具面，需先 search_tools 再 defer_execute');
  assert.ok(!plan.includes('memory'));
  assert.ok(!plan.includes('write_file'));
  assert.ok(!plan.includes('run_command'));
  assert.ok(!plan.includes('sub-agent'));
});

test('builtinTools 里 memory 的能力来自 CAPABILITIES 表(静态缺省不得漂移)', () => {
  const entry = builtinTools.find((t) => t.name === 'memory');
  assert.ok(entry);
  assert.ok(entry.capabilities, 'memory 必须带静态能力声明(拿不到参数时用它)');
  assert.equal(entry.capabilities?.effect, 'write', '静态缺省必须保守');
  assert.equal(entry.capabilities?.concurrency, 'serial');
  // 三个动态钩子必须都实现,否则对应维度会退回静态判定并静默退化。
  assert.equal(typeof memoryTool.resolveRisk, 'function');
  assert.equal(typeof memoryTool.resolveCapabilities, 'function');
  assert.equal(typeof memoryTool.planAllowed, 'function');
});
