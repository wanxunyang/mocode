import { readMediaEnv, type MediaKind } from '../config/service-env.js';

export { mediaEnabledKey, type MediaKind } from '../config/service-env.js';

/**
 * 某类媒体工具的可用性：**开关显式 true 且配置完整**才算配置好，逐次发现与执行都重新判定。
 * 任一条件不满足，该工具就不进 search_tools / defer_execute 的工具面（两个工具各管各的）。
 * 不回退到对话模型的凭据。
 */
export function readMediaConfig(kind: MediaKind) {
  const env = readMediaEnv(kind);
  if (!env) return null;
  const { baseURL, apiKey, model, provider } = env;
  if (!baseURL || !apiKey || !model) return null;
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    return null;
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    return null;
  if (!provider || (kind === 'video' && provider !== 'ark' && provider !== 'dashscope')) return null;
  return { baseURL: baseURL.replace(/\/+$/, ''), apiKey, model, provider };
}
