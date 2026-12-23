/**
 * 工具行的共享渲染核心 —— 桌面 renderer.ts 与手机共享 bundle 的唯一事实源。
 *
 * 这里只放「与宿主无关」的部分：工具名→图标/动词、入参→对象文本、结局判定、
 * diff 摘要、折叠行绘制。文案一律由调用方注入（labels），本模块不依赖 i18n 运行时。
 * 桌面与手机共用同一份 DOM 结构与类名（tool-entry / tool-group / tool-phase …），
 * 样式也共用（style.css 的 tool-* / md-* / diff-* 规则原样进手机 bundle）。
 */
import { buildFileChange, renderFileChangeHtml, summarizeFileChange, type FileChangeLabels } from './diff-view.js';
import type { ToolOutcomeInfo } from './tool-view.js';
import { mountIcons } from './icons.js';

export interface ToolRenderLabels {
  /** 工具动词：tool.<name> 译文；memory_* 统一用 memory。 */
  toolLabel: (name: string) => string;
  memory: string;
  /** 可爱活动前缀候选池：探索类 / 其余工具各一组，每个集合随机挑一条。 */
  phaseExplore: string[];
  phaseWork: string[];
  /** 整组完成后的汇总标题（执行了 N 个工具调用）。 */
  ranTools: (n: number) => string;
  /** 汇总行右侧的项数（N 项）。 */
  groupItems: (n: number) => string;
  /** 无专属文案时的工具通称。 */
  toolGeneric: string;
  running: string;
  done: string;
  failed: string;
  args: string;
  result: string;
  truncated: string;
  lines: (n: number) => string;
  changedFiles: (n: number) => string;
  diff: FileChangeLabels;
}

/** 工具名 → 折叠行上的图标。标签在调用时按当前语言实时翻译（见 toolMeta）。 */
export const TOOL_ICONS: Record<string, string> = {
  read_file: 'files', write_file: 'edit', edit_file: 'edit', run_command: 'terminal',
  grep: 'search', glob: 'search', web_search: 'globe', web_fetch: 'globe',
  browser: 'layout', computer: 'layout', screenshot: 'image', view_image: 'image',
  'sub-agent': 'spark-bot', use_skill: 'sparkles', run_skill: 'sparkles',
  plan_update: 'check', note_append: 'edit', ask_human: 'user', dev_server: 'loader',
  render_ui: 'layout',
};

export function toolMeta(name: string, labels: ToolRenderLabels): { label: string; icon: string } {
  if (name.startsWith('memory_')) return { label: labels.memory, icon: 'sparkles' };
  if (name in TOOL_ICONS) return { label: labels.toolLabel(name), icon: TOOL_ICONS[name]! };
  return { label: name, icon: 'wrench' };
}

/** 每个工具最有信息量的那个入参 key —— 折叠行上展示的值。 */
export const TOOL_ARG_KEYS: Record<string, string[]> = {
  read_file: ['path', 'file_path', 'file'],
  write_file: ['path', 'file_path', 'file'],
  edit_file: ['path', 'file_path', 'file'],
  run_command: ['command'],
  grep: ['pattern'],
  glob: ['pattern'],
  web_search: ['query'],
  web_fetch: ['url'],
  render_ui: ['title'],
};

export function clip(value: string, max: number): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** 入参里带文件路径的工具 —— 折叠行上的路径因此可以点开预览。 */
const FILE_PATH_TOOLS = new Set(['read_file', 'write_file', 'edit_file']);

/** 取工具入参里的**原始**文件路径（不截断）。展示用的那份会被 clip，拿去打开文件就找不到目标了。 */
export function toolFilePath(name: string, args: string): string {
  if (!FILE_PATH_TOOLS.has(name) || !args.trim()) return '';
  let parsed: Record<string, unknown> | null = null;
  try {
    const value = JSON.parse(args) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch { return ''; }
  if (!parsed) return '';
  for (const key of TOOL_ARG_KEYS[name] ?? ['path']) {
    const value = parsed[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** 折叠行上的"对象"文本:路径 / 命令 / 关键词等,让工具行不只是一个工具名。 */
const TOOL_ARG_KEYS_DEFAULT = ['path', 'file', 'filePath', 'command', 'query', 'pattern', 'url', 'name', 'target'];
export function toolTargetText(name: string, args: string): string {
  const raw = args.trim();
  if (!raw) return '';
  let parsed: Record<string, unknown> | null = null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch { /* 非 JSON 入参按纯文本处理 */ }
  if (parsed) {
    for (const key of TOOL_ARG_KEYS[name] ?? TOOL_ARG_KEYS_DEFAULT) {
      const value = parsed[key];
      if (typeof value === 'string' && value) return clip(value, 120);
    }
    const first = Object.values(parsed).find((value) => typeof value === 'string' && value);
    if (typeof first === 'string' && first) return clip(first, 120);
  }
  return clip(raw, 120);
}

export function toolText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

/** 读取/搜索类工具 → 折叠行前缀「探索中」，其余 →「工作中」。 */
export const EXPLORE_TOOLS = new Set(['read_file', 'grep', 'glob', 'web_search', 'web_fetch', 'view_image', 'session_search']);

/** 文件编辑类工具不进「工具调用集合」:改了什么必须让用户第一眼看到,不能埋进组里。 */
export const STANDALONE_TOOLS = new Set(['write_file', 'edit_file', 'render_ui']);

/** 这些前缀由 tool-runtime 的错误出口产出；仅在拿不到结构化 status 时作为兜底判据。 */
const TOOL_ERROR_PREFIXES = ['错误:', 'Error:', 'CHANGE_CONFLICT', 'EXECUTION_ERROR'];

export function looksLikeToolError(output: string): boolean {
  return TOOL_ERROR_PREFIXES.some((prefix) => output.startsWith(prefix));
}

export function toolOutcomeInfo(payload: Record<string, unknown>): ToolOutcomeInfo {
  const info: ToolOutcomeInfo = {};
  if (typeof payload.status === 'string') info.status = payload.status;
  if (typeof payload.code === 'string') info.code = payload.code;
  if (Array.isArray(payload.changedFiles)) info.changedFiles = payload.changedFiles.map(String);
  if (typeof payload.editStartLine === 'number') info.editStartLine = payload.editStartLine;
  if (typeof payload.preWriteOld === 'string') info.preWriteOld = payload.preWriteOld;
  if (Array.isArray(payload.multiHunks)) {
    info.multiHunks = (payload.multiHunks as unknown[])
      .map((raw) => {
        if (!raw || typeof raw !== 'object') return null;
        const hunk = raw as Record<string, unknown>;
        if (typeof hunk.oldStr !== 'string' || typeof hunk.newStr !== 'string') return null;
        return { oldStr: hunk.oldStr, newStr: hunk.newStr, startLine: Number(hunk.startLine) || 1 };
      })
      .filter((hunk): hunk is { oldStr: string; newStr: string; startLine: number } => hunk !== null);
  }
  return info;
}

/** 工具是否失败：结构化 status 优先，旧版 host 才退回字符串前缀。 */
export function toolFailed(info: ToolOutcomeInfo, output: string): boolean {
  if (info.status) return info.status !== 'success';
  return looksLikeToolError(output);
}

/**
 * edit_file / write_file 的展开区：能还原去向就展示 diff 视图，否则回退原始参数 JSON。
 * 只算「改动量」，HTML 交给 build 惰性构建（折叠行要 +3 -1，展开区没人看）。
 */
export function fileChangeDetail(
  name: string,
  args: string,
  output: string,
  info: ToolOutcomeInfo,
  labels: ToolRenderLabels,
): { build: () => string; added: number; removed: number } | null {
  if (name !== 'edit_file' && name !== 'write_file') return null;
  if (!args || toolFailed(info, output)) return null;
  const change = buildFileChange(name, args, {
    editStartLine: info.editStartLine,
    preWriteOld: info.preWriteOld ?? null,
    multiHunks: info.multiHunks,
  });
  if (!change) return null;
  const stats = summarizeFileChange(change) ?? { added: 0, removed: 0 };
  const build = (): string => renderFileChangeHtml(change, labels.diff);
  return { build, added: stats.added, removed: stats.removed };
}

/**
 * 集合的折叠行：还有工具在跑时跟随最新一次调用；整组跑完后切回汇总统计
 * （执行了 N 个工具调用 + 类型短语 + 总耗时）。可爱前缀两种形态都常驻。
 */
export function paintToolGroup(group: HTMLElement, labels: ToolRenderLabels): void {
  const entries = Array.from(group.querySelectorAll<HTMLDetailsElement>(':scope > .tool-group-body > details.tool-entry'));
  const latest = entries[entries.length - 1];
  if (!latest) return;
  const summary = group.querySelector<HTMLElement>(':scope > summary');
  if (!summary) return;
  const running = entries.filter((entry) => entry.classList.contains('tool-running'));
  // 可爱前缀常驻：任何工具、运行中或已完成都展示一条。同一最新工具期间保持稳定
  // （tool_output 高频重绘不能每次都换词）；新工具接棒时才重新随机挑一条。
  if (group.dataset.phaseCount !== String(entries.length) || !group.dataset.phase) {
    const pool = EXPLORE_TOOLS.has(latest.dataset.toolName ?? '') ? labels.phaseExplore : labels.phaseWork;
    group.dataset.phase = pool[Math.floor(Math.random() * pool.length)] ?? '';
    group.dataset.phaseCount = String(entries.length);
  }
  if (running.length) {
    const latestSummary = latest.querySelector<HTMLElement>(':scope > summary');
    if (!latestSummary) return;
    // 直接复用单行工具卡已经生成并转义过的摘要，避免集合行另维护一套参数与状态口径。
    summary.innerHTML = latestSummary.innerHTML;
    // 运行中图标统一换成转圈 loader：各工具自己的图标（终端方块、文件页…）是静止的，
    // 终端类工具运行时折叠行上根本看不到「圈」；换成 loader + CSS spin 才能真转起来。
    const kind = summary.querySelector('.tool-kind');
    if (kind) kind.outerHTML = '<span class="tool-kind" data-icon="loader"></span>';
  } else {
    // 整组完成（agent 开始说话）：回到汇总形态，一眼看出这一组干了多少活。
    const counts = new Map<string, number>();
    for (const entry of entries) {
      const label = entry.dataset.toolLabel ?? labels.toolGeneric;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const phrase = clip([...counts].map(([label, n]) => (n > 1 ? `${label} ×${n}` : label)).join(' · '), 64);
    const startedAt = Number(group.dataset.startTime ?? 0);
    const elapsed = startedAt && group.dataset.hadRunning === '1' ? Date.now() - startedAt : null;
    const timing = elapsed !== null && elapsed >= 1000 ? `${(elapsed / 1000).toFixed(1)}s · ` : '';
    summary.innerHTML = `<span class="tool-chevron" data-icon="chevron-right"></span>
  <span class="tool-kind" data-icon="wrench"></span>
  <span class="tool-name">${escapeHtml(labels.ranTools(entries.length))}</span>
  ${phrase ? `<span class="tool-target" title="${escapeHtml(phrase)}">${escapeHtml(phrase)}</span>` : ''}
  <span class="tool-meta">${timing}${escapeHtml(labels.groupItems(entries.length))}</span>`;
  }
  if (group.dataset.phase) {
    summary.querySelector('.tool-name')?.insertAdjacentHTML('beforebegin', `<span class="tool-phase">${escapeHtml(group.dataset.phase)}</span>`);
  }
  mountIcons(summary);
  group.classList.toggle('tool-group-running', running.length > 0);
  group.classList.toggle('tool-group-failed', entries.some((entry) => entry.classList.contains('tool-failed')));
}

const ESCAPE: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function escapeHtml(text: string): string {
  return String(text ?? '').replace(/[&<>"']/g, (ch) => ESCAPE[ch]!);
}

export interface ToolEntryOptions {
  name: string;
  args: string;
  output: string;
  completed: boolean;
  info: ToolOutcomeInfo;
  labels: ToolRenderLabels;
  /** 折叠行右侧状态（调用方按 tool-view 摘要/行数算好）。 */
  status: string;
  /** diff 摘要（+N/-N），无则空串。 */
  changeStat: string;
  /** 耗时前缀（"1.2s · "），无则空串。 */
  timing: string;
  failed: boolean;
  hasDetail: boolean;
  /** 桌面专属的联动入口 HTML（终端回填 / 文件链接）；手机传空。 */
  extraSummaryHtml?: string;
  targetHtml?: string;
}

/** 单行工具卡的 summary HTML —— 桌面与手机同一结构、同一类名。 */
export function toolSummaryHtml(opts: ToolEntryOptions): string {
  const meta = toolMeta(opts.name, opts.labels);
  return `<summary>
  <span class="tool-chevron" data-icon="chevron-right"></span>
  <span class="tool-kind" data-icon="${escapeHtml(meta.icon)}"></span>
  <span class="tool-name">${escapeHtml(meta.label)}</span>
  ${opts.targetHtml ?? ''}
  <span class="tool-meta">${opts.changeStat}${opts.completed ? '' : '<span class="tool-dot"></span>'}${opts.timing}${escapeHtml(opts.status)}</span>
  ${opts.extraSummaryHtml ?? ''}
</summary>`;
}

/** 原始参数 + 原文的兜底展开区（tool-view 解析不出时的朴素回退）。 */
export function toolFallbackHtml(args: string, output: string, labels: ToolRenderLabels): string {
  return [
    args ? `<section><span>${escapeHtml(labels.args)}</span><pre>${escapeHtml(args.slice(0, 2000))}</pre></section>` : '',
    output ? `<section><span>${escapeHtml(labels.result)}</span><pre>${escapeHtml(output.slice(0, 6000))}${output.length > 6000 ? `\n${escapeHtml(labels.truncated)}` : ''}</pre></section>` : '',
  ].join('');
}

/* ── 运行过程折叠（收口时把旁白+工具收成一行，只留结论） ── */

const PROCESS_SELECTOR = '.message-process';

/** host 可以是 .message 也可以是它的 .message-content（续写时手上只有后者）。 */
export function processContainerOf(host: HTMLElement): HTMLElement | null {
  if (host.classList.contains('message-process')) return host;
  return host.querySelector<HTMLElement>(`:scope > ${PROCESS_SELECTOR}`)
    ?? host.querySelector<HTMLElement>(`:scope > .message-content > ${PROCESS_SELECTOR}`);
}

/** 把折叠区里的节点按原顺序放回 .message-content。续写前必须拆开。 */
export function unfoldProcess(host: HTMLElement): void {
  const container = processContainerOf(host);
  const content = container?.parentElement;
  if (!container || !content) return;
  const body = container.querySelector('.message-process-body') ?? container;
  for (const node of Array.from(body.children)) content.insertBefore(node, container);
  container.remove();
}

export interface FoldProcessOptions {
  enabled: boolean;
  process: string;
  ranTools: (n: number) => string;
  narration: (n: number) => string;
  /** 成功收口的标题与耗时：给了就替换「运行过程 + 计数」。 */
  completedLabel?: string;
  elapsedMs?: number;
  elapsed?: (ms: number) => string;
}

/**
 * 收口时折叠过程：留最后一条正文在外面；纯工具轮整轮折成一行。
 * 自动压缩提示随过程折叠，改动卡片、错误行和独立系统提示留在外面。
 */
export function foldRunProcess(message: HTMLElement, opts: FoldProcessOptions): HTMLElement | null {
  unfoldProcess(message);
  if (!opts.enabled) return null;
  const content = message.querySelector<HTMLElement>(':scope > .message-content');
  if (!content) return null;
  const children = Array.from(content.children) as HTMLElement[];
  let lastText = -1;
  for (let i = children.length - 1; i >= 0; i -= 1) {
    if (children[i].classList.contains('text-block')) { lastText = i; break; }
  }
  // render_ui 的预览是「结果」而不是「过程」：收进折叠容器会被一起藏掉（卡片自动展开也看不见），
  // 与 .message-changes 同口径留在外面。
  const isUiPreview = (node: HTMLElement): boolean =>
    node.classList.contains('tool-entry') && node.dataset.toolName === 'render_ui';
  const isProcess = (node: HTMLElement): boolean =>
    !isUiPreview(node) && (node.classList.contains('text-block') || node.classList.contains('tool-group')
      || node.classList.contains('tool-entry') || node.classList.contains('run-notice'));
  const end = lastText < 0 ? children.length : lastText;
  const foldable = children.slice(0, end).filter(isProcess);
  if (foldable.length < 2) return null;
  const container = document.createElement('details');
  container.className = `tool-group ${PROCESS_SELECTOR.slice(1)}`;
  const body = document.createElement('div');
  body.className = 'tool-group-body message-process-body';
  container.append(body);
  foldable[0].before(container);
  for (const node of foldable) body.append(node);
  const tools = container.querySelectorAll('.tool-entry').length;
  const narrations = foldable.filter((node) => node.classList.contains('text-block')).length;
  const completed = Boolean(opts.completedLabel && opts.elapsedMs != null && opts.elapsed);
  const title = completed ? opts.completedLabel! : opts.process;
  const meta = completed
    ? opts.elapsed!(opts.elapsedMs!)
    : [tools ? opts.ranTools(tools) : null, narrations ? opts.narration(narrations) : null]
      .filter(Boolean).join(' · ');
  const summary = document.createElement('summary');
  summary.innerHTML = `<span class="tool-chevron" data-icon="chevron-right"></span>
  <span class="tool-kind" data-icon="sparkles"></span>
  <span class="tool-name">${escapeHtml(title)}</span>
  <span class="tool-meta">${escapeHtml(meta)}</span>`;
  container.prepend(summary);
  mountIcons(summary);
  const card = content.querySelector<HTMLElement>(':scope > .message-changes');
  if (card) content.append(card);
  return container;
}

export { mountIcons };