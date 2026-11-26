import { ui } from '../ui/theme.js';
import { t } from '../i18n/index.js';
import type { SlashCommand } from '../ui/prompt.js';
import type { TranslationKey } from '../i18n/index.js';
import type { ChatErrorKind } from '../llm/index.js';
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from '../config/index.js';

export const PROMPT = '❯ ';

/**
 * 斜杠命令树(仅用于输入菜单；分发仍走下方 if 链)。
 * 分支节点只负责导航，叶子的 value 保持现有命令文本，因此不破坏命令兼容性。
 */
export function buildSlashCommands(): SlashCommand[] {
  const d = (key: TranslationKey): string => t(key);
  return [
    { name: '/help', desc: d('commands.help') },
    { name: '/exit', desc: d('commands.exit') },
    { name: '/clear', desc: d('commands.clear') },
    {
      name: '/cd',
      desc: d('commands.cd'),
      children: [
        { name: '<path>', value: '/cd ', submit: false, desc: d('commands.cdTo') },
        { name: '-', value: '/cd -', desc: d('commands.cdPrev') },
      ],
    },
    { name: '/context', desc: d('commands.context') },
    { name: '/skills', desc: d('commands.skills') },
    { name: '/skill', desc: '执行某个 skill(/skill <name> [args-json])' },
    { name: '/compact', desc: d('commands.compact') },
    {
      name: '/usage',
      desc: d('commands.usage'),
      children: [
        { name: 'overview', value: '/usage', desc: d('commands.usageOverview') },
        { name: 'import', value: '/usage import', desc: d('commands.usageImport') },
      ],
    },
    { name: '/stats', desc: '查看本会话 token 用量与缓存命中率' },
    { name: '/effort', desc: '设置思考强度(/effort [low|medium|high|auto])' },
    { name: '/resume', desc: d('commands.sessionResume') },
    { name: '/fork', desc: d('commands.sessionFork') },
    { name: '/sessions', desc: d('commands.sessionBrowse') },
    { name: '/rollback', desc: d('commands.sessionRollback') },
    { name: '/diff', desc: '查看 agent 文件改动 diff(/diff [N]|all,快照 vs 工作区)' },
    { name: '/ssearch <关键词>', value: '/ssearch ', submit: false, desc: '跨会话搜索归档会话' },
    { name: '/jobs', desc: '后台任务列表(/jobs log/kill <id前缀>)' },
    { name: '/schedules', desc: '查看定时计划与调度守护状态' },
    { name: '/bots', desc: '查看具名 Bot 列表' },
    {
      name: '/mail',
      desc: '人工介入超时邮件提醒与邮件回复(/mail setup|test|on|off)',
      children: [
        { name: 'setup', value: '/mail setup', desc: '在 REPL 内配置邮箱账号、应用密码与 SMTP/IMAP' },
        { name: 'status', value: '/mail', desc: '查看邮件通知配置与启用状态' },
        { name: 'test', value: '/mail test', desc: '发测试邮件并自检 SMTP/IMAP' },
        { name: 'on', value: '/mail on', desc: '开启邮件提醒(本会话立即生效并持久化)' },
        { name: 'off', value: '/mail off', desc: '关闭邮件提醒' },
      ],
    },
    {
      name: '/memory',
      desc: d('commands.memory'),
      children: [
        { name: 'overview', value: '/memory', desc: d('commands.memoryOverview') },
        { name: 'toggle', value: '/memory_switch', desc: d('commands.memoryToggle') },
        { name: 'on', value: '/memory_switch on', desc: d('commands.memoryOn') },
        { name: 'off', value: '/memory_switch off', desc: d('commands.memoryOff') },
        { name: 'status', value: '/memory_status', desc: d('commands.memoryStatus') },
        { name: 'reflect', value: '/reflect', desc: d('commands.memoryReflect') },
        { name: 'profile', value: '/memory profile', desc: d('commands.memoryProfile') },
        { name: 'confirm', value: '/memory confirm ', submit: false, desc: d('commands.memoryProfileConfirm') },
        { name: 'demote', value: '/memory demote ', submit: false, desc: d('commands.memoryProfileDemote') },
        { name: 'drop', value: '/memory drop ', submit: false, desc: d('commands.memoryProfileDrop') },
        { name: 'promote', value: '/memory promote ', submit: false, desc: d('commands.memoryProfilePromote') },
        { name: 'health', value: '/memory health', desc: '查看记忆健康与送达/采纳统计' },
        { name: 'adoption', value: '/memory adoption', desc: '查看记忆送达与采纳观测明细' },
      ],
    },
    { name: '/init', desc: d('commands.memoryInit') },
    {
      name: '/subagent',
      desc: d('commands.subagent'),
      children: [
        { name: 'on', value: '/subagent on', desc: d('commands.subagentOn') },
        { name: 'off', value: '/subagent off', desc: d('commands.subagentOff') },
        { name: 'status', value: '/subagent status', desc: d('commands.subagentStatus') },
      ],
    },
    {
      name: '/fe',
      desc: d('commands.fe'),
      children: [
        { name: 'on', value: '/fe on', desc: d('commands.feOn') },
        { name: 'off', value: '/fe off', desc: d('commands.feOff') },
        { name: 'status', value: '/fe status', desc: d('commands.feStatus') },
      ],
    },
    {
      name: '/cu',
      desc: d('commands.cu'),
      children: [
        { name: 'on', value: '/cu on', desc: d('commands.cuOn') },
        { name: 'off', value: '/cu off', desc: d('commands.cuOff') },
        { name: 'status', value: '/cu status', desc: d('commands.cuStatus') },
      ],
    },
    {
      name: '/flow',
      desc: d('commands.flow'),
      children: [
        { name: 'list', value: '/flow list', desc: d('commands.flowList') },
        { name: 'show', value: '/flow show ', submit: false, desc: d('commands.flowShow') },
        { name: 'save', value: '/flow save ', submit: false, desc: d('commands.flowSave') },
        { name: 'run', value: '/flow run ', submit: false, desc: d('commands.flowRun') },
      ],
    },
    {
      name: '/mcp',
      desc: d('commands.mcp'),
      children: [
        { name: 'on', value: '/mcp on', desc: d('commands.mcpOn') },
        { name: 'off', value: '/mcp off', desc: d('commands.mcpOff') },
        { name: 'status', value: '/mcp status', desc: d('commands.mcpStatus') },
      ],
    },
    { name: '/theme', desc: d('commands.theme') },
    {
      name: '/model',
      desc: d('commands.model'),
      children: [
        { name: 'configure', value: '/model', desc: d('commands.modelConfigure') },
        { name: 'switch', value: '/model switch', desc: d('commands.modelSwitch') },
        { name: 'list', value: '/model list', desc: d('commands.modelList') },
        { name: 'show', value: '/model show', desc: d('commands.modelShow') },
        { name: 'use <name>', value: '/model use ', submit: false, desc: d('commands.modelUse') },
        { name: 'delete <name>', value: '/model delete ', submit: false, desc: d('commands.modelDelete') },
      ],
    },
    {
      name: '/provider',
      desc: d('commands.provider'),
      children: [
        { name: 'list', value: '/provider list', desc: d('commands.providerList') },
        { name: 'add', value: '/provider add', desc: d('commands.providerAdd') },
        { name: 'models <id>', value: '/provider models ', submit: false, desc: d('commands.providerModels') },
        { name: 'edit <id>', value: '/provider edit ', submit: false, desc: d('commands.providerEdit') },
        { name: 'remove <id>', value: '/provider remove ', submit: false, desc: d('commands.providerRemove') },
      ],
    },
    {
      name: '/router',
      desc: d('commands.router'),
      children: [
        { name: 'status', value: '/router', desc: d('commands.routerStatus') },
        { name: 'on', value: '/router on', desc: d('commands.routerOn') },
        { name: 'off', value: '/router off', desc: d('commands.routerOff') },
        { name: 'llm', value: '/router llm', desc: d('commands.routerLlm') },
        { name: 'jev', value: '/router jev', desc: d('commands.routerJev') },
        { name: 'test', value: '/router test', desc: d('commands.routerTest') },
      ],
    },
    {
      name: '/mode',
      desc: d('commands.mode'),
      children: [
        { name: 'plan', value: '/plan', desc: d('commands.modePlan') },
        { name: 'auto', value: '/auto', desc: d('commands.modeAuto') },
      ],
    },
    {
      name: '/pet',
      desc: d('commands.pet'),
      children: [
        { name: 'toggle', value: '/pet', desc: d('commands.petToggle') },
        { name: 'skin', value: '/pet skin', desc: d('commands.petSkin') },
        { name: 'quit', value: '/pet quit', desc: d('commands.petQuit') },
      ],
    },
    {
      name: '/image',
      desc: d('commands.image'),
      children: [
        { name: 'attach <path>', value: '/image ', submit: false, desc: d('commands.imageAttach') },
        { name: 'clip', value: '/image clip', desc: d('commands.imageClip') },
        { name: 'list', value: '/image list', desc: d('commands.imageList') },
        { name: 'clear', value: '/image clear', desc: d('commands.imageClear') },
      ],
    },
    {
      name: '/language',
      desc: d('commands.language'),
      children: [
        { name: 'zh-CN', value: '/language zh-CN', desc: d('commands.languageZh') },
        { name: 'en', value: '/language en', desc: d('commands.languageEn') },
      ],
    },
    {
      name: '/upgrade',
      desc: d('commands.upgrade'),
      children: [
        { name: 'now', value: '/upgrade', desc: d('commands.upgradeNow') },
        { name: 'check', value: '/upgrade check', desc: d('commands.upgradeCheck') },
        { name: 'status', value: '/upgrade status', desc: d('commands.upgradeStatus') },
      ],
    },
  ];
}

/** 从菜单树递归生成 /help 内容；叶子 value 与菜单路径不同则同时展示真实命令。 */
export function slashHelpLines(nodes: SlashCommand[] = buildSlashCommands(), parentPath = '', depth = 0): string[] {
  const lines: string[] = [];
  for (const node of nodes) {
    const menuPath = parentPath ? `${parentPath} ${node.name}` : node.name;
    const isBranch = Boolean(node.children?.length);
    const actual = node.value?.trimEnd();
    const mapping = actual && actual !== menuPath ? ` ${ui.dim}→ ${actual}${ui.reset}` : '';
    const marker = isBranch ? ` ${ui.dim}›${ui.reset}` : '';
    lines.push(
      `${'  '.repeat(depth)}${ui.accent}${menuPath}${ui.reset}${marker}${mapping}  ${ui.dim}${node.desc}${ui.reset}`,
    );
    if (node.children?.length) lines.push(...slashHelpLines(node.children, menuPath, depth + 1));
  }
  return lines;
}

/** chat 常见错误类别 → 中文引导文案的 i18n 键(识别不出的错误不走这张表,保留原始诊断)。 */
export const LLM_ERROR_HINT_KEYS: Record<ChatErrorKind, TranslationKey> = {
  auth: 'repl.llmAuthError',
  quota: 'repl.llmQuotaError',
  timeout: 'repl.llmTimeoutError',
  network: 'repl.llmNetworkError',
  context: 'repl.llmContextError',
  server: 'repl.llmServerError',
};

/** /help 的分组:按使用场景归组,组内保持菜单树顺序。未列入的顶层命令兜底进「其他」。 */
export const HELP_GROUPS: { key: TranslationKey; names: string[] }[] = [
  { key: 'help.groupFrequent', names: ['/help', '/clear', '/cd', '/context', '/compact', '/resume', '/model'] },
  {
    key: 'help.groupSession',
    names: ['/fork', '/sessions', '/rollback', '/usage', '/memory', '/skills', '/skill', '/init'],
  },
  {
    key: 'help.groupConfig',
    names: [
      '/mode',
      '/subagent',
      '/fe',
      '/mcp',
      '/router',
      '/mail',
      '/theme',
      '/pet',
      '/image',
      '/language',
      '/upgrade',
    ],
  },
];

/**
 * 菜单树里全部可用命令名(含分支路径与叶子的真实命令),供未知命令纠错建议用。
 * /quit、/frontend 确实可用但没登记进菜单树,单独补上——否则用户照提示打了却仍被判未知。
 */
export function knownCommandNames(): string[] {
  const out: string[] = [];
  const walk = (nodes: SlashCommand[], parent: string): void => {
    for (const node of nodes) {
      const path = parent ? `${parent} ${node.name}` : node.name;
      out.push(path);
      const actual = node.value?.trim();
      if (actual) out.push(actual.split(/\s+/)[0]);
      if (node.children?.length) walk(node.children, path);
    }
  };
  walk(buildSlashCommands(), '');
  out.push('/quit', '/frontend');
  return [...new Set(out)];
}

/**
 * 是否"长得像一条斜杠命令":单个前导 / + 词字符(字母开头,可含数字/下划线/连字符)。
 * 用来把 /hepl 这类拼写错误与 /tmp/foo、/src/index.ts:12:5 这类路径区分开——
 * 后者在编码 agent 里很常见,同样以 / 开头,绝不能被当成命令拦下。
 */
export function isCommandShape(cmd: string): boolean {
  return /^\/[A-Za-z][\w-]*$/.test(cmd);
}

/** Levenshtein 距离(标准 DP)。短命令字符串,直接两行数组滚动即可。 */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(
        prev[j] + 1, // 删
        cur[j - 1] + 1, // 插
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), // 替换/相同
      );
    }
    prev = cur;
  }
  return prev[b.length];
}

/** 未知命令的纠错建议:返回编辑距离最近且在阈值内的命令名,没有则 null(不要瞎猜)。 */
export function suggestCommand(input: string): string | null {
  // 阈值随长度放宽,但对短命令保持严格:/hepl(5) vs /help 距离 2 → 命中;
  // /x(2) 不该被建议成任何东西。
  const threshold = Math.max(1, Math.ceil(input.length / 3));
  let best: string | null = null;
  let bestDist = Infinity;
  for (const name of knownCommandNames()) {
    if (name === input) continue; // 别建议"你自己"(分支节点如 /mode 也在候选里)
    const d = editDistance(input, name);
    if (d < bestDist) {
      bestDist = d;
      best = name;
    }
  }
  return bestDist <= threshold ? best : null;
}

/** 主题名 → 本地化描述。 */
export function themeDescription(name: string): string {
  const key = `theme.${name}` as TranslationKey;
  return name in
    {
      default: 1,
      light: 1,
      solarized: 1,
      gruvbox: 1,
      nord: 1,
      orange: 1,
      rose: 1,
      emerald: 1,
      amber: 1,
      lavender: 1,
      sunset: 1,
    }
    ? t(key)
    : '';
}

/** /model 预设后端：同时声明原生协议；旧服务继续走 OpenAI-compatible。 */
export const MODEL_PRESETS: {
  label: string;
  provider: 'openai' | 'anthropic';
  baseURL: string;
  model: string;
  window: number;
  anthropicPromptCache: boolean;
}[] = [
  {
    label: '自定义 base_url',
    provider: 'openai',
    baseURL: '',
    model: '',
    window: DEFAULT_CONTEXT_WINDOW_TOKENS,
    anthropicPromptCache: false,
  },
];

/** apiKey 脱敏:只露末 4 位,前面打星号(显示用,绝不把明文 key 写进内容区)。 */
export function maskKey(k: string): string {
  if (!k) return '(未设置)';
  if (k.length <= 8) return '****';
  return `${'='.repeat(Math.min(k.length - 4, 20))}${k.slice(-4)}`;
}
