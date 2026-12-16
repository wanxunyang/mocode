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
  | 'extras';

export type ProfileName = 'coding' | 'frontend' | 'computer-use' | 'research' | 'full';

/**
 * 工具簇 → 工具名。新增工具时归到对应簇;一个工具只属一个簇。
 * 图片读取由 read_file 的魔数嗅探分支覆盖(原 view_image 已并入):文本/图片分流,
 * 工具产生的即时视觉结果通过 modelAttachments 直接回灌。screenshot 留 frontend(抓整个
 * 桌面,隐私敏感,主要服务前端联调)。
 * extras 是按需簇:低频/场景化工具(后台进程、UI 预览、arena、消息总线)默认不进
 * 工具面,与 frontend/computer/subagent/memory 一样由 add_tool_groups 加载。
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
  extras: ['dev_server', 'render_ui', 'arena', 'message_bus'],
};

/** 默认不暴露、由 add_tool_groups 按需加载的工具簇（叶子模块定义，供系统提示与工具描述共用）。 */
export const ON_DEMAND_GROUPS = ['frontend', 'computer', 'subagent', 'memory', 'extras'] as const;
export type OnDemandGroup = (typeof ON_DEMAND_GROUPS)[number];

/** 按需工具的简短用途说明：模型在加载前只能看到这一句，不是完整 schema。 */
export const ON_DEMAND_TOOL_DESCRIPTIONS: Record<string, string> = {
  browser: 'control a real Chromium page: navigate, click, fill, read text, console and network',
  screenshot: 'capture the desktop as visual input for UI state, dialogs or rendering problems',
  computer: 'drive native desktop apps with mouse/keyboard and the UIA element tree',
  run_flow: 'replay a recorded desktop flow by name',
  'sub-agent': 'spawn a parallel worker sharing your context; returns only its summary',
  memory: 'cross-session memory store: search, save, update, forget, graph',
  session_search: 'search archived past sessions in this workspace by keyword',
  dev_server: 'run a long-lived background process and read its logs or stop it',
  render_ui: 'render an HTML snippet as a live preview inside the app',
  arena: 'run the same task N times in parallel and judge-rank the candidates',
  message_bus: 'async persistent messaging between named bots for durable hand-offs',
};

/** 拼装 `frontend (browser: …; screenshot: …), …`：系统提示与 add_tool_groups 描述共用这一份。 */
export function describeOnDemandGroups(): string {
  return ON_DEMAND_GROUPS.map((group) => {
    const members = TOOL_GROUPS[group].map((name) => {
      const desc = ON_DEMAND_TOOL_DESCRIPTIONS[name];
      return desc ? `${name}: ${desc}` : name;
    });
    return `${group} (${members.join('; ')})`;
  }).join(', ');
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
  full: ['core-read', 'core-write', 'agent-meta', 'web', 'frontend', 'computer', 'memory', 'subagent', 'extras'],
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
