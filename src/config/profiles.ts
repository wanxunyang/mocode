/**
 * 工具能力分组的叶子模块。模式(profile)决定暴露哪些工具簇，各簇再由 env 开关做
 * capability gate：`MEMORY_ENABLED` / `MOCODE_FRONTEND_TOOLS_ENABLED` /
 * `MOCODE_COMPUTER_USE_ENABLED` / `MOCODE_SUBAGENT_ENABLED`。
 * 本模块零业务依赖，供 config/llm 安全共享。
 */

/** 工具簇:按职责把内置工具分组,模式由簇组合而成。 */
export type ToolGroup =
  | 'core-read'
  | 'core-write'
  | 'agent-meta'
  | 'web'
  | 'frontend'
  | 'computer'
  | 'memory'
  | 'subagent'
  | 'media'
  | 'extras';

export type ProfileName = 'coding' | 'frontend' | 'computer-use' | 'research' | 'full';

/**
 * 工具簇 → 工具名。新增工具时归到对应簇;一个工具只属一个簇。
 * 图片读取由 read_file 的魔数嗅探分支覆盖(原 view_image 已并入):文本/图片分流,
 * 工具产生的即时视觉结果通过 modelAttachments 直接回灌。screenshot 留 frontend(抓整个
 * 桌面,隐私敏感,主要服务前端联调)。
 * 延迟层工具由 DEFERRED_TOOL_METADATA 派生：frontend/computer/memory/subagent/extras
 * 五簇默认不进每步 schema，完整 schema 由 search_tools 返回，执行统一经 defer_execute。
 */
export const TOOL_GROUPS: Record<ToolGroup, readonly string[]> = {
  'core-read': ['read_file', 'glob', 'grep'],
  'core-write': ['write_file', 'edit_file', 'run_command'],
  'agent-meta': ['plan_update', 'note_append', 'ask_human', 'use_skill', 'run_skill'],
  web: ['web_search', 'web_fetch'],
  frontend: ['browser', 'screenshot'],
  computer: ['computer', 'run_flow'],
  memory: ['memory', 'session_search'],
  subagent: ['sub-agent'],
  media: ['generate_image', 'generate_video'],
  extras: ['dev_server', 'code_review', 'render_ui', 'arena', 'message_bus'],
};

/**
 * 延迟层（deferred）工具的元数据：名字 → 一句摘要 + 中英文检索别名。
 * 名字列表即延迟工具全集，也是系统提示与 search_tools 描述的唯一来源。
 */
export const DEFERRED_TOOL_METADATA: Record<string, { summary: string; aliases: readonly string[] }> = {
  generate_image: {
    summary: 'generate an image from a prompt and save it in the workspace',
    aliases: ['生图', '图片', '绘图', '画图', 'image'],
  },
  generate_video: {
    summary: 'generate a video or resume a video generation task',
    aliases: ['视频', '动画', '生视频', 'video'],
  },
  browser: {
    summary: 'control Chromium: prefer DOM selectors and page text before visual capture; inspect console and network',
    aliases: ['浏览器', '网页', '前端', '自动化', 'page', 'dom', 'console', 'network'],
  },
  screenshot: {
    summary: 'capture desktop-wide visuals; prefer computer window screenshots for a specific app',
    aliases: ['截图', '屏幕', '桌面', 'capture', 'screen', 'ui'],
  },
  computer: {
    summary:
      'control native apps with mouse and keyboard; UIA inspect for text and controls; window screenshot for color, layout or custom canvas',
    aliases: ['桌面', '键鼠', '鼠标', '键盘', '自动化', '应用', 'click', 'type', 'uia', 'desktop'],
  },
  run_flow: {
    summary: 'replay a recorded desktop flow by name',
    aliases: ['流程', '录制', '回放', '桌面流程', 'flow', 'playback', 'record'],
  },
  'sub-agent': {
    summary: 'spawn a parallel worker sharing your context; returns only its summary',
    aliases: ['子代理', '并行', '委派', '子任务', 'subagent', 'delegate', 'worker', 'parallel'],
  },
  memory: {
    summary: 'cross-session memory store: search, save, update, forget, graph',
    aliases: ['记忆', '长期记忆', '偏好', '约定', 'remember', 'recall', 'graph', 'store'],
  },
  session_search: {
    summary: 'search archived past sessions in this workspace by keyword',
    aliases: ['历史会话', '会话', '归档', '搜索历史', 'session', 'history', 'archive'],
  },
  code_review: {
    summary:
      'independent background code review of selected Git repositories or task changes; completion wakes the originating agent',
    aliases: [
      '代码审查',
      '代码评审',
      '代码检查',
      '后台审查',
      '审查暂存区',
      '审查变更',
      '修复复核',
      '联合审查',
      '多仓库',
      'review',
      'staged',
      'follow-up',
    ],
  },
  dev_server: {
    summary: 'run a long-lived background process and read its logs or stop it',
    aliases: ['后台', '服务', '进程', '长驻', '日志', 'server', 'background', 'logs', 'stop'],
  },
  render_ui: {
    summary: 'render an HTML snippet as a live preview inside the app',
    aliases: ['界面', '预览', '原型', 'html', 'ui', 'preview', 'prototype', 'demo'],
  },
  arena: {
    summary: 'run the same task N times in parallel and judge-rank the candidates',
    aliases: ['候选', '对比', '择优', '并行', 'judge', 'compare', 'best', 'parallel'],
  },
  message_bus: {
    summary: 'async persistent messaging between named bots for durable hand-offs',
    aliases: ['消息', '总线', '通信', '交接', 'bot', 'send', 'inbox', 'message', 'handoff'],
  },
};

/** 按需簇（延迟层）名字；media 簇按类别单独判定可用性，其余按 env gate。 */
export type DeferredGroupName = 'frontend' | 'computer' | 'subagent' | 'memory' | 'extras' | 'media';

/** 延迟簇全集：顺序即 deferredGroupForTool 的遍历顺序。 */
export const DEFERRED_GROUP_NAMES: readonly DeferredGroupName[] = [
  'frontend',
  'computer',
  'subagent',
  'memory',
  'extras',
  'media',
];

/** 工具名 → 所属按需簇；常驻工具返回 undefined。 */
export function deferredGroupForTool(toolName: string): DeferredGroupName | undefined {
  for (const group of DEFERRED_GROUP_NAMES) {
    if (TOOL_GROUPS[group].includes(toolName)) return group;
  }
  return undefined;
}

/** 延迟工具名全集（系统提示 / 禁用集合 / defer_execute 判定共用）。 */
export const DEFERRED_TOOL_NAMES: readonly string[] = Object.keys(DEFERRED_TOOL_METADATA);

export function deferredToolSummary(name: string): string {
  return DEFERRED_TOOL_METADATA[name]?.summary ?? name;
}

/** 延迟工具清单：`name: summary; …`。传 names 可只列当前可用工具。 */
export function describeDeferredTools(names: readonly string[] = DEFERRED_TOOL_NAMES): string {
  return names.map((name) => `${name}: ${deferredToolSummary(name)}`).join('; ');
}

/** 对 name / summary / aliases 做大小写不敏感的子串匹配，多词取并集（中英文皆可）。 */
export function searchDeferredToolNames(queries: readonly string[]): string[] {
  const terms = queries.map((query) => query.trim().toLowerCase()).filter(Boolean);
  if (terms.length === 0) return [];
  return DEFERRED_TOOL_NAMES.filter((name) => {
    const meta = DEFERRED_TOOL_METADATA[name];
    const haystack = [name, meta.summary, ...meta.aliases].join(' ').toLowerCase();
    return terms.some((term) => haystack.includes(term));
  });
}

// ── 静态 profile ─────────────────────────────────────────────────────────
/** 模式 → 包含的工具簇。保留旧 profile 数据仅供迁移期兼容；主 Agent 直接用 registry 全量 − env gate。 */
export const PROFILE_GROUPS: Record<ProfileName, readonly ToolGroup[]> = {
  // 默认:写码 + 联网检索,无浏览器自动化/桌面/记忆,兼顾日常效率与 token 成本。
  coding: ['core-read', 'core-write', 'agent-meta', 'web'],
  // 前端联调:coding 能力 + 结构化 browser/dev_server/独立 screenshot。
  frontend: ['core-read', 'core-write', 'agent-meta', 'web', 'frontend'],
  // 通用桌面 GUI 操控:coding 能力 + 自带视觉闭环的 computer;不等价包含 frontend。
  'computer-use': ['core-read', 'core-write', 'agent-meta', 'web', 'computer'],
  // 项目源码只读调研:不直接暴露 core-write;仍可写 session note/memory,skill 有独立执行语义。
  research: ['core-read', 'agent-meta', 'web', 'memory'],
  // 全量:所有簇。
  full: [
    'core-read',
    'core-write',
    'agent-meta',
    'web',
    'frontend',
    'computer',
    'memory',
    'subagent',
    'extras',
    'media',
  ],
};

export const PROFILE_NAMES = Object.keys(PROFILE_GROUPS) as ProfileName[];

export function isProfileName(v: unknown): v is ProfileName {
  return typeof v === 'string' && (PROFILE_NAMES as string[]).includes(v);
}

/** 模式包含的工具名集合。 */
export function getProfileToolNames(profile: ProfileName): Set<string> {
  const out = new Set<string>();
  for (const g of PROFILE_GROUPS[profile]) {
    for (const name of TOOL_GROUPS[g]) out.add(name);
  }
  return out;
}

/** 某模式是否含某簇(派生查询的单一事实源)。 */
export function profileHasGroup(profile: ProfileName, group: ToolGroup): boolean {
  return PROFILE_GROUPS[profile].includes(group);
}
