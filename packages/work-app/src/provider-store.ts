/**
 * 「提供商」这一层的 Node 侧纯读写。与 core 的 src/config/providers.ts 共用同一份磁盘契约：
 *   `~/.mocode/providers/<id>.json`
 *   { id, name, baseURL, protocol, apiKey, anthropicPromptCache, createdAt }
 *
 * 为什么两边各写一份而不是 import core：work-app 不依赖仓库根（tsconfig rootDir=src、
 * 打包只带 packages/work-app），跨包 import 会把整棵 core 拖进 Electron 产物。这里只保留
 * 主进程需要的那部分，**格式必须与 core 逐字对齐**，否则终端建的提供商在 work-app 里读不出来。
 *
 * 预设仍然完整冗余 baseURL/apiKey（见 core 的取舍说明），因此改提供商的端点或 key 后
 * 必须调用 syncPresetsToProvider 重写名下预设，否则切换模型会拿旧 key 去请求。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readWorkPreset, writeWorkPreset, type WorkPresetFile } from './model-config.js';

export type ProviderProtocol = 'openai' | 'anthropic' | 'google';

export interface ProviderRecord {
  id: string;
  name: string;
  baseURL: string;
  protocol: ProviderProtocol;
  apiKey: string;
  anthropicPromptCache: boolean;
  createdAt: string;
}

/** 渲染层要看的摘要（不含 apiKey 明文）。 */
export interface ProviderSummary {
  id: string;
  name: string;
  baseURL: string;
  /** 归一化 host，用于展示与同厂商归并。 */
  host: string;
  protocol: ProviderProtocol;
  anthropicPromptCache: boolean;
  /** 名下预设数。 */
  modelCount: number;
  /** 打码后的 key，仅供展示。 */
  apiKeyMasked: string;
}

export const PROVIDERS_DIR = path.join(os.homedir(), '.mocode', 'providers');

/** id 规则与 core 一致：小写字母开头，只允许 [a-z0-9-]，上限 32。 */
const PROVIDER_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

export function isValidProviderId(id: string): boolean {
  return PROVIDER_ID_RE.test(id);
}

function providerPathFor(id: string, dir: string): string {
  if (!isValidProviderId(id)) {
    throw new Error(`非法提供商 id: ${JSON.stringify(id)}(仅允许 [a-z][a-z0-9-]{0,31})`);
  }
  return path.join(dir, `${id}.json`);
}

/** 只露末 4 位；与 core 的 maskKey 同形态（长度不同处不影响识别）。 */
export function maskProviderKey(key: string): string {
  if (!key) return '';
  if (key.length <= 8) return '****';
  return `${'*'.repeat(Math.min(key.length - 4, 12))}${key.slice(-4)}`;
}

/** 归一化 host：剥协议、端口与 www./api./platform./open./gateway. 前缀（与 core 同规则）。 */
export function providerHostOf(raw: string): string {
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

/**
 * 写入侧的草稿。protocol 放宽成 string：表单/IPC 传进来的都是裸文本，
 * 归一化（含 gemini/vertex → google 别名）由 normalizeProvider 一处负责。
 */
export type ProviderDraft = Partial<Omit<ProviderRecord, 'id' | 'protocol'>> & {
  id: string;
  protocol?: string;
};

/** 规范化一条记录；字段非法时返回错误文案键（由主进程翻成用户文案）。 */
export function normalizeProvider(
  input: ProviderDraft,
  previous?: ProviderRecord | null,
): { ok: true; value: ProviderRecord } | { ok: false; message: string } {
  const id = String(input.id ?? '').trim();
  if (!isValidProviderId(id)) return { ok: false, message: 'providerForm.errorId' };
  const baseURL = String(input.baseURL ?? '').trim();
  if (!baseURL) return { ok: false, message: 'providerForm.errorBaseUrl' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(baseURL)) return { ok: false, message: 'providerForm.errorBaseUrl' };
  try { new URL(baseURL); } catch { return { ok: false, message: 'providerForm.errorBaseUrl' }; }
  const apiKey = String(input.apiKey ?? '').trim();
  if (!apiKey) return { ok: false, message: 'providerForm.errorApiKey' };
  const rawProtocol = String(input.protocol ?? 'openai').toLowerCase();
  const protocol: ProviderProtocol =
    rawProtocol === 'anthropic' ? 'anthropic' : rawProtocol === 'google' || rawProtocol === 'gemini' || rawProtocol === 'vertex' ? 'google' : 'openai';
  return {
    ok: true,
    value: {
      id,
      name: String(input.name ?? '').trim() || id,
      baseURL,
      protocol,
      apiKey,
      anthropicPromptCache: protocol === 'anthropic' && input.anthropicPromptCache !== false,
      createdAt: String(input.createdAt ?? previous?.createdAt ?? new Date().toISOString()),
    },
  };
}

/** 读单个提供商；不存在/损坏返回 null。 */
export function readProvider(id: string, dir: string = PROVIDERS_DIR): ProviderRecord | null {
  if (!isValidProviderId(id)) return null;
  let raw: string;
  try {
    raw = readFileSync(providerPathFor(id, dir), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as ProviderDraft;
    const normalized = normalizeProvider({ ...parsed, id }, null);
    return normalized.ok ? normalized.value : null;
  } catch {
    return null;
  }
}

/** 列出全部提供商（按 id 升序）；目录不存在返回空数组。 */
export function listProviders(dir: string = PROVIDERS_DIR): ProviderRecord[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: ProviderRecord[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const id = entry.slice(0, -'.json'.length);
    const provider = readProvider(id, dir);
    if (provider) out.push(provider);
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/** 写/覆盖（原子：tmp + rename）；createdAt 沿用磁盘旧值。 */
export function saveProvider(
  draft: ProviderDraft,
  dir: string = PROVIDERS_DIR,
): { ok: true; value: ProviderRecord } | { ok: false; message: string } {
  const normalized = normalizeProvider(draft, readProvider(draft.id, dir));
  if (!normalized.ok) return normalized;
  mkdirSync(dir, { recursive: true });
  const dest = providerPathFor(normalized.value.id, dir);
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(normalized.value, null, 2)}\n`, 'utf8');
    renameSync(tmp, dest);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* 已 rename */ }
    throw error;
  }
  return normalized;
}

/** 删除；不存在返回 false。不级联删预设。 */
export function deleteProvider(id: string, dir: string = PROVIDERS_DIR): boolean {
  if (!isValidProviderId(id)) return false;
  try {
    unlinkSync(providerPathFor(id, dir));
    return true;
  } catch {
    return false;
  }
}

/** 扫预设目录（只看 .json，且文件名合法）。 */
export function listPresetFiles(modelsDir: string): Array<{ name: string; preset: WorkPresetFile }> {
  let entries: string[];
  try {
    entries = readdirSync(modelsDir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const out: Array<{ name: string; preset: WorkPresetFile }> = [];
  for (const file of entries) {
    const name = file.slice(0, -'.json'.length);
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(name)) continue;
    const preset = readWorkPreset(path.join(modelsDir, file));
    if (preset) out.push({ name, preset });
  }
  return out;
}

/** 统计每个提供商名下的预设数。 */
export function countPresetsByProvider(modelsDir: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { preset } of listPresetFiles(modelsDir)) {
    if (!preset.providerId) continue;
    counts.set(preset.providerId, (counts.get(preset.providerId) ?? 0) + 1);
  }
  return counts;
}

/**
 * 把某个提供商名下的全部预设重写成它的端点/协议/key。返回改动数。
 * 改 provider 后必须调用：预设是冗余存储，不同步就会用旧 key。
 */
export function syncPresetsToProvider(provider: ProviderRecord, modelsDir: string): number {
  let changed = 0;
  for (const { name, preset } of listPresetFiles(modelsDir)) {
    if (preset.providerId !== provider.id) continue;
    if (
      preset.baseURL === provider.baseURL &&
      preset.provider === provider.protocol &&
      preset.apiKey === provider.apiKey &&
      preset.anthropicPromptCache === provider.anthropicPromptCache
    ) {
      continue;
    }
    writeWorkPreset(path.join(modelsDir, `${name}.json`), {
      ...preset,
      name,
      provider: provider.protocol,
      baseURL: provider.baseURL,
      apiKey: provider.apiKey,
      anthropicPromptCache: provider.anthropicPromptCache,
    });
    changed += 1;
  }
  return changed;
}

/** 渲染层摘要。 */
export function summarizeProvider(provider: ProviderRecord, modelCount: number): ProviderSummary {
  return {
    id: provider.id,
    name: provider.name,
    baseURL: provider.baseURL,
    host: providerHostOf(provider.baseURL),
    protocol: provider.protocol,
    anthropicPromptCache: provider.anthropicPromptCache,
    modelCount,
    apiKeyMasked: maskProviderKey(provider.apiKey),
  };
}

/** host → 合法 id 片段（`api.deepseek.com` → `deepseek-com`）。 */
function sanitizeIdFragment(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^[^a-z]+/, '');
  return cleaned.slice(0, 32).replace(/-+$/, '');
}

function uniqueProviderId(base: string, taken: Set<string>): string {
  const safe = base || 'provider';
  if (!taken.has(safe)) return safe;
  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${safe.slice(0, 32 - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${safe.slice(0, 20)}-${Date.now() % 100000}`;
}

export interface ProviderMigrationResult {
  created: ProviderSummary[];
  presetsUpdated: number;
  backupPath?: string;
}

/**
 * 一次性迁移：已有预设按「协议 + host」归并成提供商并盖上 providerId。
 *
 * 幂等判据是「已有 provider 文件」而不是「目录存在」——目录可能被别处先建出来。
 * 回写预设前把 models 目录整份备份到 `<models>.backup-<ts>`。
 */
export function migrateProvidersFromPresets(opts: {
  providersDir?: string;
  modelsDir: string;
  backup?: boolean;
}): ProviderMigrationResult | null {
  const providersDir = opts.providersDir ?? PROVIDERS_DIR;
  if (listProviders(providersDir).length > 0) return null;
  const presets = listPresetFiles(opts.modelsDir);
  if (presets.length === 0) return null;

  let backupPath: string | undefined;
  if (opts.backup !== false && existsSync(opts.modelsDir)) {
    backupPath = `${opts.modelsDir}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      cpSync(opts.modelsDir, backupPath, { recursive: true });
    } catch {
      backupPath = undefined;
    }
  }

  mkdirSync(providersDir, { recursive: true });
  const taken = new Set<string>();
  const byKey = new Map<string, ProviderRecord>();
  const created: ProviderRecord[] = [];

  const ensure = (
    protocol: ProviderProtocol,
    baseURL: string,
    apiKey: string,
    promptCache: boolean,
  ): ProviderRecord | null => {
    const host = providerHostOf(baseURL);
    if (!host) return null;
    const key = `${protocol}::${host}`;
    const existing = byKey.get(key);
    if (existing) return existing;
    const baseId = sanitizeIdFragment(host) || 'provider';
    const id = uniqueProviderId(protocol === 'openai' ? baseId : `${baseId}-${protocol}`.slice(0, 32), taken);
    taken.add(id);
    const result = saveProvider(
      { id, name: host, baseURL: baseURL.trim(), protocol, apiKey, anthropicPromptCache: promptCache },
      providersDir,
    );
    if (!result.ok) return null;
    byKey.set(key, result.value);
    created.push(result.value);
    return result.value;
  };

  let presetsUpdated = 0;
  for (const { name, preset } of presets) {
    if (preset.providerId) continue;
    const provider = ensure(preset.provider, preset.baseURL, preset.apiKey, preset.anthropicPromptCache);
    if (!provider) continue;
    // 只盖 providerId，不碰预设自带的 URL/key（同 host 可能有不同 key 或子路径）。
    writeWorkPreset(path.join(opts.modelsDir, `${name}.json`), { ...preset, name, providerId: provider.id });
    presetsUpdated += 1;
  }

  return {
    created: created.map((provider) => summarizeProvider(provider, 0)),
    presetsUpdated,
    ...(backupPath ? { backupPath } : {}),
  };
}