/**
 * /models 拉取（src/models/provider-models.ts）的纯函数与传输测试。
 * 一律注入 fetchImpl,不打真实端点。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  enrichRemoteModels,
  fetchProviderModels,
  modelsHeadersFor,
  modelsUrlFor,
  type ProviderFetchLike,
} from '../../src/models/provider-models.js';
import type { CatalogSnapshot } from '../../src/models/types.js';

function jsonResponse(status: number, body: unknown): Awaited<ReturnType<ProviderFetchLike>> {
  return {
    status,
    headers: { get: () => null },
    json: async () => body,
  };
}

const snapshot: CatalogSnapshot = {
  fetchedAt: '2026-01-01T00:00:00.000Z',
  providers: {
    acme: {
      id: 'acme',
      name: 'Acme',
      npm: '@ai-sdk/openai-compatible',
      api: 'https://gateway.acme.dev/v1',
      models: {
        'gpt-6-sol': {
          id: 'gpt-6-sol',
          reasoning: true,
          reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
          tool_call: true,
          limit: { context: 256000, output: 32000 },
          release_date: '2026-01-02',
        },
        'gpt-6-sol-2026-01-02': { id: 'gpt-6-sol-2026-01-02' },
      },
    },
  },
};

test('URL 与认证头:openai 走 {base}/models + Bearer', () => {
  assert.equal(modelsUrlFor('openai', 'https://x.dev/v1/'), 'https://x.dev/v1/models');
  assert.equal(modelsHeadersFor('openai', 'sk-1').authorization, 'Bearer sk-1');
});

test('URL 与认证头:anthropic 补 /v1、带量参与 x-api-key,已带 /v1 不重复', () => {
  assert.equal(
    modelsUrlFor('anthropic', 'https://api.anthropic.com'),
    'https://api.anthropic.com/v1/models?limit=1000',
  );
  assert.equal(
    modelsUrlFor('anthropic', 'https://api.anthropic.com/v1', 'msg_2'),
    'https://api.anthropic.com/v1/models?limit=1000&after_id=msg_2',
  );
  const headers = modelsHeadersFor('anthropic', 'k-1');
  assert.equal(headers['x-api-key'], 'k-1');
  assert.equal(headers['anthropic-version'], '2023-06-01');
  assert.equal(headers.authorization, undefined);
});

test('目录补齐:host 命中时取窗口/输出上限/思考方言,未知 id 给默认并标 catalogKnown=false', () => {
  const models = enrichRemoteModels(
    [{ id: 'gpt-6-sol' }, { id: 'gpt-6-sol-2026-01-02' }, { id: 'mystery-model' }],
    'https://gateway.acme.dev/v1',
    snapshot,
  );
  const sol = models.find((m) => m.id === 'gpt-6-sol')!;
  assert.equal(sol.contextWindow, 256000);
  assert.equal(sol.maxTokens, 32000);
  assert.equal(sol.reasoning, true);
  assert.deepEqual(sol.reasoningOptions, [{ type: 'effort', values: ['low', 'high'] }]);
  assert.equal(sol.catalogKnown, true);
  // 精确 id 缺失时退「目录 id 是端点 id 前缀」的版本化命名。
  assert.equal(models.find((m) => m.id === 'gpt-6-sol-2026-01-02')!.contextWindow, 256000);
  const unknown = models.find((m) => m.id === 'mystery-model')!;
  assert.equal(unknown.catalogKnown, false);
  assert.equal(unknown.contextWindow, 128000);
  assert.equal(unknown.maxTokens, undefined);
});

test('目录补齐:去重 + 已知条目排前', () => {
  const models = enrichRemoteModels(
    [{ id: 'mystery' }, { id: 'gpt-6-sol' }, { id: 'gpt-6-sol' }],
    'https://gateway.acme.dev/v1',
    snapshot,
  );
  assert.equal(models.length, 2);
  assert.equal(models[0]!.id, 'gpt-6-sol');
});

test('openai:解析 data[].id 与 display_name;认证失败归类为 auth', async () => {
  const okFetch: ProviderFetchLike = async () =>
    jsonResponse(200, {
      data: [{ id: 'a-model' }, { id: 'b-model', display_name: 'B 模型' }],
    });
  const ok = await fetchProviderModels(
    { protocol: 'openai', baseURL: 'https://x.dev/v1', apiKey: 'sk' },
    { fetchImpl: okFetch, snapshot, skipProxy: true },
  );
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.ok && ok.models.map((m) => m.id), ['a-model', 'b-model']);

  const denied = await fetchProviderModels(
    { protocol: 'openai', baseURL: 'https://x.dev/v1', apiKey: 'sk' },
    { fetchImpl: async () => jsonResponse(401, {}), snapshot, skipProxy: true },
  );
  assert.equal(denied.ok, false);
  assert.equal(!denied.ok && denied.failure, 'auth');
});

test('openai:裸数组响应也接受;缺 data 归 bad-payload;空列表给明确提示', async () => {
  const arrayShape = await fetchProviderModels(
    { protocol: 'openai', baseURL: 'https://x.dev/v1', apiKey: 'sk' },
    { fetchImpl: async () => jsonResponse(200, [{ id: 'only' }]), snapshot, skipProxy: true },
  );
  assert.equal(arrayShape.ok && arrayShape.models[0]!.id, 'only');

  const noData = await fetchProviderModels(
    { protocol: 'openai', baseURL: 'https://x.dev/v1', apiKey: 'sk' },
    { fetchImpl: async () => jsonResponse(200, { object: 'list' }), snapshot, skipProxy: true },
  );
  assert.equal(!noData.ok && noData.failure, 'bad-payload');

  const empty = await fetchProviderModels(
    { protocol: 'openai', baseURL: 'https://x.dev/v1', apiKey: 'sk' },
    { fetchImpl: async () => jsonResponse(200, { data: [] }), snapshot, skipProxy: true },
  );
  assert.equal(empty.ok, false);
  assert.match(!empty.ok ? empty.message : '', /空模型列表/);
});

test('anthropic:按 has_more/last_id 翻页,第二页 URL 带 after_id', async () => {
  const urls: string[] = [];
  const pagedFetch: ProviderFetchLike = async (url) => {
    urls.push(url);
    if (urls.length === 1) {
      return jsonResponse(200, {
        data: [{ id: 'claude-a', display_name: 'Claude A' }],
        has_more: true,
        last_id: 'claude-a',
      });
    }
    return jsonResponse(200, { data: [{ id: 'claude-b' }], has_more: false });
  };
  const result = await fetchProviderModels(
    { protocol: 'anthropic', baseURL: 'https://api.anthropic.com', apiKey: 'k' },
    { fetchImpl: pagedFetch, snapshot: { fetchedAt: '', providers: {} }, skipProxy: true },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.ok && result.models.map((m) => m.id), ['claude-a', 'claude-b']);
  assert.equal(urls.length, 2);
  assert.match(urls[1]!, /after_id=claude-a$/);
});

test('404 → not-found(网关不支持列模型);AbortError → timeout;网络异常 → network', async () => {
  const notFound = await fetchProviderModels(
    { protocol: 'openai', baseURL: 'https://x.dev/v1', apiKey: 'sk' },
    { fetchImpl: async () => jsonResponse(404, {}), snapshot, skipProxy: true },
  );
  assert.equal(!notFound.ok && notFound.failure, 'not-found');

  const timeout = await fetchProviderModels(
    { protocol: 'openai', baseURL: 'https://x.dev/v1', apiKey: 'sk' },
    {
      fetchImpl: async () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      },
      timeoutMs: 50,
      snapshot,
      skipProxy: true,
    },
  );
  assert.equal(!timeout.ok && timeout.failure, 'timeout');

  const network = await fetchProviderModels(
    { protocol: 'openai', baseURL: 'https://x.dev/v1', apiKey: 'sk' },
    {
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
      snapshot,
      skipProxy: true,
    },
  );
  assert.equal(!network.ok && network.failure, 'network');
});

test('前置校验:google 协议、空 baseURL、空 key 都不发请求', async () => {
  let called = 0;
  const counting: ProviderFetchLike = async () => {
    called += 1;
    return jsonResponse(200, { data: [{ id: 'x' }] });
  };
  const google = await fetchProviderModels(
    { protocol: 'google', baseURL: 'https://g/v1beta', apiKey: 'k' },
    { fetchImpl: counting, snapshot, skipProxy: true },
  );
  assert.equal(!google.ok && google.failure, 'unsupported');
  const noUrl = await fetchProviderModels(
    { protocol: 'openai', baseURL: '  ', apiKey: 'k' },
    { fetchImpl: counting, snapshot, skipProxy: true },
  );
  assert.equal(noUrl.ok, false);
  const noKey = await fetchProviderModels(
    { protocol: 'openai', baseURL: 'https://x.dev/v1', apiKey: '' },
    { fetchImpl: counting, snapshot, skipProxy: true },
  );
  assert.equal(!noKey.ok && noKey.failure, 'auth');
  assert.equal(called, 0);
});
