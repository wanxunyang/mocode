export type MediaKind = 'image' | 'video';

/** 两个媒体工具各自的开关键：MEDIA_IMAGE_ENABLED / MEDIA_VIDEO_ENABLED。 */
export function mediaEnabledKey(kind: MediaKind): string {
  return `MEDIA_${kind.toUpperCase()}_ENABLED`;
}

/**
 * 某类媒体工具的可用性：**开关显式 true 且配置完整**才算配置好，逐次发现与执行都重新判定。
 * 任一条件不满足，该工具就不进 search_tools / defer_execute 的工具面（两个工具各管各的）。
 * 不回退到对话模型的凭据。
 */
export function readMediaConfig(kind: MediaKind) {
  if (process.env[mediaEnabledKey(kind)] !== 'true') return null;
  const prefix = `MEDIA_${kind.toUpperCase()}_`;
  const baseURL = process.env[`${prefix}BASE_URL`]?.trim();
  const apiKey = process.env[`${prefix}API_KEY`]?.trim();
  const model = process.env[`${prefix}MODEL`]?.trim();
  if (!baseURL || !apiKey || !model) return null;
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    return null;
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    return null;
  const provider = kind === 'video' ? process.env.MEDIA_VIDEO_PROVIDER?.trim() : 'openai-compatible';
  if (!provider || (kind === 'video' && provider !== 'ark' && provider !== 'dashscope')) return null;
  return { baseURL: baseURL.replace(/\/+$/, ''), apiKey, model, provider };
}
