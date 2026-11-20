/**
 * R7.4 URL 锚点的唯一消费者:`web_fetch`。
 *
 * URL 锚点在 R7.1 落地时就是**只记录不校验**(判定发生在同步召回热路径上,网络请求不能
 * 出现在那里),于是 `evaluateAnchor` 对它恒返 `unknown`。这意味着它唯一的出现时机只能
 * 是「真的联网读了那个页面」——也就是 `web_fetch`。没有这一步,一批 `kind:'url'` 锚点
 * 永远只是死数据:存下了「这条记忆说的是哪个页面」,却没有任何时机让它出现。
 *
 * 与 `read_file` 回注的三处刻意不同(都在 web-fetch.ts 的注释里),测试要钉住其中两条
 * 最容易写错的:不做 fresh 过滤(否则通道恒空)、回注放在 MAX_OUTPUT 截断之后(否则
 * 长页面会把它整段切掉,即「装了不亮」)。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveEntry, entriesAnchoredTo, __resetPendingRecallForTests } from '../../src/memory/store.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';
import { webFetchTool } from '../../src/tools/builtins/web-fetch.js';
import { MAX_OUTPUT } from '../../src/tools/constants.js';

function isolated(fn: () => Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'mocode-url-anchor-'));
    const homeDir = join(root, 'home');
    const projDir = join(root, 'proj');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    const home = process.env.HOME;
    const up = process.env.USERPROFILE;
    const cwd = process.cwd();
    const memEnv = process.env.MEMORY_ENABLED;
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.MEMORY_ENABLED = 'true';
    process.chdir(projDir);
    const prevRoot = setSandboxRoot(projDir);
    try {
      await fn();
    } finally {
      __resetPendingRecallForTests();
      setSandboxRoot(prevRoot);
      process.chdir(cwd);
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      if (up === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = up;
      if (memEnv === undefined) delete process.env.MEMORY_ENABLED;
      else process.env.MEMORY_ENABLED = memEnv;
      rmSync(root, { recursive: true, force: true });
    }
  };
}

async function withFetch<T>(body: string, fn: () => Promise<T>): Promise<T> {
  const saved = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = saved;
  }
}

function outputOf(r: string | { output?: string }): string {
  return typeof r === 'string' ? r : (r.output ?? '');
}

test(
  'entriesAnchoredTo: kind 选项让 file 与 url 同名路径互不串味',
  isolated(async () => {
    saveEntry({
      name: 'url-anchored-note',
      summary: '页面 https://example.com/x 的笔记',
      body: 'b',
      type: 'reference',
      scope: 'global',
      anchors: [{ kind: 'url', path: 'https://example.com/x' }],
    });
    // 缺省仍是 file —— R2 时代所有调用方语义不变。
    assert.equal(entriesAnchoredTo('https://example.com/x', { limit: 5 }).length, 0);
    assert.equal(entriesAnchoredTo('https://example.com/x', { limit: 5, kind: 'url' }).length, 1);
  }),
);

test(
  'web_fetch: 命中 URL 锚点时回注记忆,并明确「页面内容未校验」',
  isolated(async () => {
    saveEntry({
      name: 'stripe-idempotency-note',
      summary: 'Stripe 幂等键最长 255 字符',
      body: 'b',
      type: 'reference',
      scope: 'global',
      anchors: [{ kind: 'url', path: 'https://example.com/docs/idempotency' }],
    });
    const out = await withFetch('<html><body><main><p>real content</p></main></body></html>', async () =>
      outputOf(await webFetchTool.execute({ url: 'https://example.com/docs/idempotency' })),
    );
    assert.match(out, /real content/);
    assert.match(out, /## Memory anchored to this page/);
    assert.match(out, /stripe-idempotency-note/);
    assert.match(out, /NOT verified/, '必须说明页面内容未与笔记校验过');
  }),
);

test(
  'web_fetch: 尾斜杠/锚点片段变体也能命中同一页面(URL 归一是确定性行为)',
  isolated(async () => {
    saveEntry({
      name: 'trailing-slash-note',
      summary: '关于该页面的既有笔记',
      body: 'b',
      type: 'reference',
      scope: 'global',
      anchors: [{ kind: 'url', path: 'https://example.com/docs/page/' }],
    });
    const out = await withFetch('<html><body><p>x</p></body></html>', async () =>
      outputOf(await webFetchTool.execute({ url: 'https://example.com/docs/page#section-2' })),
    );
    assert.match(out, /trailing-slash-note/);
  }),
);

test(
  'web_fetch: 无关页面零注入(常态零噪音)',
  isolated(async () => {
    saveEntry({
      name: 'unrelated-note',
      summary: '另一个页面的笔记',
      body: 'b',
      type: 'reference',
      scope: 'global',
      anchors: [{ kind: 'url', path: 'https://other.example.com/x' }],
    });
    const out = await withFetch('<html><body><p>y</p></body></html>', async () =>
      outputOf(await webFetchTool.execute({ url: 'https://example.com/none' })),
    );
    assert.doesNotMatch(out, /Memory anchored/);
  }),
);

test(
  'web_fetch: 超长页面截断后回注仍在(R7.4 的「先截断后回注」)',
  isolated(async () => {
    saveEntry({
      name: 'long-page-note',
      summary: '长页面也有既有笔记',
      body: 'b',
      type: 'reference',
      scope: 'global',
      anchors: [{ kind: 'url', path: 'https://example.com/huge' }],
    });
    const huge = `<html><body><p>${'A'.repeat(MAX_OUTPUT + 5000)}</p></body></html>`;
    const out = await withFetch(huge, async () =>
      outputOf(await webFetchTool.execute({ url: 'https://example.com/huge' })),
    );
    assert.match(out, /已截断/, '前置:正文确实被截断');
    assert.match(out, /long-page-note/, '回注不能跟着正文一起被切掉');
  }),
);

test(
  'web_fetch: MEMORY_ENABLED=false 时零回注',
  isolated(async () => {
    saveEntry({
      name: 'disabled-note',
      summary: '关闭记忆时不该出现',
      body: 'b',
      type: 'reference',
      scope: 'global',
      anchors: [{ kind: 'url', path: 'https://example.com/off' }],
    });
    process.env.MEMORY_ENABLED = 'false';
    const out = await withFetch('<html><body><p>z</p></body></html>', async () =>
      outputOf(await webFetchTool.execute({ url: 'https://example.com/off' })),
    );
    assert.doesNotMatch(out, /disabled-note/);
  }),
);
