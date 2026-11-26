/**
 * 模型命令组:/model(无参向导)· /model switch · /model list(presets) · /model show ·
 * /model use <name> · /model delete <name>
 *
 * 运行时配置大模型(baseURL/apiKey/model/contextWindowTokens):
 * 即时生效(updateModelConfig 改内存 + env,reconfigureClient 重建 OpenAI 实例)+
 * 持久化(writeConfigKeys 写 ~/.mocode/config)。
 * 仿 /theme:promptIntervention 弹菜单/输入 → 改 config → refreshStatusBase 刷底栏 →
 * clearContent+banner 重显横幅 → dim 警告(shell env 覆盖)。
 *
 * 迁移说明:原分支里的全部 `continue`(取消/校验失败路径)改为 `return next()`,
 * 语义一致(回 INPUT 态);两个内嵌闭包 applyPresetAndPersist / uniquePresetName
 * 原样保留——前者依赖 ctx(history/banner/refreshStatusBase),后者是纯函数提到模块级。
 */
import * as layout from '../../ui/layout.js';
import { ui } from '../../ui/theme.js';
import { bannerLines } from '../../ui/render.js';
import { config, updateModelConfig } from '../../config/index.js';
import { writeConfigKeys, CONFIG_PATH } from '../../config/file.js';
import {
  deletePreset,
  getPreset,
  isValidPresetName,
  listPresets,
  savePreset,
  setActivePresetName,
} from '../../config/presets.js';
import { reconfigureClient } from '../../llm/index.js';
import { recognizesReasoning, type ReasoningEffort } from '../../llm/reasoning.js';
import { promptIntervention } from '../../ui/intervention.js';
import { MODEL_PRESETS, maskKey } from '../commands.js';
import { listProviders } from '../../config/providers.js';
import { unhandled, next, type CommandContext, type CommandHandler } from './types.js';
import type { PresetProvider } from '../../config/presets.js';

/** 决定自动存的预设名:协议、缓存配置和连接四元组都一致时不重复存。 */
function uniquePresetName(
  desired: string,
  provider: PresetProvider,
  baseURL: string,
  apiKey: string,
  model: string,
  contextWindow: number,
  anthropicPromptCache: boolean,
  maxTokens?: number,
): string | null {
  const existing = listPresets();
  const sameEntry = existing.find(
    (p) =>
      p.provider === provider &&
      p.baseURL === baseURL &&
      p.apiKey === apiKey &&
      p.model === model &&
      p.contextWindow === contextWindow &&
      p.anthropicPromptCache === anthropicPromptCache &&
      (p.maxTokens ?? undefined) === maxTokens,
  );
  if (sameEntry) return null;
  const sanitized =
    desired
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'preset';
  const base = isValidPresetName(sanitized) ? sanitized : 'preset';
  if (!existing.some((p) => p.name === base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (candidate.length > 32) return `${base.slice(0, 32 - String(i).length - 1)}-${i}`;
    if (!existing.some((p) => p.name === candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

export const modelCommands: CommandHandler[] = [
  async (ctx: CommandContext) => {
    const { line } = ctx;
    if (line !== '/model' && !line.startsWith('/model ')) return unhandled();
    const arg = line.startsWith('/model ') ? line.slice('/model '.length).trim() : '';
    const { history } = ctx;

    // 裸 /model → 统一模型面板(打字过滤+预设+目录+思考强度)。选「自定义」才落到下方手填向导。
    if (arg === '') {
      const { openModelPanel } = await import('./model-panel-ui.js');
      const outcome = await openModelPanel(ctx);
      if (outcome !== 'custom') return next();
    }

    // 共用:apply 一个预设到 config + 持久化 + 重建 client + 重显横幅。无参 /model 选菜单和 /model use 都走这里。
    const applyPresetAndPersist = (target: {
      name: string;
      provider: PresetProvider;
      baseURL: string;
      apiKey: string;
      model: string;
      contextWindow: number;
      anthropicPromptCache: boolean;
      reasoningEffort?: ReasoningEffort;
      maxTokens?: number;
    }): void => {
      updateModelConfig({
        provider: target.provider,
        model: target.model,
        baseURL: target.baseURL,
        apiKey: target.apiKey,
        contextWindowTokens: target.contextWindow,
        // 预设带值用值;不带则显式清除(否则本窗口/配置文件里的旧 MAX_TOKENS 会一直盖过新预设)。
        maxTokens: target.maxTokens ?? null,
        anthropicPromptCache: target.anthropicPromptCache,
        ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
      });
      writeConfigKeys({
        LLM_PROVIDER: target.provider,
        LLM_BASE_URL: target.baseURL,
        LLM_API_KEY: target.apiKey,
        LLM_MODEL: target.model,
        CONTEXT_WINDOW_TOKENS: String(target.contextWindow),
        // null = 从配置文件删除该键(写不下发=吃后端默认)。
        MAX_TOKENS: target.maxTokens ? String(target.maxTokens) : null,
        ANTHROPIC_PROMPT_CACHE: target.anthropicPromptCache ? 'true' : 'false',
        ...(target.reasoningEffort ? { REASONING_EFFORT: target.reasoningEffort } : {}),
      });
      reconfigureClient();
      // 记为激活预设:让上下文窗口等配置从此跟随该预设文件(下次启动也用它,不再回退 config 裸键)。
      try {
        setActivePresetName(target.name);
      } catch {
        /* 指针写失败不阻断切换 */
      }
      ctx.refreshStatusBase(history);
      layout.clearContent();
      if (history.some((m) => m.role === 'user')) {
        ctx.renderTranscript();
      } else {
        layout.writeBanner(bannerLines(ctx.banner()));
      }
      const cacheLabel =
        target.provider === 'anthropic' ? ` · Prompt Cache ${target.anthropicPromptCache ? 'on' : 'off'}` : '';
      layout.contentWrite(
        `${ui.dim}(已切换到预设 “${target.name}” → ${target.model} · ${target.provider}${cacheLabel} · 窗口 ${target.contextWindow} @ ${target.baseURL})${ui.reset}\n`,
      );
      if (config.llmKeysFromShell.length > 0) {
        layout.contentWrite(
          `${ui.dim}(shell 环境变量已设 ${config.llmKeysFromShell.join(' / ')},优先级最高,下次启动会盖掉预设的对应字段;预设仍记为激活,取消 shell 设置后恢复跟随)${ui.reset}\n`,
        );
      }
    };

    // /model switch:弹 ↑↓·Enter 菜单挑预设切换。无预设时给一行引导。
    if (arg === 'switch') {
      const presets = listPresets();
      if (presets.length === 0) {
        layout.contentWrite(`${ui.dim}(还没有预设;先跑 /model 添加一个)${ui.reset}\n`);
        return next();
      }
      const isCurrent = (p: (typeof presets)[number]): boolean =>
        p.provider === config.provider &&
        p.baseURL === config.baseURL &&
        p.apiKey === config.apiKey &&
        p.model === config.model &&
        p.contextWindow === config.contextWindowTokens &&
        p.anthropicPromptCache === (config.provider === 'anthropic' && config.anthropicPromptCache);
      const cols = layout.getGeo().cols;
      const labelFor = (p: (typeof presets)[number]): string => {
        const tag = isCurrent(p) ? ' ★current' : '';
        const cache = p.provider === 'anthropic' ? ` · cache ${p.anthropicPromptCache ? 'on' : 'off'}` : '';
        const right = `${p.provider}${cache} · ${p.model} @ ${p.baseURL}`;
        const left = `${p.name}${tag}`;
        const sep = left.length + 1 + right.length;
        if (sep <= cols - 2) return `${left} ${ui.dim}${right}${ui.reset}`;
        return left;
      };
      const choice = await promptIntervention({
        type: 'choice',
        title: '切换模型预设',
        detail: `当前: ${config.provider} · ${config.model} @ ${config.baseURL}(★ = 已匹配)`,
        options: presets.map(labelFor),
        allowCustom: false, // 纯切换,不需要「其他」干扰
      });
      if (choice.action === 'selected' && choice.value) {
        // 精确匹配 labelFor 生成的完整选项串,避免 name 前缀误命中
        // (如 'qwen3-8-27b' 是 'qwen3-8-27b-2' 的前缀,排序在前会抢中,应用错 contextWindow)。
        const target = presets.find((p) => labelFor(p) === choice.value);
        if (target) applyPresetAndPersist(target);
      }
      return next();
    }

    // /model list:列已配置的预设(★ 标当前);无预设给一行引导。
    // /model presets 是同义别名(老用户习惯)。
    if (arg === 'list' || arg === 'presets') {
      const ps = listPresets();
      if (ps.length === 0) {
        layout.contentWrite(
          `${ui.dim}(还没有预设;先跑 /model 添加一个,或 /provider add 建提供商后一键拉取)${ui.reset}\n`,
        );
        return next();
      }
      layout.contentWrite(`${ui.dim}已配置 ${ps.length} 个预设:${ui.reset}\n`);
      const isCurrentPreset = (p: (typeof ps)[number]): boolean =>
        p.provider === config.provider &&
        p.baseURL === config.baseURL &&
        p.apiKey === config.apiKey &&
        p.model === config.model &&
        p.contextWindow === config.contextWindowTokens &&
        p.anthropicPromptCache === (config.provider === 'anthropic' && config.anthropicPromptCache);
      const printRow = (p: (typeof ps)[number]): void => {
        const star = isCurrentPreset(p) ? ' ★' : '';
        const cache = p.provider === 'anthropic' ? ` · cache ${p.anthropicPromptCache ? 'on' : 'off'}` : '';
        layout.contentWrite(
          `  ${ui.accent}${p.name}${ui.reset}${star}  ${ui.dim}${p.provider}${cache} · ${p.model} @ ${p.baseURL}${ui.reset}\n`,
        );
      };
      // 按提供商归组:归属由 presets 的 providerId 决定,没有该字段的老预设落「未归档」。
      // 用 provider 的展示名做组头,缺失(provider 文件已删)时回退 id。
      const owners = new Map(listProviders().map((p) => [p.id, p]));
      const groups = new Map<string, typeof ps>();
      for (const p of ps) {
        const key = p.providerId && owners.has(p.providerId) ? p.providerId : '';
        const bucket = groups.get(key);
        if (bucket) bucket.push(p);
        else groups.set(key, [p]);
      }
      for (const [key, items] of [...groups.entries()].sort((a, b) =>
        a[0] === '' ? 1 : b[0] === '' ? -1 : a[0].localeCompare(b[0]),
      )) {
        const owner = key ? owners.get(key) : undefined;
        const head = owner
          ? `${owner.name} ${ui.dim}(${owner.id} · ${owner.protocol})${ui.reset}`
          : `${ui.dim}未归档(没有归属提供商)${ui.reset}`;
        layout.contentWrite(`\n${head}\n`);
        for (const p of items) printRow(p);
      }
      layout.contentWrite(
        `${ui.dim}(★ = 与当前协议及缓存配置一致;切换用 /model switch;/provider 管理提供商)${ui.reset}\n`,
      );
      return next();
    }

    // /model show:显示当前协议、连接与缓存配置(apiKey 脱敏)。
    if (arg === 'show') {
      layout.contentWrite(`${ui.dim}当前模型配置:${ui.reset}\n`);
      layout.contentWrite(`  ${ui.accent}provider${ui.reset}  ${config.provider}\n`);
      layout.contentWrite(`  ${ui.accent}baseURL ${ui.reset}  ${config.baseURL}\n`);
      layout.contentWrite(`  ${ui.accent}apiKey  ${ui.reset}  ${maskKey(config.apiKey)}\n`);
      layout.contentWrite(`  ${ui.accent}model   ${ui.reset}  ${config.model}\n`);
      const recognized = recognizesReasoning({
        provider: config.provider,
        model: config.model,
        maxTokens: config.maxTokens,
      });
      layout.contentWrite(
        `  ${ui.accent}effort  ${ui.reset}  ${config.reasoningEffort}` +
          (recognized ? '\n' : `${ui.dim}(当前模型未识别,参数不会下发)${ui.reset}\n`),
      );
      layout.contentWrite(`  ${ui.accent}窗口    ${ui.reset}  ${config.contextWindowTokens} tokens\n`);
      layout.contentWrite(
        `  ${ui.accent}输出上限${ui.reset} ${config.maxTokens ? `${config.maxTokens} tokens` : `${ui.dim}未设置(不下发,吃后端默认)${ui.reset}`}\n`,
      );
      if (config.provider === 'anthropic') {
        layout.contentWrite(
          `  ${ui.accent}缓存    ${ui.reset}  Prompt Cache ${config.anthropicPromptCache ? 'on' : 'off'}\n`,
        );
      }
      layout.contentWrite(`${ui.dim}(配置文件: ${CONFIG_PATH})${ui.reset}\n`);
      return next();
    }

    // /model use <name>:一键把预设应用到 config + 持久化 + 重建 client。
    if (arg.startsWith('use ')) {
      const name = arg.slice(4).trim();
      if (!name) {
        layout.contentWrite(`${ui.yellow}用法: /model use <name>${ui.reset}\n`);
        return next();
      }
      if (!isValidPresetName(name)) {
        layout.contentWrite(`${ui.yellow}非法名字: ${name}(仅允许 [a-zA-Z0-9_-]{1,32})${ui.reset}\n`);
        return next();
      }
      let preset;
      try {
        preset = getPreset(name);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
          layout.contentWrite(`${ui.yellow}没有预设 “${name}”;先 /model save ${name}${ui.reset}\n`);
        } else {
          layout.contentWrite(`${ui.red}/model use 失败: ${(e as Error).message}${ui.reset}\n`);
        }
        return next();
      }
      applyPresetAndPersist(preset);
      return next();
    }

    // /model delete <name>:删一个预设。无参 / 重名 / 非法名字分别给不同提示。
    if (arg.startsWith('delete ')) {
      const name = arg.slice(7).trim();
      if (!name) {
        layout.contentWrite(`${ui.yellow}用法: /model delete <name>${ui.reset}\n`);
        return next();
      }
      if (!isValidPresetName(name)) {
        layout.contentWrite(`${ui.yellow}非法名字: ${name}(仅允许 [a-zA-Z0-9_-]{1,32})${ui.reset}\n`);
        return next();
      }
      if (deletePreset(name)) {
        layout.contentWrite(`${ui.dim}已删除预设 “${name}”${ui.reset}\n`);
      } else {
        layout.contentWrite(`${ui.yellow}没有预设 “${name}”${ui.reset}\n`);
      }
      return next();
    }

    // /model 后跟了未知子命令 → 给一行简短用法提示,免得静默吞用户输入。
    // arg === '' → 直接进向导(下方 4 步链);这里只兜底非法子命令。
    if (arg !== '') {
      layout.contentWrite(
        `${ui.yellow}未知子命令: ${arg}${ui.reset}\n` +
          `${ui.dim}用法: /model(配置新模型向导) · /model switch · /model list · /model delete <name>${ui.reset}\n`,
      );
      return next();
    }

    // /model 无参 → 直接进入「配置新模型」4 步向导(不弹动作菜单)。
    //   切换 / 查看 / 删除已配置预设改用显式子命令:/model switch · /model list · /model delete <name>。

    // 1) 后端预设：本地/远程都可由一个 OpenAI 兼容端点表达，故只保留「自定义 base_url」
    //    一个入口；既然只有一个预设，不再弹选择菜单，直接进入字段填写。
    const preset = MODEL_PRESETS[0];
    if (!preset) {
      return next();
    }

    // 1.5) 一键应用确认:非「自定义」预设(带预填值)给直接应用入口,免连按 4 次回车。
    //      直接应用 = 用预设 model/baseURL/window + 保留当前 apiKey(等价于下方逐项链连按回车)。
    //      逐项修改 / 自定义输入(promptIntervention choice 自动追加的「其他」项 submitted)→ 回落 4 步链。
    //      「自定义」预设字段空,跳过确认直接进链。
    let quickApply = false;
    if (preset.model || preset.baseURL) {
      try {
        const res = await promptIntervention({
          type: 'choice',
          title: `应用 ${preset.label}?`,
          detail: `model   ${preset.model}\nbaseURL ${preset.baseURL}\napiKey  ${maskKey(config.apiKey)}(直接应用=保留当前)\n窗口    ${preset.window}`,
          options: ['直接应用', '逐项修改'],
          allowCustom: false,
        });
        if (res.action === 'cancelled') {
          return next();
        }
        if (res.action === 'selected' && res.value === '直接应用') {
          quickApply = true;
        }
        // 其余(逐项修改 / 自定义输入 submitted)→ quickApply 保持 false,走下方逐项链
      } catch {
        return next(); // Ctrl+C
      }
    }

    // 2) 收集 baseURL / apiKey / model / contextWindowTokens。
    //    quickApply:直接取预设值 + 当前 apiKey;否则逐项 input(预填 preset 值,回车=采纳;apiKey 不预填明文,回车=保留旧值)。
    let baseURL: string;
    let apiKey: string;
    let model: string;
    let window: number;
    // 单次输出上限;undefined = 不下发(吃后端默认)。quickApply 沿用当前值。
    let maxTokens: number | undefined;
    if (quickApply) {
      baseURL = preset.baseURL;
      apiKey = config.apiKey;
      model = preset.model;
      window = preset.window;
      maxTokens = config.maxTokens;
    } else {
      // baseURL
      {
        const res = await promptIntervention({
          type: 'input',
          title: 'LLM_BASE_URL',
          detail: 'OpenAI 兼容 API 端点。回车采纳预填值。',
          seed: preset.baseURL || config.baseURL,
        });
        if (res.action === 'cancelled') {
          return next();
        }
        baseURL = (res.value ?? '').trim() || preset.baseURL || config.baseURL;
      }
      if (!baseURL) {
        layout.contentWrite(`${ui.yellow}baseURL 不能为空,已取消。${ui.reset}\n`);
        return next();
      }

      // apiKey(不预填明文:回车=保留旧值,输入新值=覆盖)
      {
        const res = await promptIntervention({
          type: 'input',
          title: 'LLM_API_KEY',
          detail: `回车保留当前 ${maskKey(config.apiKey)};输入新值则覆盖。`,
          seed: '',
        });
        if (res.action === 'cancelled') {
          return next();
        }
        const v = (res.value ?? '').trim();
        apiKey = v || config.apiKey;
      }
      if (!apiKey) {
        layout.contentWrite(`${ui.yellow}apiKey 不能为空,已取消。${ui.reset}\n`);
        return next();
      }

      // model
      {
        const res = await promptIntervention({
          type: 'input',
          title: 'LLM_MODEL',
          detail: '模型名(须支持 function calling)。回车采纳预填值。',
          seed: preset.model || config.model,
        });
        if (res.action === 'cancelled') {
          return next();
        }
        model = (res.value ?? '').trim() || preset.model || config.model;
      }
      if (!model) {
        layout.contentWrite(`${ui.yellow}model 不能为空,已取消。${ui.reset}\n`);
        return next();
      }

      // contextWindowTokens
      {
        const res = await promptIntervention({
          type: 'input',
          title: 'CONTEXT_WINDOW_TOKENS',
          detail: '模型上下文窗口，全局默认 256k；如需不同窗口可手动覆盖。回车采纳预填值。',
          seed: String(preset.window || config.contextWindowTokens),
        });
        if (res.action === 'cancelled') {
          return next();
        }
        const v = (res.value ?? '').trim();
        const n = Number(v);
        if (!v || !Number.isFinite(n) || n <= 0) {
          // 非法输入:保留旧值,不阻断(用 preset.window 或当前值兜底)
          window = preset.window || config.contextWindowTokens;
        } else {
          window = Math.floor(n);
        }
      }

      // maxTokens(可选):单次回复输出上限。回车采纳当前值;填 0/留空 = 不下发吃后端默认。
      {
        const res = await promptIntervention({
          type: 'input',
          title: 'MAX_TOKENS',
          detail:
            '单次回复最大输出 token(思考+正文+工具参数)。留空=不下发吃后端默认;' +
            '部分兼容网关默认仅 4k/8k,长文件写入会被截断,建议填该模型官方最大输出(常见 8k-64k)。回车采纳当前值。',
          seed: config.maxTokens ? String(config.maxTokens) : '',
        });
        if (res.action === 'cancelled') {
          return next();
        }
        const v = (res.value ?? '').trim();
        if (v) {
          const n = Number(v);
          if (Number.isFinite(n) && n > 0) maxTokens = Math.floor(n);
          // 非法值不阻断:保持 undefined(不下发),与留空同义。
        } else {
          maxTokens = undefined;
        }
      }
    }

    // 3) 应用协议、连接与缓存配置；Anthropic 原生协议无需重建 OpenAI client，但统一刷新无害。
    const provider = preset.provider;
    const anthropicPromptCache = provider === 'anthropic' && preset.anthropicPromptCache;
    updateModelConfig({
      provider,
      model,
      baseURL,
      apiKey,
      contextWindowTokens: window,
      // 手填向导里留空 = undefined → 显式清除旧值,不下发 max_tokens。
      maxTokens: maxTokens ?? null,
      anthropicPromptCache,
    });
    writeConfigKeys({
      LLM_PROVIDER: provider,
      LLM_BASE_URL: baseURL,
      LLM_API_KEY: apiKey,
      LLM_MODEL: model,
      CONTEXT_WINDOW_TOKENS: String(window),
      MAX_TOKENS: maxTokens ? String(maxTokens) : null,
      ANTHROPIC_PROMPT_CACHE: anthropicPromptCache ? 'true' : 'false',
    });
    reconfigureClient();

    // 3.5) 自动存为命名预设；协议与缓存策略也是去重键的一部分。
    let savedName: string | null = null;
    try {
      const finalName = uniquePresetName(
        model,
        provider,
        baseURL,
        apiKey,
        model,
        window,
        anthropicPromptCache,
        maxTokens,
      );
      if (finalName) {
        savePreset({
          name: finalName,
          provider,
          baseURL,
          apiKey,
          model,
          contextWindow: window,
          ...(maxTokens ? { maxTokens } : {}),
          anthropicPromptCache,
        });
        savedName = finalName;
      }
      // 记为激活预设(新存或复用同名都记),让窗口跟随该预设文件。
      if (savedName) {
        try {
          setActivePresetName(savedName);
        } catch {
          /* 指针写失败不阻断 */
        }
      }
    } catch (e) {
      layout.contentWrite(`${ui.red}保存预设失败: ${(e as Error).message}${ui.reset}\n`);
    }

    // 4) 刷新 UI:底栏模型名 + 重显横幅(banner() 闭包实时读 config,自动反映新值)。
    ctx.refreshStatusBase(history);
    layout.clearContent();
    if (history.some((m) => m.role === 'user')) {
      ctx.renderTranscript();
    } else {
      layout.writeBanner(bannerLines(ctx.banner()));
    }
    const cacheLabel = provider === 'anthropic' ? ` · Prompt Cache ${anthropicPromptCache ? 'on' : 'off'}` : '';
    layout.contentWrite(`${ui.dim}(已切换模型 → ${model} · ${provider}${cacheLabel} @ ${baseURL})${ui.reset}\n`);
    if (savedName) {
      layout.contentWrite(`${ui.dim}(已保存为预设 “${savedName}”,下次 /model use ${savedName} 一键切回)${ui.reset}\n`);
    }

    // 5) dim 警告:shell export 的 LLM 键下次启动会覆盖文件值。
    if (config.llmKeysFromShell.length > 0) {
      layout.contentWrite(
        `${ui.dim}(shell 环境变量已设 ${config.llmKeysFromShell.join(' / ')},文件写入下次启动被其覆盖;取消该 shell 设置后生效)${ui.reset}\n`,
      );
    }
    return next();
  },
];
