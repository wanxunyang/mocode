/**
 * 延迟工具层测试：search_tools（发现，返回 schema 进 tool_result）+ defer_execute（通用执行壳）。
 *
 * 关键约束：
 *  - 延迟工具不进 tools 数组 → 工具面稳定、前缀缓存不因激活而 miss；
 *  - search_tools 纯读幂等，重复调用结果一致；
 *  - defer_execute 按内层 schema 校验、拒绝嵌套/常驻/硬否决工具；
 *  - 权限目标解析 unwrap 到内层工具与参数。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeToolOutcome, defaultToolRuntime } from '../../src/tools/registry.js';
import '../../src/tools/builtins/index.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';
import { searchDeferredToolNames, DEFERRED_TOOL_NAMES } from '../../src/tools/tool-activation.js';
import { PLAN_DISABLED_TOOLS } from '../../src/tools/constants.js';
import { resolvePermissionTarget, resolveMutationTarget } from '../../src/agent/tool-helpers.js';
import { buildToolView, type ToolViewLabels } from '../../packages/work-app/src/renderer/tool-view.js';
import { summarizeToolCall } from '../../src/ui/render.js';

let root: string;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'mocode-deferred-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

async function inRoot<T>(fn: () => Promise<T>): Promise<T> {
  const prev = setSandboxRoot(root);
  try {
    return await fn();
  } finally {
    setSandboxRoot(prev);
  }
}

async function search(args: Record<string, unknown>) {
  return inRoot(() => executeToolOutcome('search_tools', JSON.stringify(args)));
}

async function defer(args: Record<string, unknown>) {
  return inRoot(() => executeToolOutcome('defer_execute', JSON.stringify(args)));
}

test('search_tools: 精确 tool_names 返回完整 schema 且幂等', async () => {
  const first = await search({ tool_names: ['browser'] });
  assert.equal(first.status, 'success', first.output);
  assert.ok(first.output.includes('## browser'), first.output);
  assert.ok(first.output.includes('"parameters"'), '必须返回完整 JSON Schema');
  assert.ok(first.output.includes('defer_execute'), '应提示用 defer_execute 执行');
  const second = await search({ tool_names: ['browser'] });
  assert.equal(second.output, first.output, '重复搜索结果必须一致（纯读幂等）');
});

test('search_tools: 中英文关键词模糊匹配 + 常驻/未知工具提示', async () => {
  const zh = await search({ queries: ['浏览器'] });
  assert.equal(zh.status, 'success', zh.output);
  assert.ok(zh.output.includes('## browser'), zh.output);
  assert.ok(
    DEFERRED_TOOL_NAMES.every((name) => typeof name === 'string'),
    '延迟工具列表必须可枚举',
  );
  assert.deepEqual(searchDeferredToolNames(['截图']).includes('screenshot'), true);

  const mixed = await search({ tool_names: ['read_file', 'no_such_tool'], queries: ['后台'] });
  assert.ok(mixed.output.includes('Already available in the tools array'), mixed.output);
  assert.ok(mixed.output.includes('Unknown deferred tools: no_such_tool'), mixed.output);
  assert.ok(mixed.output.includes('## dev_server'), mixed.output);
});

test('search_tools: top_k 截断模糊命中但精确 tool_names 不受影响', async () => {
  const truncated = await search({ queries: ['desktop'], top_k: 1 });
  assert.ok(truncated.output.includes('truncated to top_k=1'), truncated.output);
  const exact = await search({ tool_names: ['browser', 'computer', 'dev_server'], top_k: 1 });
  for (const name of ['browser', 'computer', 'dev_server']) {
    assert.ok(exact.output.includes(`## ${name}`), `精确查找不应被 top_k 截断: ${name}`);
  }
});

test('search_tools: 硬否决工具仍返回 schema 并标注 unavailable', async () => {
  const prev = process.env.MEMORY_ENABLED;
  process.env.MEMORY_ENABLED = 'false';
  try {
    const outcome = await search({ tool_names: ['memory'] });
    assert.equal(outcome.status, 'success', outcome.output);
    assert.ok(outcome.output.includes('## memory — unavailable'), outcome.output);
  } finally {
    if (prev === undefined) delete process.env.MEMORY_ENABLED;
    else process.env.MEMORY_ENABLED = prev;
  }
});

test('search_tools: 空参数报错', async () => {
  const outcome = await search({});
  assert.equal(outcome.status, 'error');
  assert.ok(outcome.output.includes('tool_names') && outcome.output.includes('queries'), outcome.output);
});

test('defer_execute: 校验内层参数后执行内层工具并透传结果', async () => {
  const outcome = await defer({
    tool: 'render_ui',
    arguments: { html: '<h1>deferred</h1>', title: 'deferred-demo' },
  });
  assert.equal(outcome.status, 'success', outcome.output);
  assert.ok(outcome.output.includes('.mocode/previews/'), outcome.output);
});

test('defer_execute: 内层 schema 校验失败时提示重新 search_tools', async () => {
  const outcome = await defer({ tool: 'render_ui', arguments: { title: 'missing-html' } });
  assert.equal(outcome.status, 'error');
  assert.equal(outcome.code, 'INVALID_ARGUMENTS');
  assert.ok(outcome.output.includes('search_tools'), outcome.output);
});

test('defer_execute: 拒绝嵌套、常驻工具与未知工具', async () => {
  const nested = await defer({ tool: 'defer_execute', arguments: {} });
  assert.equal(nested.status, 'error');
  assert.ok(nested.output.includes('defer_execute'), nested.output);

  const resident = await defer({ tool: 'read_file', arguments: { path: 'x' } });
  assert.equal(resident.status, 'error');
  assert.ok(resident.output.includes('常驻工具'), resident.output);

  const unknown = await defer({ tool: 'no_such_tool', arguments: {} });
  assert.equal(unknown.status, 'error');
  assert.ok(unknown.output.includes('search_tools'), unknown.output);
});

test('defer_execute: 硬否决工具被拒绝执行', async () => {
  const prev = process.env.MEMORY_ENABLED;
  process.env.MEMORY_ENABLED = 'false';
  try {
    const outcome = await defer({ tool: 'memory', arguments: { op: 'search', query: 'x' } });
    assert.equal(outcome.status, 'denied');
    assert.equal(outcome.code, 'TOOL_DISABLED');
  } finally {
    if (prev === undefined) delete process.env.MEMORY_ENABLED;
    else process.env.MEMORY_ENABLED = prev;
  }
});

test('plan 屏蔽:defer_execute 在 PLAN_DISABLED_TOOLS 内，search_tools 保留', () => {
  assert.ok(PLAN_DISABLED_TOOLS.has('defer_execute'));
  assert.ok(!PLAN_DISABLED_TOOLS.has('search_tools'));
});

test('权限目标解析:defer_execute 指向延迟工具时 unwrap 到内层工具与内层参数', () => {
  const call = {
    id: 'call-1',
    name: 'defer_execute',
    arguments: JSON.stringify({ tool: 'render_ui', arguments: { html: '<p>hi</p>', title: 't' } }),
  };
  const target = resolvePermissionTarget(call, JSON.parse(call.arguments), defaultToolRuntime);
  assert.equal(target.name, 'render_ui');
  assert.equal(target.tool?.name, 'render_ui');
  assert.equal(target.deferredUnwrap, true);
  assert.deepEqual(target.args, { html: '<p>hi</p>', title: 't' });
  assert.equal(target.valid, true);

  const mutation = resolveMutationTarget(call, JSON.parse(call.arguments), defaultToolRuntime);
  assert.equal(mutation.call.name, 'render_ui');

  const resident = {
    id: 'call-2',
    name: 'defer_execute',
    arguments: JSON.stringify({ tool: 'read_file', arguments: { path: 'a.ts' } }),
  };
  const outer = resolvePermissionTarget(resident, JSON.parse(resident.arguments), defaultToolRuntime);
  assert.equal(outer.name, 'defer_execute');
  assert.equal(outer.deferredUnwrap, false);
});

test('UI 视图:defer_execute 摘要与工具块按内层工具分派', () => {
  const args = JSON.stringify({
    tool: 'render_ui',
    arguments: { html: '<div class="x">hi</div>', title: '卡片' },
  });
  const summary = summarizeToolCall('defer_execute', args);
  assert.ok(summary.startsWith('render_ui · '), summary);

  const labels = {
    failed: '失败',
    denied: '未执行',
    aborted: '已中断',
    noOutput: '（无输出）',
    truncated: '已截断',
    lines: (n: number) => `${n} 行`,
    matches: (n: number) => `${n} 处匹配`,
    files: (n: number) => `${n} 个文件`,
    results: (n: number) => `${n} 条结果`,
    changedFiles: (n: number) => `${n} 个文件改动`,
    steps: (done: number, total: number) => `${done}/${total} 步`,
    moreLines: (n: number) => `还有 ${n} 行`,
    askOptions: (n: number) => `${n} 个选项`,
    askAnswered: '已回答',
    askCancelled: '已取消',
    askAnswer: '答复',
    uiPreview: '界面预览',
  } satisfies ToolViewLabels;
  const view = buildToolView(
    'defer_execute',
    args,
    '已生成 UI 预览「卡片」: .mocode/previews/ui-1.html (40 字符)。',
    {},
    labels,
  );
  assert.ok(view, 'defer_execute 应复用内层 render_ui 视图');
  assert.ok(view.html().includes('<iframe'), view.html());
});

test('code_review: deferred discovery, main-owner access and worker isolation', async () => {
  const { withToolReviewScope } = await import('../../src/tools/review-scope.js');
  const { withReviewOwner } = await import('../../src/host/background-review.js');
  const found = await search({ queries: ['联合审查'] });
  assert.match(found.output, /## code_review/);
  assert.match(found.output, /follow_up/);
  assert.ok(PLAN_DISABLED_TOOLS.has('code_review'));
  const query = () => defer({ tool: 'code_review', arguments: { action: 'list_repos' } });
  await withReviewOwner({ sessionId: 'session', turnId: 'turn', workspace: root }, async () => {
    for (const tool of ['sub-agent', 'run_skill', 'arena']) {
      const denied = await withToolReviewScope(tool, query);
      assert.equal(denied.status, 'denied', denied.output);
    }
    const result = await query();
    assert.equal(result.status, 'success', result.output);
    assert.ok(Array.isArray(JSON.parse(result.output).repositories));
    const invalid = await defer({ tool: 'code_review', arguments: { action: 'start', auto_fix: true } });
    assert.equal(invalid.code, 'INVALID_ARGUMENTS');
  });
});
