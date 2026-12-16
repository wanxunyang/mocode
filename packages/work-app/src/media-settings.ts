const kinds = ['image', 'video'] as const;
type Config = Record<string, string>;
const prefix = (kind: string) => `MEDIA_${kind.toUpperCase()}_`;

function origin(value: string): string | null {
  try {
    const url = new URL(value);
    return /^https?:\/\//i.test(value) && !url.username && !url.password && !/[?#\\\s]/u.test(value) ? url.origin : null;
  } catch { return null; }
}

export function mediaSettingsView(config: Config) {
  const item = (kind: string) => {
    const p = prefix(kind);
    const url = config[p + 'BASE_URL'] || '';
    return {
      enabled: config[p + 'ENABLED'] === 'true',
      baseURL: origin(url) ? url : '',
      model: config[p + 'MODEL'] || '',
      hasKey: !!config[p + 'API_KEY'],
    };
  };
  return {
    image: item('image'),
    video: item('video'),
    videoProvider: config.MEDIA_VIDEO_PROVIDER === 'dashscope' ? 'dashscope' : 'ark',
  };
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
// writeUserConfig stores unquoted dotenv values. Reject control characters, comment/quote delimiters and oversized inputs.
const field = (v: unknown): v is string => typeof v === 'string' && v.length <= 8192 && !/[\x00-\x1f\x7f#"'`]/u.test(v);

/**
 * 图片与视频各写各的开关（MEDIA_IMAGE_ENABLED / MEDIA_VIDEO_ENABLED）。
 * 类别没配齐时即使开关为 true 也不会进 Agent 工具面 —— 这里只负责存取，判定在 core。
 */
export function mediaSettingsPatch(
  raw: unknown,
  config: Config,
): { ok: true; patch: Record<string, string | null> } | { ok: false; error: 'invalid' | 'key' } {
  const invalid = { ok: false, error: 'invalid' } as const;
  if (!record(raw) || (raw.videoProvider !== 'ark' && raw.videoProvider !== 'dashscope')) return invalid;
  const patch: Record<string, string | null> = { MEDIA_VIDEO_PROVIDER: raw.videoProvider };
  for (const kind of kinds) {
    const row = raw[kind];
    if (!record(row) || typeof row.enabled !== 'boolean' || !field(row.baseURL) || !field(row.model) || !field(row.apiKey)) {
      return invalid;
    }
    const p = prefix(kind), url = row.baseURL.trim(), model = row.model.trim(), key = row.apiKey.trim();
    if (url && !origin(url)) return invalid;
    if (!url && (key || model)) return invalid;
    if (url && !key && config[p + 'API_KEY'] && origin(config[p + 'BASE_URL'] || '') !== origin(url)) return { ok: false, error: 'key' };
    patch[p + 'ENABLED'] = String(row.enabled);
    patch[p + 'BASE_URL'] = url || null;
    patch[p + 'MODEL'] = model || null;
    // Omit unchanged credentials from the patch. Clearing the whole row removes its credential too.
    if (key || !url) patch[p + 'API_KEY'] = key || null;
  }
  // 已下线的语音合成：清掉历史键，避免旧配置留在文件里。
  for (const key of ['MEDIA_SPEECH_ENABLED', 'MEDIA_SPEECH_BASE_URL', 'MEDIA_SPEECH_API_KEY', 'MEDIA_SPEECH_MODEL', 'MEDIA_SPEECH_VOICE', 'MEDIA_ENABLED']) {
    patch[key] = null;
  }
  return { ok: true, patch };
}
