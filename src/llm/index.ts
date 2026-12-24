import type OpenAI from 'openai';
import { config, getActiveModel } from '../config/index.js';
import { tools } from '../tools/registry.js';
import { getPlanDisabledTools, getProfileDisabledTools } from '../tools/constants.js';
import { imageSizeFromDataUrl } from '../attachments/image.js';
import { ThinkTagFilter } from './think-filter.js';
import { sanitizeToolSchemas } from './tool-schema.js';
import { prepareReasoningContent, sanitizeAssistantContent, sanitizeContentParts } from './message-shape.js';
import type { ChatMessage } from './message-shape.js';
import { isMarkedStreamInterrupted } from './stream-interrupt.js';
import { defaultAnthropicFetch, anthropicChatOnce } from './providers/anthropic.js';
import { vertexChatOnce } from './providers/vertex.js';
import { installEnvProxy } from './proxy.js';
import { registerModelProvider, getModelProvider, listModelProviders } from './provider.js';
import { effectiveReasoningEffort } from '../config/index.js';
import type {
  AnthropicFetchImpl,
  ChatClientState,
  ChatCreateImpl,
  ModelProviderRuntime,
  ModelRuntimeConfig,
} from './runtime.js';
import type { ReasoningEffort } from './reasoning.js';
import { resolveReasoningParams } from './reasoning.js';
import { getActivePresetName, readPreset } from '../config/presets.js';

export type { ReasoningEffort } from './reasoning.js';

/** 单次请求级覆盖(沿 transport → provider 透传)。 */
export interface LlmRequestOverrides {
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  reasoningEffort?: ReasoningEffort;
  /**
   * 本次调用的总尝试上限(含首次),夹到 [1, RETRY_MAX_ATTEMPTS],缺省 10。
   * 后台 fire-and-forget 任务(记忆反思)应传小值:交互式 10 次指数退避累计约 60s
   * (0+1+2+4+8+16+30s),恰好打满后台任务自带的 AbortSignal 超时——超时落在退避
   * sleep 里时只会报一个含义不明的 'AbortError: This operation was aborted'。
   */
  maxAttempts?: number;
  /**
   * 本次调用的输出上限(覆盖 config.maxTokens)。后台小请求(下一步问题推荐)必须硬截断,
   * 否则模型顺手写解释,几百 token 的输出白花在没人看的段落上。
   */
  maxTokens?: number;
}

export type {
  AnthropicFetchImpl,
  ChatClientState,
  ChatCreateImpl,
  ModelProviderRuntime,
  ModelRuntimeConfig,
} from './runtime.js';

// 强制关闭第三方调试日志泄漏:openai SDK 在 process.env.DEBUG === 'true' 时用裸
// console.log 把请求/响应直写 stdout,会污染 TUI 输入框(并泄露 headers/URL)。
// 仅拦截 'true' 这一开关值——保留 namespace 形式的 DEBUG(如 DEBUG=express:*) 调试能力。
// 必须在 OpenAI 客户端实例化之前执行,确保任何实例都不再触发 debug 输出。
if (process.env.DEBUG === 'true') {
  process.env.DEBUG = 'false';
}

/**
 * LLM 调用重试策略:
 *   可重试  →  429 (rate limit) / 5xx (server) / APIConnectionError / Node 网络错 (ETIMEDOUT 等)
 *   不重试  →  400 (bad request) / 401 (auth) / 其他 4xx / 用户中断 (AbortError / APIUserAbortError)
 *
 * 退避:指数 + ±20% jitter,首等 1s,翻倍,封顶 30s;若后端返回 Retry-After 头则优先按其值。
 *   例外:「连接类」错误(连接被掐断 / 建连层网络错)的首次重试不等待(见 computeRetryWaitMs):
 *   换条新连接几乎必成,白等 1s 只让用户干看「重试中」;第二次起照常退避。
 * 默认 10 次尝试(1 初始 + 9 重试),要调改 RETRY_MAX_ATTEMPTS。
 *
 * SDK 内置 maxRetries 默认 2(对所有 5xx+网络错重试),与本策略叠加会双重重试 5xx —— 显式置 0 让
 * 全部重试由 chat() 外层重试循环统一控,行为可预期。
 */
const RETRY_MAX_ATTEMPTS = 10;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30000;
const RETRY_JITTER = 0.2;

/**
 * 「流中途故障」(见 isStreamInterruptedError)单独的重试预算,不共享 HTTP 层的 10 次。
 * 这类错误绝大多数是推理后端瞬时故障,重试两次足够;若它其实是永久故障,10 次指数退避
 * (封顶 30s)会让用户干等近两分钟,代价远大于收益。
 */
const STREAM_RETRY_MAX_ATTEMPTS = 2;

/**
 * 流式响应里出现的推理模型自创 `think` 标签(DeepSeek R1 / Qwen3 / 部分自训模型):
 * 与 OpenAI 兼容协议的独立 `reasoning_content` 字段不同,这些模型把 thinking 直接嵌进 content
 * 字符串,期间不调 onText(spinner 持续转 ⠹ 思考中…),也不写入可见 content(history 不被思考段污染)。
 */

// ── openai SDK 懒加载 ────────────────────────────────────────────────────────
// openai 是千余文件的巨型 CJS 包,冷态(开机磁盘缓存冷)首次加载实测 3.8–6s,
// 是首帧 UI 最大瓶颈。静态 import 会在模块求值时把它整个拉进来。这里:
//   1) 模块顶层只保留类型,不加载包;
//   2) getOpenAI() 首次调用时动态 import(异步,不阻塞构造);
//   3) 首帧后由 src/startup/prewarm 在后台(Worker 冷编译 + 主线程热加载)提前就绪。
let openAIModulePromise: Promise<typeof import('openai')> | null = null;

/** 加载 openai 包(预热与首次实例化共用,全程只加载一次)。 */
function loadOpenAIModule(): Promise<typeof import('openai')> {
  if (!openAIModulePromise) {
    openAIModulePromise = import('openai');
  }
  return openAIModulePromise;
}

/** 首帧后后台预热:提前把 openai 包加载进内存,让首次真实请求零等待。幂等,失败静默。 */
export function prewarmLlm(): Promise<unknown> {
  return loadOpenAIModule();
}

function newOpenAIClient(mod: typeof import('openai'), runtimeConfig: ModelRuntimeConfig): OpenAI {
  return new mod.default({
    baseURL: runtimeConfig.baseURL,
    apiKey: runtimeConfig.apiKey,
    maxRetries: 0,
  });
}

export interface ChatClientOverrides {
  openAICreateImpl?: ChatCreateImpl;
  anthropicFetchImpl?: AnthropicFetchImpl;
}

/** Build mutable client state owned by one runtime; no module-global overrides are consulted. */
export function createChatClientState(
  runtimeConfig: ModelRuntimeConfig,
  overrides: ChatClientOverrides = {},
): ChatClientState {
  let cfg = runtimeConfig;
  let clientPromise: Promise<OpenAI> | null = null;
  return {
    getOpenAI() {
      if (!clientPromise) {
        // 代理(undici)同样懒装:百毫秒级依赖,且只影响真实出站请求。
        clientPromise = (async () => {
          await installEnvProxy();
          const mod = await loadOpenAIModule();
          return newOpenAIClient(mod, cfg);
        })();
      }
      return clientPromise;
    },
    resetOpenAI(nextConfig) {
      cfg = nextConfig;
      clientPromise = null;
    },
    openAICreateImpl: overrides.openAICreateImpl ?? null,
    anthropicFetchImpl: overrides.anthropicFetchImpl ?? fetch,
  };
}

/** Rebuild only the OpenAI SDK client while preserving runtime-local test/transport overrides. */
export function reconfigureChatClient(state: ChatClientState, runtimeConfig: ModelRuntimeConfig): void {
  state.resetOpenAI(runtimeConfig);
}

const defaultClientState = createChatClientState(config, { anthropicFetchImpl: defaultAnthropicFetch });
const defaultProviderRuntime: ModelProviderRuntime = {
  config,
  getModel: getActiveModel,
  clientState: defaultClientState,
};

/**
 * 首帧后后台预热默认客户端:在用户阅读 banner / 输入需求的时间窗里提前加载 openai 并实例化,
 * 让首次真实请求不必再付冷加载成本。fire-and-forget,任何失败静默(真实请求路径会自行重试/报错)。
 */
export function prewarmDefaultClient(): void {
  void defaultClientState.getOpenAI().catch(() => undefined);
}

/**
 * 运行时重建 OpenAI 客户端(/model 切换 baseURL/apiKey 后调)。
 * config.model 已在 chat() 每次读取(热切),但 client 的 baseURL/apiKey 是构造时固化的实例字段,
 * 改 config 后必须重建 client 才能让新 baseURL/apiKey 对后续请求生效。
 * 子 agent 复用本模块 chat(),故只此一处重建即全链路生效。
 */
export function reconfigureClient(): void {
  reconfigureChatClient(defaultClientState, config);
}

// ── 重试 helper(纯函数 + sleep,被 chat() 调用;亦可单测导入验证)──────

/** 可被 AbortSignal 取消的 sleep;signal 已 abort 时立即抛 AbortError。 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('This operation was aborted', 'AbortError'));
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    // onAbort 用 const:声明点即唯一赋值点。setTimeout 回调里的前向引用只在异步触发时求值,
    // 那时 onAbort 已初始化,不存在 TDZ。
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new DOMException('This operation was aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 判定一个 chat 失败是否值得重试。
 * 用户中断(signal.aborted / AbortError / APIUserAbortError)始终返回 false,避免退避中把中断吞了。
 * 4xx(除 429)全不重试 —— 这是客户端请求错,重试只会再错一次。
 */
export function isRetryableError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    name?: string;
    status?: number;
    code?: string;
    message?: string;
    constructor?: { name?: string };
  };
  // SDK 的 APIError 家族不设 this.name(见下),判类别一律用构造器名。
  const ctor = e.constructor?.name ?? '';
  if (e.name === 'AbortError' || e.name === 'APIUserAbortError' || ctor === 'APIUserAbortError') return false;
  // OpenAI SDK APIError 走 status 分支(覆盖 4xx/5xx/429)
  const status = e.status;
  if (typeof status === 'number') {
    if (status === 429) return true;
    if (status >= 500 && status < 600) return true;
    return false;
  }
  // 证书 / 协议层不匹配是**永久性**错误,重试只会白等满退避(10 次≈两分钟)。
  // 必须先于下面的宽兜底判定:fetch failed / cause 里的证书错文案都会被宽兜底捞走。
  if (
    causeChainFrames(err).some(
      (f) =>
        (!!f.code && FATAL_TRANSPORT_CODE.test(f.code)) || (!!f.message && FATAL_TRANSPORT_MESSAGE.test(f.message)),
    )
  )
    return false;
  // Node 网络错 errno:顶层没有就沿 cause 链找(undici 把 errno 藏在 cause 里)。
  if (causeChainFrames(err).some((f) => !!f.code && RETRYABLE_ERRNO.has(f.code))) return true;
  // OpenAI SDK 的网络错类(无 status)。必须用**构造器名**:SDK 的 APIError 家族只做
  // `super(message)`,从不设 this.name(`err.name` 恒为 'Error')—— 旧代码这里写
  // `e.name === 'APIConnectionError'` 是永不命中的死分支,于是建连失败(DNS / 连接被拒 /
  // TLS 握手 / 半路断流)一次即抛、整轮 run 直接终止(trace 里 model_end.code 只剩 'Error')。
  if (ctor === 'APIConnectionError' || ctor === 'APIConnectionTimeoutError') return true;
  // 兜底:文案。部分代理把错误折叠成普通 Error;SDK 的 APIConnectionError 默认文案就是
  // 'Connection error.'(负载里没有任何细节,`code` 也为 undefined,只能靠文案兜)。
  const msg = typeof e.message === 'string' ? e.message : '';
  if (/\btime(d|ed)?\s*out\b|ETIMEDOUT/i.test(msg)) return true;
  if (/^connection error\.?$/i.test(msg.trim()) || /\bfetch failed\b/i.test(msg)) return true;
  return false;
}

/**
 * 「传输/协议层的流中断」判据:连接被掐断、响应提前结束、cause 里藏着 errno。
 *
 * 实测(Node 22 + openai SDK + 服务端 destroy socket):HTTP 200 建连并已吐出 chunk 后
 * 连接被掐,抛的是 `Error: Premature close`(code `ERR_STREAM_PREMATURE_CLOSE`)——
 * 既不是 APIError 也没有 status,`isRetryableError` 一条都不命中。网关超时、NAT 回收、
 * 推理进程 OOM 被杀、k8s pod 重启都属于这一类,是线上最常见的「半路断流」。
 *
 * undici 还会把底层 errno 藏在 `cause` 里(`TypeError: fetch failed` → cause
 * `SocketError: other side closed` / `read ECONNRESET`),只看顶层必然漏,故沿 cause 链找。
 */
const STREAM_BREAK_CODES = new Set([
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_UNABLE_TO_PIPE',
  'ERR_HTTP2_STREAM_CANCEL',
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
]);

const STREAM_BREAK_MESSAGE =
  /premature close|other side closed|socket hang up|\bterminated\b|stream (?:closed|ended) (?:prematurely|unexpectedly)|\bunexpected eof\b|econnreset|econnaborted/i;

/**
 * 「连接层」可重试 errno。与 STREAM_BREAK_CODES 的区别:这些在**建连/发请求**阶段就失败
 * (DNS 解析、拒绝连接、路由不可达、连接超时),压根没有响应流可言,但处置一样 —— 重试。
 * 旧实现只在顶层 `err.code` 上查,而 undici 把 errno 埋在 cause 里,永远查不到。
 */
const RETRYABLE_ERRNO = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EPIPE',
  'ECONNABORTED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/** 证书 / TLS 协议不匹配:重试必然再错,判死以免白等退避。 */
const FATAL_TRANSPORT_CODE = /^(?:ERR_SSL|ERR_TLS|ERR_OSSL|UNABLE_TO_VERIFY|DEPTH_ZERO|SELF_SIGNED|CERT_|EPROTO)/;
const FATAL_TRANSPORT_MESSAGE = /certificate|self[- ]signed|\bEPROTO\b|wrong version number|unsupported protocol/i;

/**
 * 沿错误自身与 cause 链(≤3 层)收集每层的 code / message。
 *
 * 为什么必须看 cause:undici 把底层 errno 挂在 cause 上(`TypeError: fetch failed` →
 * cause `Error: read ECONNRESET`,code 在 cause 里),openai SDK 又把那次 fetch 失败再包一层
 * `APIConnectionError({ cause })`(`core.mjs` 的 catch 分支)。只看顶层 `err.code` / `err.message`
 * 永远是 undefined / 'Connection error.' —— 这正是这类故障长期无法被识别、无法重试的根因。
 */
function causeChainFrames(err: unknown): Array<{ code?: string; message?: string }> {
  const frames: Array<{ code?: string; message?: string }> = [];
  let cur: unknown = err;
  for (let depth = 0; depth <= 3; depth++) {
    if (!cur || typeof cur !== 'object') break;
    const e = cur as { code?: unknown; message?: unknown; cause?: unknown };
    frames.push({
      code: typeof e.code === 'string' ? e.code : undefined,
      message: typeof e.message === 'string' ? e.message : undefined,
    });
    cur = e.cause;
  }
  return frames;
}

/** 错误链(含 cause)上是否存在「连接被掐断」的信号。 */
function hasStreamBreakSignal(err: unknown): boolean {
  return causeChainFrames(err).some(
    (f) => (!!f.code && STREAM_BREAK_CODES.has(f.code)) || (!!f.message && STREAM_BREAK_MESSAGE.test(f.message)),
  );
}

/**
 * 判定「服务端在响应流中途报错 / 流被中途掐断」——HTTP 层已建连并开始流式返回(状态码 200),
 * 失败发生在流内部。两条命中路径:
 *
 * ① **SSE error chunk**:SDK 的两条流内抛错路径(node_modules/openai/streaming.mjs:41 / :57)
 *    都构造 `new APIError(undefined, data.error, …)`:status 为 undefined,code/message 取自
 *    负载,例如 DashScope 的 `ClientError` + `Backend buffer overflow.`。
 * ② **传输层断流**:见 hasStreamBreakSignal;或 provider 显式打了标记
 *    (`providers/anthropic.ts` 的 SSE `event: error`,由 markStreamInterrupted 标注)。
 *
 * 为什么要单独识别:isRetryableError 只认 status(429 / 5xx)、Node errno 白名单与 timeout 字样,
 * 这三类都不沾 → 被当成「不可重试的客户端请求错」一次即抛,整轮 run 直接终止。但它们的真实语义
 * 是「服务端/链路在生成到一半时挂了」,属瞬时故障,重试是正确处置(已实测同一会话更大 prompt 可成功)。
 *
 * 只认 APIError 本身,不认子类:APIConnectionError / APIConnectionTimeoutError 是**建连阶段**
 * 失败,归 isRetryableError 的构造器名分支(它有 10 次 HTTP 层预算,更合适);而 APIUserAbortError
 * 是用户中断,绝不能重试。
 * 判据用构造器名而非 instanceof:同进程若存在 openai 的多份模块实例(ESM/CJS 混载),
 * instanceof 会失配。
 *
 * 注意:这里只判定「类别」;能否真的重试还要看调用方的「本次尝试零产出」前提。
 */
export function isStreamInterruptedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: unknown; name?: string; constructor?: { name?: string } };
  if (e.name === 'AbortError' || e.name === 'APIUserAbortError') return false;
  if (isMarkedStreamInterrupted(err)) return true;
  // 有 HTTP 状态码 = 建连阶段失败,交由 isRetryableError 既有规则处理。
  if (typeof e.status === 'number') return false;
  if ((e.constructor?.name ?? '') === 'APIError') return true;
  return hasStreamBreakSignal(err);
}

/**
 * 判定一次失败是否是「请求上下文超长」(后端实测拒绝了我们的 prompt)。
 *
 * 与压力线(本地启发式估算)的区别:这是**实测**信号。估算对某些 provider 会系统性偏低
 * (CJK 分词、多模态、特殊 schema),压力线压不住时,后端这声 400 是唯一可信的兜底触发。
 * agent/core 捕获后强压一轮再重试一次(限一次,防循环)。
 *
 * 判定刻意保守:只在 status 明确(400/413/422)或 status 缺失(代理把错误折叠成普通
 * Error)时才认语义;5xx / 429 一律不算——那种重试压缩也救不回来。
 */
export function isContextLengthError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; code?: string; type?: string; message?: string };
  if (e.code === 'context_length_exceeded' || e.type === 'context_length_exceeded') return true;
  if (e.code === 'string_above_max_length') return true;
  if (typeof e.status === 'number' && e.status >= 500) return false;
  if (typeof e.status === 'number' && e.status !== 400 && e.status !== 413 && e.status !== 422) {
    return false;
  }
  // 413 是网关/代理对「请求体过大」的直白判决,不带 message 也认。
  if (e.status === 413) return true;
  const msg = typeof e.message === 'string' ? e.message.toLowerCase() : '';
  if (!msg) return false;
  const requestPayloadLimit =
    /(?:request|payload|body|history|conversation|input|prompt).{0,48}(?:exceed(?:s|ed|ing)?|too (?:large|long)|(?:is )?(?:over|above)|(?:size|length) limit|limit exceeded|larger than|maximum|max(?:imum)?)/.test(
      msg,
    ) ||
    /(?:exceed(?:s|ed|ing)?|too (?:large|long)|(?:is )?(?:over|above)|limit exceeded|maximum|max(?:imum)?).{0,48}(?:request|payload|body|history|conversation|input|prompt)/.test(
      msg,
    );
  return (
    /context[_ ]length|context window|maximum context|too many tokens|string_above_max_length/.test(msg) ||
    /(input|prompt|context|request).{0,20}too (long|large)|exceeds? the (model|maximum|context)/.test(msg) ||
    requestPayloadLimit ||
    /reduce the length|上下文(长度)?(超|过)|超出.*上下文|请求过长|长度超过|token 数?超过/.test(msg)
  );
}

/**
 * 把一次 chat 失败的原始错误消息归类为新手可引导的错误类别(纯展示层判定,不改控制流)。
 * 返回 null = 认不出的错误,展示层保留原始 provider 诊断(方便准确修复,不瞎猜)。
 * 供 repl 的错误出口翻译成中文引导(配 key / 切模型 / 压缩会话等)。
 */
export type ChatErrorKind = 'auth' | 'quota' | 'timeout' | 'network' | 'context' | 'server';

export function classifyChatError(msg: string): ChatErrorKind | null {
  const m = (msg || '').toLowerCase();
  if (!m) return null;
  // 上下文超长(复用 transport 层判定,提示 /compact)
  if (isContextLengthError({ message: msg })) return 'context';
  // 认证:401 / key 无效缺失
  if (
    /\b401\b|unauthorized|forbidden[^\n]*(?:api[ _-]?key|token)/.test(m) ||
    /(?:invalid|incorrect|missing|no|not[ _-]?(?:provided|configured|valid))[^\n]{0,24}api[ _-]?key/.test(m) ||
    /api[ _-]?key[^\n]{0,24}(?:invalid|incorrect|missing|not[ _-]?(?:provided|configured|valid))/.test(m) ||
    /无效的|未配置.{0,8}(?:key|密钥)|(?:密钥|令牌).{0,8}(?:无效|错误)/.test(msg)
  )
    return 'auth';
  // 限流 / 配额:429 / rate limit / quota / 余额不足
  if (
    /\b429\b|rate[ _-]?limit|insufficient[ _-]?(?:quota|balance|funds)|quota[ _-]?(?:exceeded|exhausted)/.test(m) ||
    /频率限制|使用量已超出|余额不足|配额(?:不足|已用完|超)/.test(msg)
  )
    return 'quota';
  // 超时 / 连接中断
  if (/\btime(?:d|ed)?[ _-]?out\b|etimedout|econnreset|socket hang up|econnaborted|请求超时/.test(m)) return 'timeout';
  // 网络 / DNS / baseURL 不通
  if (
    /\benotfound\b|\beconnrefused\b|\beai_again\b|getaddrinfo|fetch failed|network error|certificate/.test(m) ||
    /无法连接|网络(?:错误|异常|不可用)|域名解析/.test(msg)
  )
    return 'network';
  // 服务端在生成中途故障(流内报错,无 HTTP 状态码):推理后端崩溃 / 网关缓冲溢出等瞬时故障。
  // 已实测 DashScope compatible-mode 会回 `code=ClientError` + `message="Backend buffer overflow."`。
  // 走到这里说明重试预算已用尽(或已有半截输出不能重试),给「直接重发」的引导而非裸报错。
  if (
    /backend\s+buffer|buffer\s+overflow|engine\s+(?:crash|error|failed|aborted)|internal\s+server\s+error|server\s+(?:overloaded|busy|unavailable)/.test(
      m,
    ) ||
    /premature close|other side closed/.test(m) ||
    /后端.{0,10}(?:溢出|崩溃|异常)|服务(?:端|器)(?:内部)?(?:错误|异常|繁忙|不可用)/.test(msg)
  )
    return 'server';
  return null;
}

/** 从 OpenAI APIError.headers 解析 Retry-After(秒);不支持或缺失返回 undefined。封顶 RETRY_MAX_MS。 */
export function getRetryAfterMs(err: unknown): number | undefined {
  const headers = (err as { headers?: unknown } | undefined)?.headers;
  if (!headers) return undefined;
  let raw: string | null = null;
  if (typeof (headers as { get?: (k: string) => string | null }).get === 'function') {
    raw = (headers as { get: (k: string) => string | null }).get('retry-after');
  } else if (typeof headers === 'object') {
    raw = (headers as Record<string, string>)['retry-after'] ?? null;
  }
  if (!raw) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return Math.min(n * 1000, RETRY_MAX_MS);
}

/** 第 N 次失败后等多久(retryAfterMs 有就用它,否则指数;再加 ±RETRY_JITTER 抖动)。 */
export function computeBackoff(attempt: number, retryAfterMs?: number): number {
  const exp = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempt - 1));
  const base = retryAfterMs ?? exp;
  const lo = base * (1 - RETRY_JITTER);
  const hi = base * (1 + RETRY_JITTER);
  return Math.max(0, Math.round(lo + Math.random() * (hi - lo)));
}

/**
 * 「连接类」错误:连接被掐断 / 建连层网络错(errno 藏在 cause 链)/ SDK 建连失败包装 /
 * 折叠成文案的网络错。这类错误的共同点:**重发到一条新连接几乎必成** —— 池里的旧连接
 * 被代理掐死(keepalive 竞速)是最常见成因,第一次失败换条连接就好。
 * 判据全部复用 isRetryableError / hasStreamBreakSignal 已有的分类原语,不引入新词表。
 */
export function isConnectionClassError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { constructor?: { name?: string }; message?: string };
  const ctor = e.constructor?.name ?? '';
  if (ctor === 'APIConnectionError' || ctor === 'APIConnectionTimeoutError') return true;
  if (hasStreamBreakSignal(err)) return true;
  if (causeChainFrames(err).some((f) => !!f.code && RETRYABLE_ERRNO.has(f.code))) return true;
  const msg = typeof e.message === 'string' ? e.message : '';
  return /^connection error\.?$/i.test(msg.trim()) || /\bfetch failed\b/i.test(msg);
}

/**
 * 第 N 次失败后的实际等待毫秒。连接类错误的**首次**重试不等待(0ms):换条新连接几乎
 * 必成,白等 1s 只让用户干看「重试中」闪烁;第二次起照常指数退避(预算与封顶都不变)。
 * Retry-After 存在时优先尊重服务端指令 —— 429 限流与断流可能同源,立即重发只会火上浇油。
 */
export function computeRetryWaitMs(attempt: number, err: unknown, retryAfterMs?: number): number {
  if (attempt === 1 && retryAfterMs === undefined && isConnectionClassError(err)) return 0;
  return computeBackoff(attempt, retryAfterMs);
}

function logRetry(attempt: number, err: unknown, waitMs: number): void {
  const e = err as { status?: number; name?: string; message?: string };
  const tag = e.status ? `HTTP ${e.status}` : e.name || 'Error';
  const msg = e.message ?? '未知错误';
  // 走 console.error 而非 process.stderr.write:TUI active 时 layout.installConsoleGuard
  // 已把 console.* 劫持到 contentWrite(内容区),错误会落在 agent 输出区,不污染输入框;
  // 非 TTY(管道 / CI / 启动早期 TUI 未启)降级走原生 console.error → stderr,行为与改造前一致。
  // 不写前导 \n —— contentWrite 由续写位管位置,前置换行会留空行;结尾 \n 由劫持逻辑补。
  console.error(
    `[llm] 第 ${attempt}/${RETRY_MAX_ATTEMPTS} 次失败(${tag}: ${msg}),${(waitMs / 1000).toFixed(1)}s 后重试…`,
  );
}

/** 仅供单测用:覆盖 chat() 内部实际调用的 create 桩。生产代码不要碰。 */
export function __setChatCreateImpl(impl: ChatCreateImpl | null): void {
  defaultClientState.openAICreateImpl = impl;
}

export type { ChatMessage } from './message-shape.js';
export type ChatTool = OpenAI.Chat.Completions.ChatCompletionTool;

/** 仅 DeepSeek 官方端点要求 tools 请求回传 reasoning_content；代理与 DashScope 不套用。 */
function isOfficialDeepSeekEndpoint(baseURL: string): boolean {
  try {
    return /(?:^|\.)deepseek\.com$/i.test(new URL(baseURL).hostname);
  } catch {
    return false;
  }
}

/**
 * 本端点是否会把 history 里的 `reasoning_content` 真的发出去。
 *
 * 与 chat() 的 transport 消毒同一判据(见 prepareReasoningContent 的调用点)。
 * 估算必须与发送口径一致:代理端点(DashScope / speedbear 等)会把思考整段剥掉,
 * 仍按「计入」估算就等于凭空撑大占用 —— 实测某会话思考 473k token、真实请求只有 113k,
 * 结果 80% 压力线一直按虚高的数字触发,每批工具后都白跑一次摘要。
 *
 * 保守侧:tools 为空或 effort=off 时官方端点也不回传,这里仍按「会计入」估,
 * 只会略微高估(安全方向),不会低估到溢出。
 */
export function sendsReasoningContent(baseURL: string = config.baseURL): boolean {
  return isOfficialDeepSeekEndpoint(baseURL);
}

/**
 * 工具 schema 保持稳定数组引用，再在 MCP 发现或扩展变动后原地刷新；
 * 这样 chat()/预算模块的默认参数不会继续指向陈旧的顶层快照。
 */
export const chatTools: OpenAI.Chat.Completions.ChatCompletionTool[] = [];
export const planChatTools: OpenAI.Chat.Completions.ChatCompletionTool[] = [];

export function refreshChatTools(): void {
  // Legacy fallback for callers that do not pass toolsOverride. Official TUI/stdio build the
  // schema straight from the registry every step; keep this stable array for old embeddings and budgets.
  // MCP extensions are not part of the static profile map and remain visible on this compatibility path.
  const profileDisabled = getProfileDisabledTools();
  const visibleTools = tools.filter((tool) => !profileDisabled.has(tool.name));
  const next = visibleTools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.name,
      description: t.description,
      // 不同版本 SDK 的 FunctionParameters 宽严不一,用 any 兜底
      parameters: t.parameters as any,
    },
  }));
  chatTools.splice(0, chatTools.length, ...next);
  // MCP 协议没有可靠的副作用注解；plan 模式绝不暴露外部工具，保留只读探查保证。
  // 声明了 planAllowed 的合并工具(memory)保留在 plan schema 里:它自己按 op 拦写操作,
  // 直接按名字剔除会让 plan 模式下连记忆检索都不可用。
  const planDisabled = getPlanDisabledTools();
  const planVisible = next.filter((t) => {
    if (t.function.name.startsWith('mcp__')) return false;
    if (!planDisabled.has(t.function.name)) return true;
    const tool = tools.find((candidate) => candidate.name === t.function.name);
    return tool?.planAllowed !== undefined;
  });
  planChatTools.splice(0, planChatTools.length, ...planVisible);
}

// 不在模块顶层调用 refreshChatTools():llm → registry 的 import 在部分加载顺序下会
// 形成循环(registry → builtins → … → llm),顶层执行时 tools 尚未初始化(TDZ ReferenceError)。
// chatTools 初始为空数组;两个真实入口(repl 启动、stdio host 启动)都会显式刷新,
// 所有消费方(budget/compact/scheduler 默认参数、agent 装配)均在运行时求值,不受影响。

// ── 默认 provider 注册(2.0 步骤3)──────────────────────────────────────────────
// 把 chat() 原本的 config.provider if-else 分流变成注册表查找:openai 走 chatOnce,
// anthropic 走 anthropicChatOnce。chatOnce 是 hoisted 函数声明,模块顶层引用安全。
// 新增 provider 只需 registerModelProvider,不必改 chat()。
registerModelProvider({
  name: 'openai',
  chatOnce: (messages, handlers, signal, tools, runtime, overrides) =>
    chatOnce(messages, handlers, signal, tools, runtime, overrides),
});
registerModelProvider({
  name: 'anthropic',
  chatOnce: (messages, handlers, signal, tools, runtime, overrides) =>
    anthropicChatOnce(messages, handlers, signal, tools ?? chatTools, runtime, overrides),
});
registerModelProvider({ name: 'google', chatOnce: vertexChatOnce });

export interface ToolCallRef {
  id: string;
  name: string;
  arguments: string; // 原始 JSON 字符串
  /**
   * Gemini/Vertex 思考模型在 functionCall part 上返回的 thought signature。
   * 下一轮把该 functionCall 回灌时必须原样带回，否则 Vertex 报错：
   * "Function call is missing a thought_signature in functionCall parts"。
   * OpenAI/Anthropic 路径无此字段。
   */
  thoughtSignature?: string;
}

/** 一次 chat 调用返回的真实 token 用量(include_usage 时由后端给出)。 */
export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** prompt 中命中 cache 的 token 数(后端未报则为 0)。
   *  计费时这部分按折扣价(DeepSeek 命中 $0.014/M vs 未命中 $0.14/M,差 10×)或免费
   *  ——成本监控要从 promptTokens 中剔除,否则高估一个数量级。
   *  多 provider 字段名不一致,见 extractUsageExtras。 */
  cachedTokens: number;
  /** Anthropic 本次写入 prompt cache 的 token；其它 provider 缺省为 0/undefined。 */
  cacheCreationTokens?: number;
  /** completion 中"思考"消耗的 token(CoT 模型:OpenAI o1 / DeepSeek R1 / GLM-Z1)。
   *  仍按 completion 全价计费,但对调试 thinking 长度有用。 */
  reasoningTokens: number;
}

/**
 * 多 provider 兼容的 cache / reasoning 字段提取。
 * 不同后端报 cached 字段名差异巨大,这里按"最常见的几种"顺序 probe,
 * 首个合法非负数字即用(0 也算合法 —— cache miss 是合法状态,不是"无数据")。
 * 字段全缺 → 0,UI 不会显示任何额外标注(零行为变化)。
 *
 * 已实测 / 字段名已知:
 *   - OpenAI / Azure / 多数 OpenAI 兼容中转:
 *       prompt_tokens_details.cached_tokens
 *   - DeepSeek(含 R1):
 *       prompt_cache_hit_tokens(扁平,顶层)
 *   - Anthropic Claude:
 *       cache_read_input_tokens
 *   - Moonshot Kimi / GLM-4.6 / Qwen:同 OpenAI 标准
 *   - Ollama / 本地 vLLM / 其它:无 usage details → 0(零行为变化)
 *
 * reasoning 字段(CoT 模型):
 *   - OpenAI o1 / DeepSeek R1 / GLM-Z1:
 *       completion_tokens_details.reasoning_tokens
 *   - 其它(个别):reasoning_tokens(顶层)
 */
export function extractUsageExtras(usage: unknown): {
  cachedTokens: number;
  reasoningTokens: number;
} {
  if (!usage || typeof usage !== 'object') return { cachedTokens: 0, reasoningTokens: 0 };
  const u = usage as Record<string, unknown>;
  // cached probe 顺序:OpenAI 标准 → DeepSeek 扁平 → Anthropic → 杂项兜底
  const cachedCandidates: unknown[] = [
    readPath(u, ['prompt_tokens_details', 'cached_tokens']),
    u.prompt_cache_hit_tokens,
    u.cache_read_input_tokens,
    u.cached_tokens,
    u.prompt_tokens_cached,
  ];
  // reasoning probe 顺序:OpenAI 标准 → 扁平兜底
  const reasoningCandidates: unknown[] = [
    readPath(u, ['completion_tokens_details', 'reasoning_tokens']),
    u.reasoning_tokens,
  ];
  return {
    cachedTokens: firstNumber(cachedCandidates) ?? 0,
    reasoningTokens: firstNumber(reasoningCandidates) ?? 0,
  };
}

/** 从对象按路径读嵌套字段(每段都做 null/undefined 检查,任一断即返 undefined)。 */
function readPath(obj: Record<string, unknown>, path: string[]): unknown {
  let cur: unknown = obj;
  for (const k of path) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/** 从候选数组里取第一个合法非负有限数字(0 算合法 —— cache miss 不是"无数据")。
 * 顺序敏感:数组里前面的 provider 优先(如 OpenAI 标准报 0 时,不会 fallback 到 DeepSeek 字段)。 */
function firstNumber(arr: readonly unknown[]): number | undefined {
  for (const v of arr) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
  }
  return undefined;
}

export interface ChatResult {
  content: string | null;
  toolCalls: ToolCallRef[];
  /** OpenAI 兼容后端的完整思考内容；内存 camelCase，落盘/回传统一 reasoning_content。 */
  reasoningContent?: string;
  usage?: ChatUsage;
  /**
   * 归一化的停止原因,各 provider 映射到 OpenAI 词表:
   * 'length' = 输出撞 max_tokens 被截断(tool_call 参数此时通常是残缺 JSON)。
   * 缺失表示后端未提供或正常结束。供工具层把「INVALID_JSON」升级成可执行的截断恢复指引。
   */
  finishReason?: string;
}

export interface ChatRetryInfo {
  attempt: number;
  nextAttempt: number;
  waitMs: number;
  code: string;
}

/** 流式回调:文本增量 / 首个 tool_call 工具名 / 内部请求重试。 */
export interface StreamHandlers {
  /** 不可见的有效增量（思考、工具参数等）；空心跳和用量更新不计。 */
  onGenerationDelta?: () => void;
  onText?: (delta: string) => void;
  /** 首次得知某个 tool_call 的工具名时回调——模型开始生成工具调用参数(可能很长,如 write_file 大段内容),调用方可据此启「生成中」spinner,避免内容区干等。 */
  onToolCall?: (name: string) => void;
  /** Retry telemetry contains only a status/code, never provider error text or request data. */
  onRetry?: (info: ChatRetryInfo) => void;
  /** 流式实时用量(本请求累计),供调用方驱动底栏实时用量 chip;不提供则不做任何统计。
   *  每个带 delta 的 chunk 后回调一次:completionTokens 为估算值(含 think 段与 tool_call 参数)。
   *  末尾 usage chunk 到达时再回调一次:三个字段均为后端实测值(流式期间 prompt / cached 不可知)。 */
  onProgress?: (progress: {
    completionTokens: number;
    promptTokens?: number;
    cachedTokens?: number;
    /** Anthropic 本次创建缓存的输入 token；其它 provider 不上报。 */
    cacheCreationTokens?: number;
  }) => void;
}

function retryErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'RETRYABLE_ERROR';
  const value = error as { status?: number; code?: string; name?: string; constructor?: { name?: string } };
  if (typeof value.status === 'number') return `HTTP_${value.status}`;
  // 优先构造器名:SDK 的 APIError 家族 `err.name` 恒为 'Error'(无信息量),
  // 构造器名才区分得出是 APIConnectionError(建连失败)还是流内 APIError。
  return value.code ?? value.constructor?.name ?? value.name ?? 'RETRYABLE_ERROR';
}

/**
 * 流式调一次 LLM:增量回调文本,内部累加 tool_calls 片段。
 * tool_calls 跨 chunk 按 index 累加(id / name / arguments 拼接)。
 * include_usage 时末尾 chunk 携带 usage,先读再 continue(末尾 chunk 无 delta)。
 *
 * 包了一层重试:429/5xx/timeout/网络错按指数退避重试(RETRY_MAX_ATTEMPTS 次),400/401/用户中断立即抛。
 * 重试由 chat() 统一管,chatOnce() 只负责单次请求,职责单一便于单测。
 */
export type ChatTransport = (
  messages: ChatMessage[],
  handlers?: StreamHandlers,
  signal?: AbortSignal,
  toolsOverride?: readonly ChatTool[],
  overrides?: LlmRequestOverrides,
) => Promise<ChatResult>;

/** Bind chat dispatch, retries and built-in providers to one explicit runtime. */
export function createChatTransport(runtime: ModelProviderRuntime): ChatTransport {
  return (messages, handlers = {}, signal, toolsOverride, overrides) =>
    chatWithRuntime(runtime, messages, handlers, signal, toolsOverride, overrides);
}

export function chat(
  messages: ChatMessage[],
  handlers: StreamHandlers = {},
  signal?: AbortSignal,
  /** 覆盖默认工具 schema;plan 模式传 planChatTools(只读子集),缺省=全量 chatTools。 */
  toolsOverride?: readonly OpenAI.Chat.Completions.ChatCompletionTool[],
  overrides?: LlmRequestOverrides,
): Promise<ChatResult> {
  return chatWithRuntime(defaultProviderRuntime, messages, handlers, signal, toolsOverride, overrides);
}

class ModelIdleError extends Error {
  readonly code = 'MODEL_STREAM_IDLE';
  constructor(started: boolean) {
    super(started ? '模型响应中断：连续 30 秒无有效输出。' : '模型请求超时：90 秒内未收到有效输出。');
  }
}

// 只包单次模型请求。即使 SDK 忽略 abort 或把中断当作正常 EOF，也不能交付半截工具调用。
async function watchModelAttempt(
  run: (callbacks: StreamHandlers, signal: AbortSignal) => Promise<ChatResult>,
  handlers: StreamHandlers,
  parent?: AbortSignal,
): Promise<ChatResult> {
  const controller = new AbortController();
  let started = false;
  let closed = false;
  let rejectWait!: (error: Error) => void;
  const stopped = new Promise<never>((_, reject) => {
    rejectWait = reject;
  });
  const stop = (error: Error): void => {
    if (closed) return;
    closed = true;
    rejectWait(error);
    controller.abort();
  };
  const cancel = (): void => stop(new DOMException('This operation was aborted', 'AbortError'));
  const expire = (): void => stop(new ModelIdleError(started));
  let timer = setTimeout(expire, 90_000);
  const advance = (): void => {
    if (closed) return;
    started = true;
    clearTimeout(timer);
    timer = setTimeout(expire, 30_000);
  };
  parent?.addEventListener('abort', cancel, { once: true });
  try {
    const pending = run(
      {
        onGenerationDelta: advance,
        onText(text) {
          if (closed || !text) return;
          advance();
          handlers.onText?.(text);
        },
        onToolCall(name) {
          if (closed || !name) return;
          advance();
          handlers.onToolCall?.(name);
        },
        onProgress:
          handlers.onProgress &&
          ((usage) => {
            if (!closed) handlers.onProgress?.(usage);
          }),
        onRetry: (info) => {
          if (!closed) handlers.onRetry?.(info);
        },
      },
      controller.signal,
    );
    return await Promise.race([stopped, pending]);
  } finally {
    closed = true;
    clearTimeout(timer);
    parent?.removeEventListener('abort', cancel);
  }
}

async function chatWithRuntime(
  runtime: ModelProviderRuntime,
  messages: ChatMessage[],
  handlers: StreamHandlers,
  signal?: AbortSignal,
  toolsOverride?: readonly ChatTool[],
  overrides?: LlmRequestOverrides,
): Promise<ChatResult> {
  let lastErr: unknown;
  // 本次尝试是否已向调用方产出过内容(可见文本 / 工具名)。用于判断「流中途故障可否安全重试」:
  // 重试会从请求头重放,已流出并显示在内容区的半截文本会再写一遍(history 因异常未落,倒是不脏)。
  // 用包装 handler 而非改各 provider 内部,OpenAI / Anthropic 两条路径统一生效。
  let producedOutput = false;
  let displayed = '';
  let replayOffset = 0;
  let idleRetries = 0;
  const guardedHandlers: StreamHandlers = {
    ...handlers,
    onText: (text) => {
      producedOutput = true;
      // 重连从头生成，跨 chunk 跳过已显示的前缀；分叉时另起一段，不能拼成一句。
      if (replayOffset < displayed.length) {
        let i = 0;
        while (i < text.length && text[i] === displayed[replayOffset]) {
          i++;
          replayOffset++;
        }
        if (i === text.length) return;
        if (replayOffset < displayed.length) {
          displayed = displayed.slice(0, replayOffset);
          handlers.onText?.('\n\n');
        }
        text = text.slice(i);
      }
      displayed += text;
      replayOffset = displayed.length;
      handlers.onText?.(text);
    },
    onToolCall: (name) => {
      producedOutput = true;
      handlers.onToolCall?.(name);
    },
  };
  // 流中途故障用独立计数,避免与 HTTP 层共享 10 次预算(理由见 STREAM_RETRY_MAX_ATTEMPTS)。
  let streamRetries = 0;
  // 后台任务可收紧总尝试数(见 LlmRequestOverrides.maxAttempts);非法值回落到默认。
  const maxAttempts =
    overrides?.maxAttempts && Number.isFinite(overrides.maxAttempts)
      ? Math.min(RETRY_MAX_ATTEMPTS, Math.max(1, Math.floor(overrides.maxAttempts)))
      : RETRY_MAX_ATTEMPTS;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('This operation was aborted', 'AbortError');
    }
    producedOutput = false;
    replayOffset = 0;
    try {
      const providerName =
        runtime === defaultProviderRuntime && runtime.clientState.openAICreateImpl ? 'openai' : runtime.config.provider;
      const provider = getModelProvider(providerName);
      if (!provider) {
        // 未注册的 provider:给出可用名单,避免悄悄落到错误实现。
        throw new Error(
          `未知的 LLM provider "${runtime.config.provider}";已注册:${listModelProviders().join(', ') || '(空)'}`,
        );
      }
      return await watchModelAttempt(
        (callbacks, attemptSignal) =>
          provider.chatOnce(messages, callbacks, attemptSignal, toolsOverride, runtime, overrides),
        guardedHandlers,
        signal,
      );
    } catch (err) {
      lastErr = err;
      if (err instanceof ModelIdleError) {
        if (signal?.aborted || attempt >= maxAttempts || idleRetries >= 2) throw err;
        idleRetries++;
        if (handlers.onRetry)
          handlers.onRetry({ attempt: idleRetries, nextAttempt: attempt + 1, waitMs: 0, code: err.code });
        else logRetry(attempt, err, 0);
        continue;
      }
      // 流中途故障的额外可重试窗口:仅当本次尝试零产出(否则重试会重放半截文本)、用户没有中断、
      // 且未超它的独立预算。HTTP 层规则(isRetryableError)保持原样,两条判定取并集。
      // 用户中断必须显式排除:undici 在 abort 时也可能抛「连接被掐断」形态的错,只看错误本身会误判。
      const streamRetryable =
        !signal?.aborted &&
        isStreamInterruptedError(err) &&
        !producedOutput &&
        streamRetries < STREAM_RETRY_MAX_ATTEMPTS;
      if (attempt >= maxAttempts || (!isRetryableError(err, signal) && !streamRetryable)) {
        throw err;
      }
      if (streamRetryable) streamRetries++;
      const wait = computeRetryWaitMs(attempt, err, getRetryAfterMs(err));
      const retry = {
        attempt,
        nextAttempt: attempt + 1,
        waitMs: wait,
        code: retryErrorCode(err),
      };
      // 交给宿主的 onRetry 负责展示：TUI 可将其作为瞬时状态处理，不能再用 console
      // 追加到内容历史，否则重连成功后会留下过期的失败提示。没有宿主时保留 stderr 日志。
      if (handlers.onRetry) handlers.onRetry(retry);
      else logRetry(attempt, err, wait);
      // sleep 自己会在 signal abort 时抛 AbortError——透传,让 runAgentCore 的 catch 按中断处理。
      await sleep(wait, signal);
    }
  }
  // 循环要么 return 要么 throw,理论上走不到这里;写出来让 TS 控制流分析满意。
  throw lastErr;
}

/**
 * 发送前规范化多模态 image_url:去掉 `detail:"auto"`。
 *
 * `auto` 是 OpenAI 的合法枚举,但 MiniMax 等兼容后端只认 low/default/high,收到 auto 直接
 * 400(invalid image detail: auto, 2013)。省略该字段时各家都会用自己的默认值,是唯一
 * 在所有后端都安全的写法;显式 low/high 属通用取值,原样保留。
 *
 * 放在 transport 边界而非构造点:历史里可能已经存着旧版本(或续接会话 / 外部注入)写下的
 * `auto`,那种消息每轮都会被重发,只修构造点无法自愈。
 *
 * 无需改写时返回原数组引用 —— 图片消息含大段 base64,不能无条件深拷贝。
 */
export function normalizeImageDetail(messages: ChatMessage[]): ChatMessage[] {
  messages = sanitizeContentParts(messages);
  let changed = false;
  const next = messages.map((message) => {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) return message;
    let messageChanged = false;
    const parts = content.map((part) => {
      const image = (part as { type?: string; image_url?: { detail?: unknown } }).image_url;
      if ((part as { type?: string }).type !== 'image_url' || !image) return part;
      if (image.detail !== 'auto') return part;
      messageChanged = true;
      const { detail: _dropped, ...rest } = image;
      return { ...(part as object), image_url: rest };
    });
    if (!messageChanged) return message;
    changed = true;
    return { ...(message as object), content: parts } as ChatMessage;
  });
  return changed ? next : messages;
}

/** 单次流式 LLM 请求(无重试);chat() 的内部实现,可被 __setChatCreateImpl 注入桩以做单测。 */
async function chatOnce(
  messages: ChatMessage[],
  handlers: StreamHandlers,
  signal: AbortSignal | undefined,
  toolsOverride: readonly OpenAI.Chat.Completions.ChatCompletionTool[] | undefined,
  runtime: ModelProviderRuntime = defaultProviderRuntime,
  overrides?: LlmRequestOverrides,
): Promise<ChatResult> {
  // 防御:messages 必须至少含一条非空 user 消息,否则 OpenAI/Anthropic 都会 400。
  // compact force 分支曾把所有 user 丢进摘要 → 重建 history 无 user → 下一轮 400。
  // 在 transport 边界拦住所有类似回归(compact / 外部注入 / resume 损坏)。
  const hasNonEmptyUser = messages.some((m) => {
    if (m.role !== 'user') return false;
    const c = (m as { content?: unknown }).content;
    if (typeof c === 'string') return c.length > 0;
    if (Array.isArray(c))
      return c.some(
        (p) =>
          (p as { type?: string; text?: string }).type === 'text' && ((p as { text?: string }).text?.length ?? 0) > 0,
      );
    return false;
  });
  if (!hasNonEmptyUser) {
    throw new Error('messages must contain at least one non-empty user message');
  }
  // signal 透传给 SDK 第二参(RequestOptions);abort 后 for await 抛错,chat 不 catch,透传 runAgent 处理。
  // openAICreateImpl 的 body 类型故意宽成 Record(测试桩用),生产走 client 分支时由 OpenAI 自己的类型守门。
  const runtimeConfig = runtime.config;
  const runtimeClientState = runtime.clientState;
  const create: (
    body: Record<string, unknown>,
    opts: { signal?: AbortSignal } | undefined,
  ) => Promise<AsyncIterable<unknown>> = runtimeClientState.openAICreateImpl
    ? runtimeClientState.openAICreateImpl
    : async (body, opts) => {
        const client = await runtimeClientState.getOpenAI();
        return client.chat.completions.create(
          body as unknown as Parameters<typeof client.chat.completions.create>[0],
          opts as unknown as Parameters<typeof client.chat.completions.create>[1],
        ) as unknown as AsyncIterable<unknown>;
      };
  // transport 边界消毒:剔除部分后端(kimi-k3@dashscope 实测)整请求 400 拒绝的
  // uniqueItems 关键字。无需改写时返回原引用,前缀缓存逐字节稳定不受影响。
  let activeTools = sanitizeToolSchemas(toolsOverride ?? chatTools);
  if (
    runtime.getModel() === 'claude-opus-5-5' &&
    /^https:\/\/speedbear\.redbearai\.com(?::443)?(?:\/|$)/i.test(runtimeConfig.baseURL ?? '')
  ) {
    // SpeedBear 拒绝 edit_file 的顶层 anyOf；仅调整出站副本，保留本地执行校验。
    activeTools = activeTools.map((tool) => {
      if (tool.type !== 'function' || tool.function.name !== 'edit_file' || !tool.function.parameters?.anyOf)
        return tool;
      const parameters = { ...tool.function.parameters };
      delete parameters.anyOf;
      return { ...tool, function: { ...tool.function, parameters } };
    });
  }
  const effort = effectiveReasoningEffort(overrides?.reasoningEffort);
  // 实时读激活预设(#model-catalog M3):capabilities 只存在预设文件里,启动快照不反映切换。
  const activePreset = (() => {
    const n = getActivePresetName();
    return n ? readPreset(n) : null;
  })();
  const reasoningParams =
    effort === 'auto'
      ? {}
      : resolveReasoningParams(effort, {
          provider: runtimeConfig.provider,
          model: runtime.getModel(),
          maxTokens: runtimeConfig.maxTokens,
          baseURL: runtimeConfig.baseURL,
          // 仅当激活预设来自目录且对应当前模型时携带,否则走正则兜底。
          ...(activePreset && activePreset.catalogProvider && activePreset.model === runtime.getModel()
            ? {
                catalogProviderId: activePreset.catalogProvider,
                catalogReasoning: activePreset.capabilities ? activePreset.capabilities.reasoning : undefined,
                catalogReasoningOptions: activePreset.capabilities
                  ? activePreset.capabilities.reasoningOptions
                  : undefined,
              }
            : {}),
        });
  const stream = await create(
    {
      model: runtime.getModel(),
      ...(overrides?.jsonSchema
        ? { response_format: { type: 'json_schema', json_schema: { ...overrides.jsonSchema, strict: true } } }
        : {}),
      messages: prepareReasoningContent(
        sanitizeContentParts(sanitizeAssistantContent(normalizeImageDetail(messages))),
        // DeepSeek 官方 thinking 默认开启；带工具时必须回传完整历史思考，auto 也要保留。
        // DashScope 与其它 OpenAI 兼容端点不认这个扩展字段，统一剥离。
        activeTools.length > 0 && effort !== 'off' && isOfficialDeepSeekEndpoint(runtimeConfig.baseURL),
      ),
      stream: true,
      // 空工具表(如摘要请求)不发 tools 字段——部分网关拒绝空数组。
      ...(activeTools.length > 0
        ? {
            tools: activeTools,
            // 显式声明允许一次响应携带多个 tool_call(OpenAI 兼容协议标准字段)。
            // 不设置时依赖各家后端的默认值,某些第三方网关/模型在缺省时会退化为串行单步调用。
            parallel_tool_calls: true,
          }
        : {}),
      ...(overrides?.maxTokens
        ? { max_tokens: overrides.maxTokens }
        : runtimeConfig.maxTokens
          ? { max_tokens: runtimeConfig.maxTokens }
          : {}),
      ...(runtimeConfig.includeUsage ? { stream_options: { include_usage: true } } : {}),
      ...reasoningParams,
    },
    signal ? { signal } : undefined,
  );

  // content 内嵌 think 标签由独立增量状态机过滤。它只暂存“可能组成标签”的后缀，
  // 因而既能覆盖标签任意位置跨 chunk，也不会让普通正文固定延迟数个字符。
  let visibleContent = '';
  let reasoningContent = '';
  let consumedAny = false;
  const thinkFilter = new ThinkTagFilter();
  let usage: ChatUsage | undefined;
  // finish_reason 只在最后一个带 choice 的 chunk 出现;取最后一次非空值。
  // 'length' 意味着输出在 max_tokens 处被硬切断——长 tool_call 参数此时必为残缺 JSON,
  // 工具层据此把笼统的 INVALID_JSON 升级成截断恢复指引。
  let finishReason: string | undefined;
  const toolAcc = new Map<number, { id?: string; name: string; arguments: string }>();

  const emitVisible = (text: string): void => {
    if (!text) return;
    visibleContent += text;
    handlers.onText?.(text);
    consumedAny = true;
  };

  // 实时 completion 估算(onProgress 提供时才统计,零开销兜底):
  // 按 chunk 累加 CJK/other 字符数、汇总时才 ceil——逐片段 ceil 会把大量小 chunk 各向上
  // 取整造成严重过估。统计口径 = raw content(含 think 段)+ tool_call 参数,与后端真实
  // completion 计费范围一致(reasoning 也计费)。
  let liveCjk = 0;
  let liveOther = 0;
  const countLive = (text: string): void => {
    for (const ch of text) {
      const cp = ch.codePointAt(0) ?? 0;
      if (isCJK(cp)) liveCjk++;
      else liveOther++;
    }
  };
  const reportProgress = (): void => {
    handlers.onProgress?.({ completionTokens: Math.ceil(liveCjk + liveOther / 4) });
  };

  for await (const chunk of stream as AsyncIterable<{
    usage?: {
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      // 字段名因 provider 而异(cached_tokens / cache_read_input_tokens / ...),
      // 用 extractUsageExtras 容错读,这里类型放宽到 unknown 让 indexed access 不报错。
      [k: string]: unknown;
    };
    choices?: Array<{
      delta?: {
        content?: string | null;
        reasoning_content?: string | null;
        tool_calls?: Array<{
          index?: number;
          id?: string;
          function?: { name?: string; arguments?: string };
        }>;
      };
      finish_reason?: string | null;
    }>;
  }>) {
    // usage:末尾 chunk(choices 可能为空)在 include_usage 时携带;先读再 continue。
    if (chunk.usage) {
      const extras = extractUsageExtras(chunk.usage);
      usage = {
        promptTokens: chunk.usage.prompt_tokens,
        completionTokens: chunk.usage.completion_tokens,
        totalTokens: chunk.usage.total_tokens,
        cachedTokens: extras.cachedTokens,
        reasoningTokens: extras.reasoningTokens,
      };
      // 末尾 chunk 把实测 prompt / completion / cache 命中即时推给实时 chip(无 delta,下方 continue 不会再报)。
      handlers.onProgress?.({
        completionTokens: usage.completionTokens,
        promptTokens: usage.promptTokens,
        cachedTokens: usage.cachedTokens,
      });
    }
    const choice0 = chunk.choices?.[0];
    const delta = choice0?.delta;
    if (typeof choice0?.finish_reason === 'string' && choice0.finish_reason) {
      finishReason = choice0.finish_reason;
    }
    if (!delta) continue; // 末尾 usage-only chunk 等无 delta

    if (
      delta.reasoning_content ||
      delta.content ||
      delta.tool_calls?.some((tc) => tc.function?.name || tc.function?.arguments)
    ) {
      handlers.onGenerationDelta?.();
    }
    if (delta.reasoning_content) {
      reasoningContent += delta.reasoning_content;
      // reasoning_content 同样计费，但不作为可见正文或触发 onText。
      if (handlers.onProgress) countLive(delta.reasoning_content);
    }

    if (delta.content) {
      if (handlers.onProgress) countLive(delta.content);
      emitVisible(thinkFilter.push(delta.content));
    }

    if (delta.tool_calls) {
      // 不在这里 flush thinkFilter：其内部若有残留，只可能是 `<th` / `</thi` 一类
      // 潜在标签前缀。旧实现把这段在工具转折点强制送进 onText，正是 `k>` 等残片
      // 偶发混到工具摘要附近的来源。普通文本不会被状态机滞留。
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        let entry = toolAcc.get(idx);
        if (!entry) {
          entry = { name: '', arguments: '' };
          toolAcc.set(idx, entry);
        }
        if (tc.id) entry.id = tc.id;
        const fname = tc.function?.name;
        if (fname) {
          if (!entry.name) handlers.onToolCall?.(fname); // 首次得知工具名:通知调用方启生成中 spinner
          entry.name += fname;
        }
        if (tc.function?.arguments) {
          if (handlers.onProgress) countLive(tc.function.arguments);
          entry.arguments += tc.function.arguments;
        }
      }
    }

    // 流式实时用量:每个带 delta 的 chunk 后回调累计估算,驱动底栏实时 chip。
    if (handlers.onProgress) reportProgress();
  }

  // 流结束后只释放普通态下真实的文本尾；未闭合思考段继续丢弃。
  emitVisible(thinkFilter.finish());

  const toolCalls: ToolCallRef[] = [...toolAcc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, e]) => ({
      id: e.id ?? '',
      name: e.name,
      arguments: e.arguments,
    }));

  return {
    content: consumedAny ? visibleContent : null,
    toolCalls,
    ...(reasoningContent ? { reasoningContent } : {}),
    usage,
    finishReason,
  };
}

// ── token 估算(自包含,不依赖 ui / 外部 tokenizer)──────────────────────
// CJK 感知启发式:CJK 字符 ≈ 1 token,其余 ≈ 4 字符/token。
// 故意偏过估(安全侧):估算偏高 → 压缩触发偏早 → 不会溢出窗口。
// 真实 usage 由 chat() 的 include_usage 返回;此处仅作预检 / 兜底 / /context 显示。

/** 判断一个码点是否 CJK 表意 / 假名 / 韩文(按 1 token 计)。 */
function isCJK(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK 统一表意
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK 扩展 A
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK 兼容表意
    (cp >= 0x3040 && cp <= 0x30ff) || // 假名
    (cp >= 0xac00 && cp <= 0xd7a3) // 韩文音节
  );
}

/** 粗估一段文本的 token 数。CJK≈1/字,其余≈1/4字,向上取整。 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (isCJK(cp)) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 4);
}

/** 把任意消息内容(content 可能是 string | null | 多模态数组)拍平成字符串。 */
function contentToText(content: unknown): string {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}

/**
 * 解析不出尺寸时的兜底(OpenAI 低细节单图)。
 * 真实的视觉 token 是按**像素面积**计费的:Claude 口径 ≈ w*h/750,OpenAI 系按 512 tile 分块、
 * 同量级。按 85 估会把一张 1568×878 的截图(≈1835 token)低估 20 倍 —— 后果不是数字不好看,
 * 而是 80% 上下文压力线长期不触发,prompt 实际早已超出才 compact,表现为「模型突然抽风」。
 */
const IMAGE_TOKEN_FALLBACK = 85;
const TOKENS_PER_PIXEL = 1 / 750;

function imageTokens(dataUrl: unknown): number {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return IMAGE_TOKEN_FALLBACK;
  const size = imageSizeFromDataUrl(dataUrl);
  if (!size) return IMAGE_TOKEN_FALLBACK;
  return Math.max(IMAGE_TOKEN_FALLBACK, Math.round(size.width * size.height * TOKENS_PER_PIXEL));
}

/** 单个 content part 的 token:text part 走 estimateTokens,image_url part 按像素面积估。+2 结构开销。 */
function partTokens(part: unknown): number {
  if (!part || typeof part !== 'object') return 0;
  const p = part as { type?: string; text?: string; image_url?: unknown };
  if (p.type === 'text') return 2 + estimateTokens(p.text ?? '');
  if (p.type === 'image_url') {
    const iu = p.image_url as { url?: unknown } | string | undefined;
    const url =
      typeof iu === 'string'
        ? iu
        : typeof (iu as { url?: unknown })?.url === 'string'
          ? (iu as { url: string }).url
          : '';
    return 2 + imageTokens(url);
  }
  return 2;
}

/** 估算多模态 content 的 token(text parts + 固定每图 85);不把 base64 走 estimateTokens,避免 1MB 图算成 25 万 token。 */
export function contentTokens(content: unknown): number {
  if (content == null) return 0;
  if (typeof content === 'string') return estimateTokens(content);
  if (Array.isArray(content)) {
    let sum = 0;
    for (const p of content) sum += partTokens(p);
    return sum;
  }
  return estimateTokens(contentToText(content));
}

/** 单条消息的 token 估算缓存:命中键 = 该消息的「内容签名」(见 messageSignature)。 */
const messageTokensCache = new WeakMap<object, { sig: string; tokens: number }>();

/**
 * 消息内容签名:content 引用 + role + 有无 tool_calls。
 *
 * **为什么签名里用 content 的「长度」而不是内容本身**:签名要在每次估算时算,必须是 O(1)。
 * 用 `typeof content === 'string' ? content.length : -1` 兼顾 O(1) 与可判定性 ——
 * string 不可变,原地改写(`msg.content = ...`)必然换成另一个字符串对象、长度通常也变;
 * 长度相同而内容变了的情况(如 microcompact 截到同样长度)极少,且那种路径
 * (compact / age-aware)本身会先 markContextChanged 走全量重估(见 scheduler)。
 *
 * **为什么不直接用对象身份当键**(即 WeakMap<ChatMessage, number>):有 4 处代码会
 * **原地改写** message.content —— age-aware.ts:66、artifacts.ts:269(标 stale)、
 * compact.ts:590/597(微压缩)。对象身份不变但内容已变,身份缓存会返回旧值 →
 * token 低估 → 80% 压力线不触发 → prompt 实际已超窗口(llm/index.ts:1042-1044 注释
 * 描述过这个失败模式:「模型突然抽风」)。签名方案让这4 处自动安全,无需挂失效钩子。
 */
function messageSignature(m: ChatMessage): string {
  const c = (m as { content?: unknown }).content;
  const tcs = (m as { tool_calls?: unknown }).tool_calls;
  const reasoning = m.role === 'assistant' ? m.reasoning_content : undefined;
  return `${(m as { role?: string }).role ?? ''}|${typeof c === 'string' ? c.length : -1}|${tcs ? 1 : 0}|${reasoning?.length ?? 0}`;
}

/** 估算单条消息的 token 数:结构开销 + content + tool_calls 参数。内容签名命中则复用上次结果。
 *
 * `includeReasoning` 缺省按当前端点的真实发送口径(见 sendsReasoningContent):
 * 代理端点不发思考 → 不计;官方 DeepSeek 发 → 计。调用方只有在明确要对照另一种口径时才传。 */
export function messageTokens(m: ChatMessage, includeReasoning: boolean = sendsReasoningContent()): number {
  const key = m as object;
  const sig = `${messageSignature(m)}|${includeReasoning ? 'r1' : 'r0'}`;
  const hit = messageTokensCache.get(key);
  if (hit !== undefined && hit.sig === sig) return hit.tokens;
  const role = (m as { role?: string }).role;
  let structural = 4; // {role}\n{content}\n 框架基线
  if (role === 'system') structural = 3;
  else if (role === 'tool') structural = 6;
  let body = contentTokens((m as { content?: unknown }).content);
  if (includeReasoning && m.role === 'assistant' && m.reasoning_content) body += estimateTokens(m.reasoning_content);
  const tcs = (m as { tool_calls?: { function?: { arguments?: string } }[] }).tool_calls;
  if (tcs) {
    for (const tc of tcs) body += estimateTokens(tc?.function?.arguments ?? '');
  }
  const tokens = structural + body;
  messageTokensCache.set(key, { sig, tokens });
  return tokens;
}

/** 估算整段 messages 的 token 数(不含工具 schema,含 priming 常数)。 */
export function estimateMessagesTokens(messages: ChatMessage[], includeReasoning?: boolean): number {
  let sum = 3; // priming:每轮对话的基础开销
  for (const m of messages) sum += messageTokens(m, includeReasoning);
  return sum;
}

const schemaTokensCache = new WeakMap<object, number>();

/** 估算本次实际发送的工具 schema token；按工具数组实例缓存。 */
export function estimateToolSchemaTokens(activeTools: readonly ChatTool[] = chatTools): number {
  if (activeTools.length === 0) return 0;
  const key = activeTools as object;
  const cached = schemaTokensCache.get(key);
  if (cached !== undefined) return cached;
  const estimated = estimateTokens(JSON.stringify(activeTools)) + 16;
  schemaTokensCache.set(key, estimated);
  return estimated;
}

/** 把模型级校正系数统一应用到原始估算。 */
export function correctTokenEstimate(estimate: number, correction: number = 1): number {
  const safeCorrection = Number.isFinite(correction) ? Math.max(0.5, Math.min(2, correction)) : 1;
  return estimate > 0 ? Math.max(1, Math.ceil(estimate * safeCorrection)) : 0;
}

/** 估算一次完整请求的 prompt token（messages + 本次实际工具 schema）。 */
export function estimatePromptTokens(
  messages: ChatMessage[],
  activeTools: readonly ChatTool[] = chatTools,
  correction: number = 1,
  includeReasoning?: boolean,
): number {
  const raw = estimateMessagesTokens(messages, includeReasoning) + estimateToolSchemaTokens(activeTools);
  return correctTokenEstimate(raw, correction);
}
