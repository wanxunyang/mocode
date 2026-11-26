/**
 * 「问一个端点要它支持的全部模型」—— `GET /models` 的最小实现。
 *
 * 为什么需要:预设一直是手工一个个填的,而绝大多数 OpenAI 兼容网关与 Anthropic
 * 都提供模型列表端点。有了 provider 这一层,「填完 URL + key → 一键拉出全部模型
 * → 按需添加」才成立。
 *
 * 两条协议:
 *   - openai 兼容:`GET {baseURL}/models`,`Authorization: Bearer <key>`,读 `data[].id`。
 *   - anthropic:`GET {baseURL}/v1/models?limit=1000`,`x-api-key` + `anthropic-version`,
 *     按 `has_more`/`last_id` 翻页。注意 anthropic 预设的 baseURL 不带 `/v1`
 *     (见 models/protocol.ts 的 ANTHROPIC_DEFAULT_BASE_URL),这里要自己补。
 *
 * 目录补齐:端点只给 id,不给上下文窗口/输出上限/思考能力。能拿到的部分从本地
 * models.dev 快照(与 /model catalog 共用 ~/.mocode/catalog.json)按 host + 模型 id
 * 匹配;匹配不到就给保守默认并标 `catalogKnown: false`,让 UI 说明「目录未知」,
 * 而不是编一个精确数字。
 *
 * 出站前必须 `await installEnvProxy()`:undici 的 fetch 默认不读 HTTP(S)_PROXY,
 * 未装代理时走本地代理的端点会直接超时或 401(国内使用场景很常见)。
 */
import { installEnvProxy } from '../llm/proxy.js';
import { readSnapshot } from './catalog.js';
import { FALLBACK_CONTEXT_WINDOW } from './map-preset.js';
import type { CatalogModel, CatalogProvider, CatalogReasoningOption, CatalogSnapshot } from './types.js';

/** 与 catalog.ts 的 FetchLike 同形状,便于测试注入。 */
export type ProviderFetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export const PROVIDER_MODELS_TIMEOUT_MS = 10_000;

/** 拉回来的一个模型(已按目录尽量补齐能力字段)。 */
export interface RemoteModel {
  /** 端点返回的 id,直接作为预设的 model 字段。 */
  id: string;
  /** 展示名(部分网关给 display_name/name),缺省用 id。 */
  name?: string;
  contextWindow: number;
  maxTokens?: number;
  reasoning?: boolean;
  /** 目录给出的思考控制方言(档位/开关),决定 UI 能开哪几档。 */
  reasoningOptions?: CatalogReasoningOption[];
  toolCall?: boolean;
  attachment?: boolean;
  /** false = 目录里没找到,能力字段是按默认值填的。 */
  catalogKnown: boolean;
  releaseDate?: string;
}

export interface ProviderEndpoint {
  protocol: 'openai' | 'anthropic' | 'google';
  baseURL: string;
  apiKey: string;
}

export type ProviderModelsFailure = 'auth' | 'not-found' | 'timeout' | 'network' | 'unsupported' | 'bad-payload';

export type ProviderModelsResult =
  | { ok: true; models: RemoteModel[] }
  | { ok: false; failure: ProviderModelsFailure; message: string; status?: number };

const ANTHROPIC_VERSION = '2023-06-01';
const ANTHROPIC_PAGE_LIMIT = 1000;
/** 翻页保险丝:正常网关 1–3 页就到底,超过 20 页按异常处理,避免死循环。 */
const MAX_ANTHROPIC_PAGES = 20;

/** 去掉末尾斜杠,便于拼路径。 */
function trimBase(baseURL: string): string {
  return (baseURL || '').trim().replace(/\/+$/, '');
}

/** 端点 URL:`/v1` 已在 baseURL 里时不再重复补。 */
export function modelsUrlFor(protocol: ProviderEndpoint['protocol'], baseURL: string, lastId?: string): string {
  const base = trimBase(baseURL);
  if (protocol === 'anthropic') {
    const root = /\/v1$/i.test(base) ? base : `${base}/v1`;
    const query = `limit=${ANTHROPIC_PAGE_LIMIT}${lastId ? `&after_id=${encodeURIComponent(lastId)}` : ''}`;
    return `${root}/models?${query}`;
  }
  return `${base}/models`;
}

/** 按协议给认证头。 */
export function modelsHeadersFor(protocol: ProviderEndpoint['protocol'], apiKey: string): Record<string, string> {
  if (protocol === 'anthropic') {
    return { 'x-api-key': apiKey, 'anthropic-version': ANTHROPIC_VERSION, accept: 'application/json' };
  }
  return { authorization: `Bearer ${apiKey}`, accept: 'application/json' };
}

/** host 归一化(与 config/providers.ts 的 providerHostOf 同规则,这里只用于对目录)。 */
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

/** 在快照里按 host 找目录 provider;再退一步按 id 前缀猜(如 `openrouter` 与 `openrouter-ai`)。 */
function catalogProviderFor(snapshot: CatalogSnapshot | null, baseURL: string): CatalogProvider | undefined {
  if (!snapshot) return undefined;
  const host = hostOf(baseURL);
  if (!host) return undefined;
  for (const provider of Object.values(snapshot.providers)) {
    const candidate = hostOf(provider.api ?? '');
    if (candidate && candidate === host) return provider;
  }
  // 官方端点通常不带 api 字段,只能按 host 里的主域名猜 provider id。
  const label = host.split('.').slice(-2, -1)[0] ?? host;
  const direct = snapshot.providers[label] ?? snapshot.providers[host.split('.')[0] ?? ''];
  return direct;
}

/** 目录里找模型:先精确 id;精确项缺窗口信息时(目录里常有只登记了名字的版本化条目),退「前缀相同」的那个有数据的条目。 */
function catalogModelFor(provider: CatalogProvider | undefined, id: string): CatalogModel | undefined {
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

/** 把端点返回的 id 列表按目录补齐成 RemoteModel。 */
export function enrichRemoteModels(
  ids: Array<{ id: string; name?: string }>,
  baseURL: string,
  snapshot: CatalogSnapshot | null = readSnapshot(),
): RemoteModel[] {
  const catalogProvider = catalogProviderFor(snapshot, baseURL);
  const seen = new Set<string>();
  const out: RemoteModel[] = [];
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
  // 目录已知的排前面(更可能是用户想要的),再按 id 字典序,保证每次结果稳定。
  return out.sort((a, b) => {
    if (a.catalogKnown !== b.catalogKnown) return a.catalogKnown ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

/** 解析 openai 兼容响应:`{data:[{id,...}]}`,个别网关直接给数组。 */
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

/** 解析 anthropic 响应:`{data:[{id,display_name}], has_more, last_id}`。 */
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

/** 把一次 HTTP 失败翻成人话,让调用方不必逐个判状态码。 */
function failureFor(status: number): ProviderModelsResult {
  if (status === 401 || status === 403) {
    return { ok: false, failure: 'auth', status, message: `认证失败 (HTTP ${status}):API key 无效或无权访问模型列表` };
  }
  if (status === 404) {
    return {
      ok: false,
      failure: 'not-found',
      status,
      message: '端点没有 /models(HTTP 404):该网关不支持列出模型,请手动填写模型名',
    };
  }
  return { ok: false, failure: 'network', status, message: `请求失败 (HTTP ${status})` };
}

export interface FetchProviderModelsOptions {
  fetchImpl?: ProviderFetchLike;
  timeoutMs?: number;
  /** 注入目录快照;缺省读 ~/.mocode/catalog.json。 */
  snapshot?: CatalogSnapshot | null;
  /** 跳过代理安装(测试用)。 */
  skipProxy?: boolean;
}

/**
 * 拉取一个端点支持的全部模型。永不抛错:任何异常都折成 `{ok:false, failure}`,
 * 命令层与 IPC 层都只需要判 ok。
 */
export async function fetchProviderModels(
  endpoint: ProviderEndpoint,
  options: FetchProviderModelsOptions = {},
): Promise<ProviderModelsResult> {
  if (endpoint.protocol === 'google') {
    return {
      ok: false,
      failure: 'unsupported',
      message: 'Gemini 协议的模型列表走独立的生成接口,暂不支持一键拉取,请手动填写模型名',
    };
  }
  const base = trimBase(endpoint.baseURL);
  if (!base) return { ok: false, failure: 'network', message: 'baseURL 为空' };
  if (!endpoint.apiKey.trim()) return { ok: false, failure: 'auth', message: 'API key 为空' };

  const fetchImpl = options.fetchImpl ?? (fetch as unknown as ProviderFetchLike);
  if (!options.skipProxy) {
    // 代理安装失败不影响直连场景,所以这里不 try/catch 也不阻断。
    await installEnvProxy();
  }

  const collected: Array<{ id: string; name?: string }> = [];
  let lastId: string | undefined;
  const pages = endpoint.protocol === 'anthropic' ? MAX_ANTHROPIC_PAGES : 1;

  for (let page = 0; page < pages; page += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? PROVIDER_MODELS_TIMEOUT_MS);
    let res: Awaited<ReturnType<ProviderFetchLike>>;
    try {
      res = await fetchImpl(modelsUrlFor(endpoint.protocol, base, lastId), {
        headers: modelsHeadersFor(endpoint.protocol, endpoint.apiKey.trim()),
        signal: controller.signal,
      });
    } catch (error) {
      const aborted = (error as Error)?.name === 'AbortError';
      return {
        ok: false,
        failure: aborted ? 'timeout' : 'network',
        message: aborted
          ? `请求超时(${Math.round((options.timeoutMs ?? PROVIDER_MODELS_TIMEOUT_MS) / 1000)}s):检查网络/代理或端点地址`
          : `请求失败:${(error as Error)?.message ?? '未知错误'}`,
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
  const snapshot = options.snapshot === undefined ? readSnapshot() : options.snapshot;
  return { ok: true, models: enrichRemoteModels(collected, base, snapshot) };
}
