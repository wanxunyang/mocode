export function setMailEnabledEnv(value: string | undefined): void {
  if (value === undefined) delete process.env.MOCODE_MAIL_ENABLED;
  else process.env.MOCODE_MAIL_ENABLED = value;
}

export type MediaKind = 'image' | 'video';

export function mediaEnabledKey(kind: MediaKind): string {
  return `MEDIA_${kind.toUpperCase()}_ENABLED`;
}

/** 工具发现和执行时分别读取，不缓存配置。 */
export function readMediaEnv(kind: MediaKind) {
  if (process.env[mediaEnabledKey(kind)] !== 'true') return null;
  const prefix = `MEDIA_${kind.toUpperCase()}_`;
  return {
    baseURL: process.env[`${prefix}BASE_URL`]?.trim(),
    apiKey: process.env[`${prefix}API_KEY`]?.trim(),
    model: process.env[`${prefix}MODEL`]?.trim(),
    provider: kind === 'video' ? process.env.MEDIA_VIDEO_PROVIDER?.trim() : 'openai-compatible',
  };
}
