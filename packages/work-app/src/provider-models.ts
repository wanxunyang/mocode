/**
 * 「问一个端点要它支持的全部模型」——work-app 主进程侧的 `GET /models` 实现。
 *
 * 与 core 的 src/models/provider-models.ts 同语义（URL 拼接、认证头、翻页、错误分类、
 * 目录补齐），但独立成文件：work-app 不 import 仓库根的代码，打包只带 packages/work-app。
 * 改一边必须同步另一边，否则终端与桌面拉到的模型/窗口会不一致。
 *
 * 目录补齐用同一份快照 ~/.mocode/catalog.json（与 mocode 终端共用），
 * 匹配不到时给 128k 兜底并标 catalogKnown=false，由 UI 说明「目录未知」。
 */
import { readCatalogSnapshot } from './catalog.js';
import type { CatalogModelInfo, CatalogProviderInfo, CatalogSnapshotInfo } from './catalog.js';

export type ProviderProtocol = 'openai' | 'anthropic' | 'google';

export interface RemoteModelView {
  id: string;
  name?: string;
  contextWindow: number;
  maxTokens?: number;
  reasoning?: boolean;
  reasoningOptions?: Array<{ type: 'toggle' | 'effort' | 'budget_tokens'; values?: string[]; min?: number }>;
  toolCall?: boolean;
  attachment?: boolean;
  /** false = 本地目录没有这个模型，窗口/输出上限是按默认值填的。 */
  catalogKnown: boolean;
  releaseDate?: string;
}

export type ProviderModelsFailure = 'auth' | 'not-found' | 'timeout' | 'network' | 'unsupported' | 'bad-payload';

export type ProviderModelsResult =
  | { ok: true; models: RemoteModelView[] }
  | { ok: false; failure: ProviderModelsFailure; message: string; status?: number };

/** 与 core 的 FALLBACK_CONTEXT_WINDOW 一致。 */
const FALLBACK_CONTEXT_WINDOW = 128000;
const ANTHROPIC_VERSION = '2023-06-01';
const ANTHROPIC_PAGE_LIMIT = 1000;
/** 翻页保险丝：正常网关 1–3 页到底，超过就按异常处理。 */
const MAX_ANTHROPIC_PAGES = 20;
const DEFAULT_TIMEOUT_MS = 10_000;

function trimBase(baseURL: string): string {
  return (baseURL || '').trim().replace(/\/+$/, '');
}

export function modelsUrlFor(protocol: ProviderProtocol, baseURL: string, lastId?: string): string {
  const base = trimBase(baseURL);
  if (protocol === 'anthropic') {
    const root = /\/v1$/i.test(base) ? base : `${base}/v1`;
    const query = `limit=${ANTHROPIC_PAGE_LIMIT}${lastId ? `&after_id=${encodeURIComponent(lastId)}` : ''}`;
    return `${root}/models?${query}`;
  }
  return `${base}/models`;
}

export function modelsHeadersFor(protocol: ProviderProtocol, apiKey: string): Record<string, string> {
  if (protocol === 'anthropic') {
    return { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION, accept: 'application/json' };
  }
  return { authorization: `Bearer ${apiKey}`, accept: 'application/json' };
}

function hostOf(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let host = '';
  try {
    host = new URL(withScheme).host.toLowerCase();
  } catch {
    host = (trimmed.split('/')[0] ?? '').toLowerCase();
  }
  if (!host) return '';
  const parts = (host.split(':')[0] ?? '').split('.');
  while (parts.length > 2 && /^(www|api|platform|open|gateway)$/.test(parts[0]!)) parts.shift();
  return parts.join('.');
}

function catalogProviderFor(snapshot: CatalogSnapshotInfo | null, baseURL: string): CatalogProviderInfo | undefined {
  if (!snapshot) return undefined;
  const host = hostOf(baseURL);
  if (!host) return undefined;
  for (const provider of Object.values(snapshot.providers)) {
    const candidate = hostOf(provider.api ?? '');
    if (candidate && candidate === host) return provider;
  }
  const label = host.split('.').slice(-2, -1)[0] ?? host;
  return snapshot.providers[label] ?? snapshot.providers[host.split('.')[0] ?? ''];
}

/** 精确 id 优先；精确项缺窗口信息时退前缀相同且有数据的版本化条目。 */
function catalogModelFor(provider: CatalogProviderInfo | undefined, id: string): CatalogModelInfo | undefined {
  if (!provider) return undefined;
  const models = provider.models ?? {};
  const exact = models[id];
  if (exact?.limit?.context) return exact;
  const lower = id.toLowerCase();
  const prefixed = Object.keys(models).find((key) => {
    const k = key.toLowerCase();
    if (k === lower) return false;
    if (!models[key]?.limit?.context) return false;
    return lower.startsWith(k) || k.startsWith(lower);
  });
  return (prefixed ? models[prefixed] : undefined) ?? exact;
}

export function enrichRemoteModels(
  ids: Array<{ id: string; name?: string }>,
  baseURL: string,
  snapshot: CatalogSnapshotInfo | null,
): RemoteModelView[] {
  const catalogProvider = catalogProviderFor(snapshot, baseURL);
  const seen = new Set<string>();
  const out: RemoteModelView[] = [];
  for (const entry of ids) {
    const id = entry.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const model = catalogModelFor(catalogProvider, id);
    const contextWindow =
      typeof model?.limit?.context === 'number' && model.limit.context > 0
        ? Math.floor(model.limit.context)
        : FALLBACK_CONTEXT_WINDOW;
    const maxTokens =
      typeof model?.limit?.output === 'number' && model.limit.output > 0 ? Math.floor(model.limit.output) : undefined;
    out.push({
      id,
      ...(entry.name && entry.name !== id ? { name: entry.name } : {}),
      contextWindow,
      ...(maxTokens ? { maxTokens } : {}),
      ...(typeof model?.reasoning === 'boolean' ? { reasoning: model.reasoning } : {}),
      ...(model?.reasoning_options ? { reasoningOptions: model.reasoning_options } : {}),
      ...(typeof model?.tool_call === 'boolean' ? { toolCall: model.tool_call } : {}),
      ...(typeof model?.attachment === 'boolean' ? { attachment: model.attachment } : {}),
      ...(model?.release_date ? { releaseDate: model.release_date } : {}),
      catalogKnown: !!model,
    });
  }
  return out.sort((a, b) => {
    if (a.catalogKnown !== b.catalogKnown) return a.catalogKnown ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

function parseOpenaiPayload(body: unknown): Array<{ id: string; name?: string }> | null {
  const list = Array.isArray(body) ? body : (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(list)) return null;
  const out: Array<{ id: string; name?: string }> = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id : typeof item.name === 'string' ? item.name : '';
    if (!id) continue;
    const name =
      typeof item.display_name === 'string'
        ? item.display_name
        : typeof item.name === 'string' && item.name !== id
          ? item.name
          : undefined;
    out.push({ id, ...(name ? { name } : {}) });
  }
  return out;
}

function parseAnthropicPage(body: unknown): {
  items: Array<{ id: string; name?: string }>;
  hasMore: boolean;
  lastId?: string;
} | null {
  if (!body || typeof body !== 'object') return null;
  const page = body as Record<string, unknown>;
  if (!Array.isArray(page.data)) return null;
  const items: Array<{ id: string; name?: string }> = [];
  for (const raw of page.data) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== 'string' || !item.id) continue;
    const name = typeof item.display_name === 'string' && item.display_name ? item.display_name : undefined;
    items.push({ id: item.id, ...(name ? { name } : {}) });
  }
  const lastId = typeof page.last_id === 'string' && page.last_id ? page.last_id : undefined;
  return { items, hasMore: page.has_more === true && !!lastId, ...(lastId ? { lastId } : {}) };
}

function failureFor(status: number): ProviderModelsResult {
  if (status === 401 || status === 403) {
    return { ok: false, failure: 'auth', status, message: `认证失败 (HTTP ${status})：API key 无效或无权访问模型列表` };
  }
  if (status === 404) {
    return {
      ok: false,
      failure: 'not-found',
      status,
      message: '端点没有 /models (HTTP 404)：该网关不支持列出模型，请手动填写模型名',
    };
  }
  return { ok: false, failure: 'network', status, message: `请求失败 (HTTP ${status})` };
}

export interface FetchProviderModelsOptions {
  timeoutMs?: number;
  /** 注入快照（测试用）；undefined = 读 ~/.mocode/catalog.json。 */
  snapshot?: CatalogSnapshotInfo | null;
  fetchImpl?: typeof fetch;
}

/**
 * 拉取一个端点支持的全部模型。永不抛错：异常一律折成 `{ok:false, failure}`。
 *
 * 代理：Electron 主进程的 net/fetch 走系统代理设置，不像 core 的 undici 需要显式装
 * EnvHttpProxyAgent；这里直接用全局 fetch。
 */
export async function fetchProviderModels(
  endpoint: { protocol: ProviderProtocol; baseURL: string; apiKey: string },
  options: FetchProviderModelsOptions = {},
): Promise<ProviderModelsResult> {
  if (endpoint.protocol === 'google') {
    return {
      ok: false,
      failure: 'unsupported',
      message: 'Gemini 协议的模型列表走独立的生成接口，暂不支持一键拉取，请手动填写模型名',
    };
  }
  const base = trimBase(endpoint.baseURL);
  if (!base) return { ok: false, failure: 'network', message: 'baseURL 为空' };
  if (!endpoint.apiKey.trim()) return { ok: false, failure: 'auth', message: 'API key 为空' };

  const doFetch = options.fetchImpl ?? fetch;
  const collected: Array<{ id: string; name?: string }> = [];
  let lastId: string | undefined;
  const pages = endpoint.protocol === 'anthropic' ? MAX_ANTHROPIC_PAGES : 1;

  for (let page = 0; page < pages; page += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let res: Response;
    try {
      res = await doFetch(modelsUrlFor(endpoint.protocol, base, lastId), {
        headers: modelsHeadersFor(endpoint.protocol, endpoint.apiKey.trim()),
        signal: controller.signal,
      });
    } catch (error) {
      const aborted = (error as Error)?.name === 'AbortError';
      return {
        ok: false,
        failure: aborted ? 'timeout' : 'network',
        message: aborted
          ? `请求超时(${Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)}s)：检查网络/代理或端点地址`
          : `请求失败：${(error as Error)?.message ?? '未知错误'}`,
      };
    } finally {
      clearTimeout(timer);
    }

    if (res.status !== 200) return failureFor(res.status);

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { ok: false, failure: 'bad-payload', message: '响应不是合法 JSON' };
    }

    if (endpoint.protocol === 'anthropic') {
      const parsed = parseAnthropicPage(body);
      if (!parsed) return { ok: false, failure: 'bad-payload', message: 'Anthropic 响应缺少 data 数组' };
      collected.push(...parsed.items);
      if (!parsed.hasMore) break;
      lastId = parsed.lastId;
    } else {
      const parsed = parseOpenaiPayload(body);
      if (!parsed) return { ok: false, failure: 'bad-payload', message: '响应缺少 data 数组(期望 {data:[{id}]})' };
      collected.push(...parsed);
      break;
    }
  }

  if (collected.length === 0) {
    return { ok: false, failure: 'bad-payload', message: '端点返回了空模型列表' };
  }
  const snapshot = options.snapshot === undefined ? readCatalogSnapshot() : options.snapshot;
  return { ok: true, models: enrichRemoteModels(collected, base, snapshot) };
}