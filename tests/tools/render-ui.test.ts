import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeToolOutcome } from '../../src/tools/registry.js';
import '../../src/tools/builtins/index.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';
import { buildToolView, type ToolViewLabels } from '../../packages/work-app/src/renderer/tool-view.js';

let root: string;

before(() => {
  root = mkdtempSync(join(tmpdir(), 'mocode-render-ui-'));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

async function render(args: Record<string, unknown>) {
  const prev = setSandboxRoot(root);
  try {
    return await executeToolOutcome('render_ui', JSON.stringify(args));
  } finally {
    setSandboxRoot(prev);
  }
}

test('render_ui: 片段自动包成完整文档并写入 .mocode/previews/', async () => {
  const outcome = await render({ html: '<h1>Hello</h1>', title: '演示' });
  assert.equal(outcome.status, 'success', outcome.output);
  const match = /\.mocode\/previews\/[\w.-]+\.html/.exec(outcome.output);
  assert.ok(match, outcome.output);
  const content = readFileSync(join(root, match[0]), 'utf8');
  assert.ok(content.includes('<!doctype html>'));
  assert.ok(content.includes('<h1>Hello</h1>'));
  assert.deepEqual(outcome.changedFiles, [], '内部预览不作为项目 mutation 上报');
});

test('render_ui: 完整文档原样保留；空 html 拒绝', async () => {
  const doc = '<!doctype html><html><body><p>full</p></body></html>';
  const outcome = await render({ html: doc });
  assert.equal(outcome.status, 'success', outcome.output);
  const match = /\.mocode\/previews\/[\w.-]+\.html/.exec(outcome.output);
  assert.ok(match);
  assert.equal(readFileSync(join(root, match[0]), 'utf8'), doc);
  const empty = await render({ html: '   ' });
  assert.equal(empty.status, 'error');
  assert.equal(empty.code, 'INVALID_ARGUMENTS');
});

test('tool-view: render_ui 渲染 sandbox iframe，srcdoc 整串转义', () => {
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
  const html = '<div class="x" onclick="evil()">hi</div>';
  const view = buildToolView(
    'render_ui',
    JSON.stringify({ html, title: '卡片' }),
    '已生成 UI 预览「卡片」: .mocode/previews/ui-1.html (40 字符)。',
    {},
    labels,
  );
  assert.ok(view);
  const out = view.html();
  assert.ok(out.includes('sandbox="allow-scripts"'));
  assert.equal(out.includes('allow-same-origin'), false);
  assert.ok(out.includes('srcdoc="&lt;div class=&quot;x&quot;'), out);
  assert.ok(out.includes('data-file-path=".mocode/previews/ui-1.html"'));
});
