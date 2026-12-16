type Kind = 'image' | 'video';
type Config = { baseURL: string; apiKey: string; model: string; provider: string };
type Result = { bytes?: Buffer; task_id?: string };
const MiB = 1024 * 1024;
const limits = { image: 24 * MiB, video: 128 * MiB };

// Never expose auth headers or arbitrary upstream bodies in errors; keep only the provider's
// structured code/message so a 404 like ModelNotOpen stays actionable instead of collapsing to a bare status.
async function errorMessage(response: Response): Promise<string> {
  const fallback = `Media provider HTTP ${response.status}`;
  if (!response.body) return fallback;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, 4096 - size);
      if (take > 0) {
        chunks.push(value.subarray(0, take));
        size += take;
      }
      if (size >= 4096) {
        await reader.cancel();
        break;
      }
    }
  } catch {
    /* ignore body read failures */
  } finally {
    reader.releaseLock();
  }
  let detail = '';
  try {
    const parsed = record(JSON.parse(Buffer.concat(chunks, size).toString('utf8')));
    const error = record(parsed.error);
    const code = String(parsed.code ?? error.code ?? '').trim();
    const message = String(parsed.message ?? error.message ?? '').trim();
    detail = [code, message].filter(Boolean).join(': ');
  } catch {
    /* not JSON */
  }
  if (!detail) return fallback;
  detail = detail.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 240);
  return `${fallback}: ${detail}`;
}

async function bounded(response: Response, max: number): Promise<Buffer> {
  if (!response.ok || Number(response.headers.get('content-length')) > max || !response.body) {
    const message = response.ok ? 'Empty or oversized media response' : await errorMessage(response);
    await response.body?.cancel().catch(() => {});
    throw new Error(message);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > max) {
        await reader.cancel();
        throw new Error('Oversized media response');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

// Never expose signed URLs, auth headers or arbitrary upstream bodies in errors.
async function request(url: URL, init: RequestInit, max: number): Promise<Buffer> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: 'error' });
  } catch {
    init.signal?.throwIfAborted();
    throw new Error('Media request failed; submission may already have been accepted. Do not automatically resubmit.');
  }
  return bounded(res, max);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/**
 * 视频协议按实际接口主机判定优先于设置里的下拉值：DashScope 的域名只认原生 /api/v1 协议，
 * 火山方舟的域名只认 Ark 协议，选错协议只会得到一条看不懂的 404。自定义中转站保留下拉值。
 */
function resolveVideoProvider(config: Config): 'ark' | 'dashscope' {
  const host = new URL(config.baseURL).hostname.toLowerCase();
  if (/^dashscope(?:-intl)?\.aliyuncs\.com$/.test(host)) return 'dashscope';
  if (/\.volces\.com$/.test(host)) return 'ark';
  if (config.provider === 'ark' || config.provider === 'dashscope') return config.provider;
  throw new Error('Unsupported video provider');
}
function parse(bytes: Buffer): Record<string, unknown> {
  try {
    return record(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw new Error('Invalid media provider response');
  }
}
function taskId(v: unknown): string {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(v)) throw new Error('Invalid video task ID');
  return v;
}
function check(bytes: Buffer, kind: Kind): Result {
  const valid =
    kind === 'image'
      ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      : bytes.toString('ascii', 4, 8) === 'ftyp';
  if (!valid) throw new Error('Unexpected generated media format');
  return { bytes };
}

export async function generateMedia(
  kind: Kind,
  config: Config,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Result> {
  signal.throwIfAborted();
  const base = new URL(config.baseURL);
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !(
      base.protocol === 'https:' ||
      (base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
    )
  )
    throw new Error('Invalid media API base URL (HTTPS or loopback required)');
  base.pathname = base.pathname.replace(/\/*$/, '/');
  const auth = { Authorization: `Bearer ${config.apiKey}` };
  const post = (route: string, body: unknown, max: number, extra: Record<string, string> = {}) =>
    request(
      new URL(route, base),
      {
        signal,
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json', ...extra },
        body: JSON.stringify(body),
      },
      max,
    );
  async function download(value: unknown): Promise<Result> {
    if (typeof value !== 'string') throw new Error('Media result URL missing');
    const url = new URL(value, base);
    // Same configured origin, or a known provider-owned HTTPS CDN. Never forward API credentials.
    if (
      url.username ||
      url.password ||
      (url.origin !== base.origin &&
        !(
          url.protocol === 'https:' &&
          !url.port &&
          /\.(?:aliyuncs\.com|volces\.com|volccdn\.com|blob\.core\.windows\.net|openai\.com)$/i.test(url.hostname)
        ))
    )
      throw new Error('Untrusted media download origin');
    return check(await request(url, { signal }, limits[kind]), kind);
  }
  if (kind === 'image') {
    const res = parse(
      await post(
        'images/generations',
        { model: config.model, prompt: args.prompt, n: 1, size: args.size },
        limits.image * 1.4,
      ),
    );
    const image = record(Array.isArray(res.data) ? res.data[0] : null);
    if (typeof image.b64_json === 'string') {
      if (image.b64_json.length > Math.ceil(limits.image / 3) * 4) throw new Error('Oversized image');
      return check(Buffer.from(image.b64_json, 'base64'), kind);
    }
    return download(image.url);
  }
  if (!['ark', 'dashscope'].includes(config.provider)) throw new Error('Unsupported video provider');
  const ark = resolveVideoProvider(config) === 'ark';
  if (!ark) {
    // DashScope 视频生成只在原生 /api/v1 下提供，OpenAI 兼容前缀（/compatible-mode/v1）没有该路由。
    base.pathname = base.pathname.replace(/\/compatible-mode(?:\/v1)?\/?$/i, '/api/v1/');
    if (base.pathname === '/') base.pathname = '/api/v1/';
  }
  const route = ark ? 'contents/generations/tasks' : 'services/aigc/video-generation/video-synthesis';
  if (args.task_id === undefined) {
    const body = ark
      ? {
          model: config.model,
          content: [
            { type: 'text', text: args.prompt },
            ...(args.image_data_url ? [{ type: 'image_url', image_url: { url: args.image_data_url } }] : []),
          ],
          duration: args.duration,
        }
      : {
          model: config.model,
          input: { prompt: args.prompt, img_url: args.image_data_url },
          parameters: { duration: args.duration },
        };
    const res = parse(await post(route, body, MiB, ark ? {} : { 'X-DashScope-Async': 'enable' }));
    // Return receipt immediately: cancellation or network failure during polling cannot lose a known job ID.
    return { task_id: taskId(ark ? res.id : record(res.output).task_id) };
  }
  const id = taskId(args.task_id);
  const res = parse(await request(new URL(`${ark ? route : 'tasks'}/${id}`, base), { signal, headers: auth }, MiB));
  const data = ark ? res : record(res.output);
  const state = String(ark ? res.status : data.task_status).toUpperCase();
  if (['RUNNING', 'QUEUED', 'PENDING', 'PROCESSING'].includes(state)) return { task_id: id };
  if (state !== 'SUCCEEDED') throw new Error(`Video task ${id} did not succeed; check its status with the provider`);
  return download(ark ? record(data.content).video_url : data.video_url);
}
