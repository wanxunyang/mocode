/**
 * 提供商命令组:/provider · /provider list · /provider add · /provider edit <id> ·
 * /provider models <id> · /provider remove <id>
 *
 * 为什么要这一层:预设(~/mocode/models/<name>.json)自带 baseURL/apiKey,同一家厂商
 * 的十个模型要抄十份 URL 与 key。provider 把「端点 + 凭据 + 协议」抽出来,预设只多记
 * 一个 providerId;`/provider models` 直接问端点要全部模型、按需批量生成预设。
 *
 * 预设仍完整冗余 URL/key(见 config/providers.ts 的取舍说明),所以改 provider 的
 * 端点或 key 后必须 syncPresetsToProvider —— 否则 /model use 会拿旧 key 去请求。
 *
 * 交互:模型多选没有多选面板,这里做成「选一个 → 加一个 → 再选」的循环,
 * 用层级选择器(支持滚动 + 模糊过滤 + 已添加项置灰)承担挑选。
 */
import * as layout from '../../ui/layout.js';
import { ui } from '../../ui/theme.js';
import { promptIntervention } from '../../ui/intervention.js';
import { promptHierarchicalPicker, type HPNode } from '../../ui/hierarchical-picker.js';
import {
  countPresetsByProvider,
  deleteProvider,
  findProviderForEndpoint,
  isValidProviderId,
  listProviders,
  readProvider,
  saveProvider,
  syncPresetsToProvider,
  type ProviderRecord,
} from '../../config/providers.js';
import { isValidPresetName, listPresets, savePreset, setActivePresetName } from '../../config/presets.js';
import { fetchProviderModels, type RemoteModel } from '../../models/provider-models.js';
import { maskKey } from '../commands.js';
import { applyPresetConfig } from './model-actions.js';
import { unhandled, next, type CommandContext, type CommandHandler } from './types.js';

/** 预设名上限 32(见 config/presets.ts 的 NAME_RE)。 */
const PRESET_NAME_MAX = 32;

/** `<providerId>-<modelId>` → 合法预设名(去非法字符、截断)。 */
function presetNameBase(providerId: string, modelId: string): string {
  const raw = `${providerId}-${modelId}`;
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, PRESET_NAME_MAX)
    .replace(/-+$/, '');
  return isValidPresetName(cleaned) ? cleaned : 'preset';
}

/**
 * 生成不冲突的预设名。截断会把长模型名压成同一个前缀(如两个 gemini-2.5-pro-*),
 * 必须查重加后缀,否则两个模型会写进同一个 json —— 后加的静默覆盖先加的。
 */
function uniquePresetName(providerId: string, modelId: string, taken: Set<string>): string {
  const base = presetNameBase(providerId, modelId);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, PRESET_NAME_MAX - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base.slice(0, 20)}-${Date.now() % 100000}`;
}

/** 一个远端模型 → 预设字段(不含 name)。 */
function presetFromRemote(provider: ProviderRecord, model: RemoteModel) {
  return {
    provider: provider.protocol,
    baseURL: provider.baseURL,
    apiKey: provider.apiKey,
    model: model.id,
    contextWindow: model.contextWindow,
    ...(model.maxTokens ? { maxTokens: model.maxTokens } : {}),
    anthropicPromptCache: provider.anthropicPromptCache,
    providerId: provider.id,
    capabilities: {
      ...(typeof model.reasoning === 'boolean' ? { reasoning: model.reasoning } : {}),
      ...(model.reasoningOptions ? { reasoningOptions: model.reasoningOptions } : {}),
      ...(typeof model.toolCall === 'boolean' ? { toolCall: model.toolCall } : {}),
      ...(typeof model.attachment === 'boolean' ? { attachment: model.attachment } : {}),
    },
  };
}

/** 打印一个提供商的摘要行。 */
function printProvider(provider: ProviderRecord, presetCount: number): void {
  const cache = provider.protocol === 'anthropic' ? ` · cache ${provider.anthropicPromptCache ? 'on' : 'off'}` : '';
  layout.contentWrite(
    `  ${ui.accent}${provider.id}${ui.reset} ${ui.dim}${provider.name} · ${provider.protocol}${cache} · ${presetCount} 个模型${ui.reset}\n` +
      `    ${ui.dim}${provider.baseURL} · key ${maskKey(provider.apiKey)}${ui.reset}\n`,
  );
}

/** 拉模型 + 逐个添加的循环主体。返回添加成功的预设名。 */
async function addModelsFromProvider(ctx: CommandContext, provider: ProviderRecord): Promise<string[]> {
  layout.contentWrite(`${ui.dim}正在拉取 ${provider.baseURL} 的模型列表…${ui.reset}\n`);
  const result = await fetchProviderModels({
    protocol: provider.protocol,
    baseURL: provider.baseURL,
    apiKey: provider.apiKey,
  });
  if (!result.ok) {
    layout.contentWrite(`${ui.yellow}${result.message}${ui.reset}\n`);
    return [];
  }

  const known = listPresets();
  const taken = new Set(known.map((p) => p.name));
  // 「已添加」按 (providerId, model) 判定:同一模型换了 key 也不该重复添加。
  const addedKeys = new Set(known.filter((p) => p.providerId === provider.id).map((p) => p.model));
  const unknown = result.models.filter((m) => !m.catalogKnown).length;

  layout.contentWrite(
    `${ui.dim}端点返回 ${result.models.length} 个模型` +
      (unknown ? `,其中 ${unknown} 个不在本地目录(窗口按 128k 兜底)` : '') +
      `${ui.reset}\n`,
  );

  const added: string[] = [];
  for (;;) {
    const nodes: HPNode<string>[] = result.models.map((model) => {
      const already = addedKeys.has(model.id);
      const caps = [model.reasoning ? 'thinking' : null, model.toolCall === false ? 'no tools' : null]
        .filter(Boolean)
        .join(' · ');
      const detail = [
        already ? '已添加' : `${Math.round(model.contextWindow / 1000)}k`,
        caps,
        model.catalogKnown ? null : '目录未知',
      ]
        .filter(Boolean)
        .join(' · ');
      return {
        searchText: model.name ? `${model.id} ${model.name}` : model.id,
        label: model.id,
        detail,
        ...(already ? {} : { value: model.id }),
        ...(already ? { disabled: true } : {}),
      };
    });

    const pickedId = await promptHierarchicalPicker<string>({
      title: `选择要添加的模型（${provider.id} · 已加 ${added.length}）`,
      roots: nodes,
      maxVisible: 14,
    });
    if (!pickedId) break;

    const model = result.models.find((m) => m.id === pickedId);
    if (!model) continue;
    const name = uniquePresetName(provider.id, model.id, taken);
    try {
      savePreset({ name, ...presetFromRemote(provider, model) });
    } catch (error) {
      layout.contentWrite(`${ui.red}保存预设失败:${(error as Error).message}${ui.reset}\n`);
      continue;
    }
    taken.add(name);
    addedKeys.add(model.id);
    added.push(name);
    layout.contentWrite(`${ui.dim}  + ${name} → ${model.id}${ui.reset}\n`);
  }

  if (added.length > 0) {
    const ask = await promptIntervention({
      type: 'choice',
      title: `已添加 ${added.length} 个模型`,
      detail: added.map((n) => `· ${n}`).join('\n'),
      options: ['切换第一个并激活', '稍后自己选'],
      allowCustom: false,
    });
    if (ask.action === 'selected' && ask.value === '切换第一个并激活') {
      const preset = listPresets().find((p) => p.name === added[0]);
      if (preset) {
        try {
          setActivePresetName(preset.name);
        } catch {
          /* 指针写失败不阻断切换 */
        }
        applyPresetConfig(ctx, preset);
        layout.contentWrite(`${ui.dim}(已激活 ${preset.name} → ${preset.model})${ui.reset}\n`);
      }
    }
  }
  return added;
}

/** /provider add 的表单式问答。返回新建的记录(取消返回 null)。 */
async function askNewProvider(): Promise<ProviderRecord | null> {
  const existing = listProviders();

  const idRes = await promptIntervention({
    type: 'input',
    title: 'Provider ID',
    detail: '小写字母开头的标识,只允许 [a-z0-9-],最长 32。用于派生子凭据/预设名,创建后不建议改。',
    seed: '',
  });
  if (idRes.action === 'cancelled') return null;
  const id = (idRes.value ?? '').trim();
  if (!isValidProviderId(id)) {
    layout.contentWrite(`${ui.yellow}非法 Provider ID:${id || '(空)'}(仅允许 [a-z][a-z0-9-]{0,31})${ui.reset}\n`);
    return null;
  }
  if (existing.some((p) => p.id === id)) {
    layout.contentWrite(`${ui.yellow}已存在提供商 “${id}”;改名用 /provider edit ${id}。${ui.reset}\n`);
    return null;
  }

  const nameRes = await promptIntervention({
    type: 'input',
    title: '显示名称',
    detail: '仅用于展示,回车用 Provider ID。',
    seed: id,
  });
  if (nameRes.action === 'cancelled') return null;
  const name = (nameRes.value ?? '').trim() || id;

  const urlRes = await promptIntervention({
    type: 'input',
    title: 'API 地址',
    detail: 'OpenAI 兼容端点通常以 /v1 结尾;Anthropic 原生不要带 /v1。',
    seed: '',
  });
  if (urlRes.action === 'cancelled') return null;
  const baseURL = (urlRes.value ?? '').trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(baseURL)) {
    layout.contentWrite(`${ui.yellow}API 地址必须带 http(s):// 前缀,已取消。${ui.reset}\n`);
    return null;
  }

  const protoRes = await promptIntervention({
    type: 'choice',
    title: 'API 协议',
    detail: '决定请求路径与认证方式;大多数第三方网关是 OpenAI 兼容。',
    options: [
      { label: 'OpenAI Chat Completions', detail: 'openai-compatible' },
      { label: 'Anthropic Messages', detail: 'anthropic 原生' },
    ],
    allowCustom: false,
  });
  if (protoRes.action !== 'selected' || !protoRes.value) return null;
  const protocol = protoRes.value.startsWith('Anthropic') ? 'anthropic' : 'openai';

  const keyRes = await promptIntervention({
    type: 'input',
    title: 'API 密钥',
    detail: '仅保存在本机 ~/.mocode/providers/ 与派生的预设里。',
    seed: '',
  });
  if (keyRes.action === 'cancelled') return null;
  const apiKey = (keyRes.value ?? '').trim();
  if (!apiKey) {
    layout.contentWrite(`${ui.yellow}API 密钥不能为空,已取消。${ui.reset}\n`);
    return null;
  }

  try {
    return saveProvider({ id, name, baseURL, protocol, apiKey });
  } catch (error) {
    layout.contentWrite(`${ui.red}保存提供商失败:${(error as Error).message}${ui.reset}\n`);
    return null;
  }
}

export const providerCommands: CommandHandler[] = [
  async (ctx: CommandContext) => {
    const { line } = ctx;
    if (line !== '/provider' && !line.startsWith('/provider ')) return unhandled();
    const arg = line === '/provider' ? '' : line.slice('/provider '.length).trim();
    const [sub, ...rest] = arg.split(/\s+/).filter(Boolean);
    const target = rest.join(' ').trim();

    const listAndHint = (): void => {
      const providers = listProviders();
      if (providers.length === 0) {
        layout.contentWrite(
          `${ui.dim}还没有提供商;/provider add 建一个(填 URL 与 key 后能一键拉取它的全部模型)。${ui.reset}\n`,
        );
        return;
      }
      const counts = countPresetsByProvider();
      layout.contentWrite(`${ui.dim}已配置 ${providers.length} 个提供商:${ui.reset}\n`);
      for (const provider of providers) printProvider(provider, counts.get(provider.id) ?? 0);
      layout.contentWrite(
        `${ui.dim}/provider models <id> 拉取模型并添加 · /provider edit <id> 改端点或 key · /provider remove <id> 删除${ui.reset}\n`,
      );
    };

    // 裸 /provider 与 /provider list:同一份列表 + 用法提示。
    if (arg === '' || sub === 'list') {
      listAndHint();
      return next();
    }

    if (sub === 'add') {
      const created = await askNewProvider();
      if (!created) return next();
      layout.contentWrite(`${ui.dim}已创建提供商 “${created.id}” → ${created.baseURL}${ui.reset}\n`);
      // 建完直接进入拉模型:这才是用户填 URL+key 的下一步。
      const ask = await promptIntervention({
        type: 'choice',
        title: '现在获取该端点的模型列表?',
        detail: `${created.baseURL}\nkey ${maskKey(created.apiKey)}`,
        options: ['现在获取', '稍后'],
        allowCustom: false,
      });
      if (ask.action === 'selected' && ask.value === '现在获取') {
        await addModelsFromProvider(ctx, created);
      } else {
        layout.contentWrite(`${ui.dim}稍后可用 /provider models ${created.id}${ui.reset}\n`);
      }
      return next();
    }

    if (sub === 'models') {
      const targetId =
        target ||
        (await (async (): Promise<string> => {
          const providers = listProviders();
          if (providers.length === 0) {
            layout.contentWrite(`${ui.dim}还没有提供商;先 /provider add。${ui.reset}\n`);
            return '';
          }
          const res = await promptIntervention({
            type: 'choice',
            title: '选择提供商',
            options: providers.map((p) => ({ label: p.id, detail: p.name })),
            allowCustom: false,
          });
          return res.action === 'selected' ? (res.value ?? '') : '';
        })());
      if (!targetId) return next();
      const provider = readProvider(targetId);
      if (!provider) {
        layout.contentWrite(`${ui.yellow}没有提供商 “${targetId}”${ui.reset}\n`);
        return next();
      }
      await addModelsFromProvider(ctx, provider);
      return next();
    }

    if (sub === 'edit') {
      if (!target) {
        layout.contentWrite(`${ui.yellow}用法: /provider edit <id>${ui.reset}\n`);
        return next();
      }
      const provider = readProvider(target);
      if (!provider) {
        layout.contentWrite(`${ui.yellow}没有提供商 “${target}”${ui.reset}\n`);
        return next();
      }
      const urlRes = await promptIntervention({
        type: 'input',
        title: 'API 地址',
        detail: '回车沿用当前值。',
        seed: provider.baseURL,
      });
      if (urlRes.action === 'cancelled') return next();
      const baseURL = (urlRes.value ?? '').trim() || provider.baseURL;

      const keyRes = await promptIntervention({
        type: 'input',
        title: 'API 密钥',
        detail: `当前 ${maskKey(provider.apiKey)}。回车沿用,输入新值则覆盖。`,
        seed: '',
      });
      if (keyRes.action === 'cancelled') return next();
      const apiKey = (keyRes.value ?? '').trim() || provider.apiKey;

      const nameRes = await promptIntervention({
        type: 'input',
        title: '显示名称',
        detail: '回车沿用当前值。',
        seed: provider.name,
      });
      if (nameRes.action === 'cancelled') return next();
      const name = (nameRes.value ?? '').trim() || provider.name;

      let updated: ProviderRecord;
      try {
        updated = saveProvider({ ...provider, baseURL, apiKey, name });
      } catch (error) {
        layout.contentWrite(`${ui.red}保存提供商失败:${(error as Error).message}${ui.reset}\n`);
        return next();
      }
      const changed = syncPresetsToProvider(updated);
      layout.contentWrite(`${ui.dim}已更新提供商 “${updated.id}”(同步重写 ${changed} 个预设)${ui.reset}\n`);
      if (changed > 0) {
        layout.contentWrite(
          `${ui.dim}若当前模型属于该提供商,用 /model use <预设名> 重新加载一次以套用新 key。${ui.reset}\n`,
        );
      }
      return next();
    }

    if (sub === 'remove' || sub === 'delete') {
      if (!target) {
        layout.contentWrite(`${ui.yellow}用法: /provider remove <id>${ui.reset}\n`);
        return next();
      }
      const provider = readProvider(target);
      if (!provider) {
        layout.contentWrite(`${ui.yellow}没有提供商 “${target}”${ui.reset}\n`);
        return next();
      }
      const owned = listPresets().filter((p) => p.providerId === provider.id);
      const res = await promptIntervention({
        type: 'choice',
        title: `删除提供商 “${provider.id}”?`,
        detail:
          owned.length > 0
            ? `名下有 ${owned.length} 个预设;它们不会被删除,只失去归属(仍可用 /model switch 切换)。`
            : '名下没有预设。',
        options: [`删除 ${provider.id}`, '取消'],
        allowCustom: false,
        defaultIndex: 1,
      });
      if (res.action !== 'selected' || res.value !== `删除 ${provider.id}`) {
        layout.contentWrite(`${ui.dim}已取消${ui.reset}\n`);
        return next();
      }
      const ok = deleteProvider(provider.id);
      layout.contentWrite(
        ok
          ? `${ui.dim}已删除提供商 “${provider.id}”${owned.length ? `(${owned.length} 个预设保留为未归档)` : ''}${ui.reset}\n`
          : `${ui.yellow}删除失败:文件不存在${ui.reset}\n`,
      );
      return next();
    }

    layout.contentWrite(
      `${ui.yellow}未知子命令: ${sub}${ui.reset}\n` +
        `${ui.dim}用法: /provider list · /provider add · /provider edit <id> · /provider models <id> · /provider remove <id>${ui.reset}\n`,
    );
    return next();
  },
];

/** 供 /model 从目录添加时给预设补归属:host + 协议命中已有提供商则返回它的 id。 */
export function providerIdForEndpoint(protocol: ProviderRecord['protocol'], baseURL: string): string | undefined {
  return findProviderForEndpoint(protocol, baseURL)?.id;
}
