/**
 * 「提供商」(provider)这一层命名配置的纯 I/O 叶子。
 *
 * 背景:预设(~/mocode/models/<name>.json)一直是唯一的事实源,每个预设自带
 * baseURL/apiKey,于是「同一家厂商的 10 个模型」要抄 10 份 URL 与 key。这里把
 * 「端点 + 凭据 + 协议」抽成独立实体,预设只多记一个 `providerId`。
 *
 * 存储:`~/.mocode/providers/<id>.json`,id 规则 `^[a-z][a-z0-9-]{0,31}$`
 * (小写字母开头,与「派生子凭据名」的习惯一致,也天然排除路径分隔符)。
 * per-file 而非单一 index.json:单文件 rename 即原子,并发写不同 provider 互不打架
 * ——与 presets.ts 同一套理由。
 *
 * **预设仍完整冗余 baseURL/apiKey**,不改成「只存 providerId、运行时二级查找」:
 * 后者要让 presets.parsePreset、终端 /model 全系列、work-app 的两套实现全部改走
 * 二级查找,而且 provider 文件一坏,名下预设全部失效。代价是改 provider 的
 * URL/key 时必须 `syncPresetsToProvider` 把名下预设重写一遍。
 *
 * 本模块不读 config 单例、不碰 process.env,可被脚本与测试直接 import。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listPresets, normalizePresetProvider, savePreset, type PresetProvider } from './presets.js';

/** 提供商目录:`~/.mocode/providers/`(按需创建)。 */
export const PROVIDERS_DIR = path.join(os.homedir(), '.mocode', 'providers');

/** id 规则:小写字母开头,只允许 [a-z0-9-],上限 32(与预设名同量级)。 */
const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** 一个提供商 = 一套端点 + 凭据 + 协议。 */
export interface ProviderRecord {
  id: string;
  /** 展示名;缺省回退 id。 */
  name: string;
  baseURL: string;
  /** 请求路径协议,与预设的 provider 字段同集合(openai/anthropic/google)。 */
  protocol: PresetProvider;
  apiKey: string;
  anthropicPromptCache: boolean;
  createdAt: string;
}

export function isValidProviderId(id: string): boolean {
  return ID_RE.test(id);
}

function providerPathFor(id: string, dir = PROVIDERS_DIR): string {
  if (!isValidProviderId(id)) {
    throw new Error(`非法提供商 id: ${JSON.stringify(id)}(仅允许 [a-z][a-z0-9-]{0,31})`);
  }
  return path.join(dir, `${id}.json`);
}

/** 规范化一条 provider 记录;字段缺失/非法时抛错(坏文件由 listProviders 跳过)。 */
export function normalizeProviderRecord(
  input: Partial<ProviderRecord> & { id?: unknown },
  fallbackId?: string,
): ProviderRecord {
  const id = typeof input.id === 'string' && input.id ? input.id : (fallbackId ?? '');
  if (!isValidProviderId(id)) {
    throw new Error(`提供商 id 非法: ${JSON.stringify(id)}`);
  }
  const baseURL = typeof input.baseURL === 'string' ? input.baseURL.trim() : '';
  if (!baseURL) throw new Error(`提供商 ${id}: baseURL 缺失`);
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(baseURL)) {
    throw new Error(`提供商 ${id}: baseURL 必须以 http(s):// 开头`);
  }
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (!apiKey) throw new Error(`提供商 ${id}: apiKey 缺失`);
  const protocol = normalizePresetProvider(input.protocol);
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : id;
  const createdAt = typeof input.createdAt === 'string' && input.createdAt ? input.createdAt : new Date().toISOString();
  return {
    id,
    name,
    baseURL,
    protocol,
    apiKey,
    // 与 presets.ts 同语义:只有 anthropic 协议且未显式关闭才为 true。
    anthropicPromptCache: protocol === 'anthropic' && input.anthropicPromptCache !== false,
    createdAt,
  };
}

/** 读单个提供商;不存在/损坏返回 null(供列表与可选切换场景)。 */
export function readProvider(id: string, dir = PROVIDERS_DIR): ProviderRecord | null {
  let raw: string;
  try {
    raw = fs.readFileSync(providerPathFor(id, dir), 'utf8');
  } catch {
    return null;
  }
  try {
    return normalizeProviderRecord(JSON.parse(raw) as Partial<ProviderRecord>, id);
  } catch {
    return null;
  }
}

/** 列出全部提供商(按 id 升序);目录不存在返回空数组。 */
export function listProviders(dir = PROVIDERS_DIR): ProviderRecord[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: ProviderRecord[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const id = entry.slice(0, -'.json'.length);
    if (!isValidProviderId(id)) continue;
    const provider = readProvider(id, dir);
    if (provider) out.push(provider);
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

/**
 * 写/覆盖一个提供商(原子:写 tmp 再 rename)。
 * createdAt 沿用磁盘上的旧值,避免编辑一次就「变年轻」。
 */
export function saveProvider(input: Partial<ProviderRecord> & { id: string }, dir = PROVIDERS_DIR): ProviderRecord {
  const previous = readProvider(input.id, dir);
  const record = normalizeProviderRecord({ ...input, createdAt: input.createdAt ?? previous?.createdAt }, input.id);
  fs.mkdirSync(dir, { recursive: true });
  const dest = providerPathFor(record.id, dir);
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, dest);
  return record;
}

/** 删除一个提供商;不存在返回 false。**不级联删预设**(删预设要用户显式确认)。 */
export function deleteProvider(id: string, dir = PROVIDERS_DIR): boolean {
  try {
    fs.unlinkSync(providerPathFor(id, dir));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/**
 * 归一化到用于归组/匹配的 host:剥协议、端口与 `www./api./platform./open./gateway.` 前缀。
 * 与 work-app 的 `providerHostOf`(packages/work-app/src/main.ts)保持一致 —— 两边
 * 各自持有一份实现(work-app 不 import core),改这里要同步改那边。
 */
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

/** 按「协议 + 端点 host」找已有的提供商;找不到返回 null。 */
export function findProviderForEndpoint(
  protocol: PresetProvider,
  baseURL: string,
  dir = PROVIDERS_DIR,
): ProviderRecord | null {
  const host = providerHostOf(baseURL);
  if (!host) return null;
  return listProviders(dir).find((p) => p.protocol === protocol && providerHostOf(p.baseURL) === host) ?? null;
}

/**
 * 把某个提供商下的全部预设(providerId 命中)重写成它的 baseURL/协议/缓存/key。
 * 返回改动的预设数。改 provider 的端点或 key 后必须调用,否则切模型时会拿旧 key。
 */
export function syncPresetsToProvider(provider: ProviderRecord, modelsDir?: string): number {
  let changed = 0;
  for (const preset of listPresets(modelsDir)) {
    if (preset.providerId !== provider.id) continue;
    if (
      preset.baseURL === provider.baseURL &&
      preset.provider === provider.protocol &&
      preset.apiKey === provider.apiKey &&
      preset.anthropicPromptCache === provider.anthropicPromptCache
    ) {
      continue;
    }
    savePreset(
      {
        ...preset,
        provider: provider.protocol,
        baseURL: provider.baseURL,
        apiKey: provider.apiKey,
        anthropicPromptCache: provider.anthropicPromptCache,
      },
      modelsDir,
    );
    changed += 1;
  }
  return changed;
}

/** host → 合法 id 片段(`api.deepseek.com` → `deepseek-com`)。 */
function sanitizeIdFragment(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^[^a-z]+/, '');
  return cleaned.slice(0, 32).replace(/-+$/, '');
}

/** 生成不重名的 id:冲突时加 -2/-3,始终不超过 32 字符。 */
function uniqueProviderId(base: string, taken: Set<string>): string {
  const safeBase = base || 'provider';
  if (!taken.has(safeBase)) return safeBase;
  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${safeBase.slice(0, 32 - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${safeBase.slice(0, 20)}-${Date.now() % 100000}`;
}

export interface ProviderMigrationResult {
  /** 新建的提供商。 */
  created: ProviderRecord[];
  /** 被盖上 providerId 的预设数。 */
  presetsUpdated: number;
  /** 备份目录(只有真的迁移了才存在)。 */
  backupPath?: string;
}

/**
 * 一次性迁移:把已有预设按「协议 + host」归并成提供商,并给预设盖上 providerId。
 *
 * 幂等:providers 目录已存在就直接返回 null 不做事 —— 迁移只在「第一次见到新版本」时发生,
 * 重复执行既不会产生 `acme-2`,也不会重复备份。
 */
export function migrateProvidersFromPresets(
  opts: {
    providersDir?: string;
    modelsDir?: string;
    /** 备份目标目录;传空串跳过备份(测试用)。 */
    backupPath?: string;
  } = {},
): ProviderMigrationResult | null {
  const providersDir = opts.providersDir ?? PROVIDERS_DIR;
  const modelsDir = opts.modelsDir;
  // 判据是「已经有过 provider 文件」而非「目录存在」:目录可能被别的流程(比如
  // 用户手动 mkdir)提前建出来,那时迁移还得照做。
  if (listProviders(providersDir).length > 0) return null;

  const presets = listPresets(modelsDir);
  if (presets.length === 0) return null;

  // 备份:用户可能已经手工整理过 models 目录,迁移会回写每个文件,留一份兜底。
  let backupPath: string | undefined = opts.backupPath;
  const sourceDir = modelsDir ?? path.join(os.homedir(), '.mocode', 'models');
  if (backupPath === undefined && fs.existsSync(sourceDir)) {
    backupPath = `${sourceDir}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      fs.cpSync(sourceDir, backupPath, { recursive: true });
    } catch {
      backupPath = undefined; // 备份失败不阻断迁移
    }
  } else if (backupPath === '') {
    backupPath = undefined;
  }

  fs.mkdirSync(providersDir, { recursive: true });
  const taken = new Set<string>();
  const byKey = new Map<string, ProviderRecord>();
  const created: ProviderRecord[] = [];

  const ensure = (
    protocol: PresetProvider,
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
    const record = saveProvider(
      {
        id,
        name: host,
        baseURL: baseURL.trim(),
        protocol,
        apiKey,
        anthropicPromptCache: promptCache,
      },
      providersDir,
    );
    byKey.set(key, record);
    created.push(record);
    return record;
  };

  let presetsUpdated = 0;
  for (const preset of presets) {
    if (preset.providerId) continue; // 已经有归属
    const provider = ensure(preset.provider, preset.baseURL, preset.apiKey, preset.anthropicPromptCache);
    if (!provider) continue;
    // 只盖 providerId,不碰 preset 自带的 URL/key:同一 host 下可能有不同 key 或不同
    // 子路径的预设,迁移阶段擅自统一会静默改掉用户能用的配置。
    savePreset({ ...preset, providerId: provider.id }, modelsDir);
    presetsUpdated += 1;
  }

  return { created, presetsUpdated, ...(backupPath ? { backupPath } : {}) };
}

/** 统计每个提供商名下的预设数(id → 数量);未归档的预设不计入。 */
export function countPresetsByProvider(modelsDir?: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const preset of listPresets(modelsDir)) {
    if (!preset.providerId) continue;
    counts.set(preset.providerId, (counts.get(preset.providerId) ?? 0) + 1);
  }
  return counts;
}
