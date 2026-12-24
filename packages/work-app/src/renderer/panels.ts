/**
 * 面板视图（用量 / 记忆）。
 *
 * 会话管理**不是**面板：侧栏任务列表 + 「历史会话」分组已经覆盖「回到某条会话」，
 * 再开一个整页的会话管理是同一件事的第二套实现（2026-11 删掉）。
 * 回滚同样不是面板：语义绑在某条具体消息上，入口只在用户消息气泡上。
 *
 * 为什么单独一个模块：renderer.ts 已经 4500 行，而这几块共享同一套「发命令 → 等回执 →
 * 渲染」骨架。放在这里可以一处实现骨架，几块只写各自的展示。
 *
 * 依赖注入而不是直接 import：这些面板要用 renderer 里的 t / icon / escapeHtml / toast，
 * 但 renderer 又要 import 本模块的渲染入口 —— 直接互相 import 就成环了。
 *
 * 协议约定（host 侧见 src/host/stdio.ts）：
 *   - 请求 = 一条普通 HostCommand，但 **id 由渲染层生成**（不是任务 id）；
 *   - 回执 = 一个带同一 requestId 的事件（sessions_report / usage_report / …）；
 *   - 失败 = 带同一 requestId 的 error 信封。
 * 所以这里的 pending 表按 requestId 索引，与任务事件流完全隔离。
 */
import type { LocaleKey } from '../i18n/index.js';
import {
  GRAPH_HEIGHT,
  GRAPH_WIDTH,
  layoutGraph,
  memoryGraphSvg,
  neighborsOf,
  normalizeGraphInput,
  selectMemoryGraphView,
  type MemoryGraphInput,
  type MemoryGraphPoint,
} from './memory-graph.js';
import { attachMemoryGraphView, type MemoryGraphView } from './memory-graph-view.js';
import { discoverLinks } from './knowledge-links.js';

export type PanelKind = 'usage' | 'memory';

export interface PanelEnvelope {
  type: string;
  event?: string;
  requestId?: string;
  payload?: Record<string, unknown>;
  error?: string;
}

export interface PanelDeps {
  t: (key: LocaleKey, vars?: Record<string, string | number>) => string;
  icon: (name: string) => string;
  escapeHtml: (value: string) => string;
  toast: (level: 'info' | 'success' | 'warn' | 'error', text: string, durationMs?: number) => void;
  /** 当前查看的任务 id（面板命令都发到它的 host 上）。 */
  currentTaskId: () => string | undefined;
  /**
   * 当前任务的会话 id。session 口径的用量必须显式带上它：
   * 面板命令由懒启动的 host 处理，那时 host 进程内的 sessionId 还是空串。
   */
  currentSessionId: () => string | undefined;
  /** 会话被恢复/回滚后，让 renderer 重新按磁盘回放这个任务。 */
  reloadTask: (taskId: string) => void;
  openAnchorPath: (path: string, kind: 'file' | 'directory') => void;
  /** 把命令发到主进程（main 负责补 host 侧需要的路由，见 work:panel）。 */
  send: (command: Record<string, unknown>) => Promise<{ ok: boolean; message?: string }>;
}

/**
 * 面板回执事件名 —— 它们不归属任何任务，必须先于任务事件分发被拦下。
 *
 * rollback_report / rollback_applied 不在这里：GUI 的回滚只回滚对话，入口是消息气泡上的
 * 按钮（走主进程 rollbackSession，不经 host changeset），所以这两个回执没人等。
 */
const PANEL_EVENTS = new Set([
  'changes_report',
  'usage_report',
  'context_usage',
  'composer_catalog',
  'memory_report',
  'settings_state',
  'commit_message_report',
]);

/** 正在等回执的请求。key = 渲染层生成的 requestId。 */
const pending = new Map<
  string,
  { resolve: (envelope: PanelEnvelope) => void; timer: ReturnType<typeof setTimeout>; cleanup?: () => void }
>();
const REQUEST_TIMEOUT_MS = 20_000;
// 提交流程之外还有模型网络重试；真实 LLM 不能套用普通面板查询的 20 秒预算。
const COMMIT_MESSAGE_TIMEOUT_MS = 120_000;

let deps: PanelDeps | null = null;
let activeKind: PanelKind | null = null;

export function initPanels(injected: PanelDeps): void {
  deps = injected;
}

function need(): PanelDeps {
  if (!deps) throw new Error('Panels are not initialized.');
  return deps;
}

export function isPanelEvent(envelope: PanelEnvelope): boolean {
  if (typeof envelope.requestId !== 'string' || !pending.has(envelope.requestId)) return false;
  return envelope.type === 'error' || (typeof envelope.event === 'string' && PANEL_EVENTS.has(envelope.event));
}

/**
 * 分发面板回执。只认 pending 里的 requestId —— 别的（含任务事件）一律返回 false，
 * 调用方据此继续走任务事件流，不会把两套通道搅在一起。
 */
export function handlePanelEvent(envelope: PanelEnvelope): boolean {
  const id = envelope.requestId;
  if (typeof id !== 'string') return false;
  const waiter = pending.get(id);
  if (!waiter) return false;
  pending.delete(id);
  clearTimeout(waiter.timer);
  waiter.cleanup?.();
  waiter.resolve(envelope);
  return true;
}

/**
 * 发一条面板命令并等回执。
 *
 * 超时必须有：host 崩了 / 命令没被识别时不会有任何回执，没有兜底的话
 *「正在加载…」会永久挂在面板上。
 */
async function request(command: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<PanelEnvelope> {
  const api = need();
  const id = `panel-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const cancel = (envelope: PanelEnvelope): void => {
    const waiter = pending.get(id);
    if (!waiter) return;
    pending.delete(id);
    clearTimeout(waiter.timer);
    waiter.cleanup?.();
    if (command.type === 'commit_message') {
      // 回执取消是尽力而为；关闭面板后没有接收错误提示的上下文。
      void api.send({ type: 'cancel_commit_message', id: `${id}-cancel`, targetId: id }).catch(() => {});
    }
    waiter.resolve(envelope);
  };
  if (options?.signal?.aborted) return { type: 'cancelled', requestId: id };
  const signal = options?.signal;
  const onAbort = (): void => cancel({ type: 'cancelled', requestId: id });
  const promise = new Promise<PanelEnvelope>((resolve) => {
    const timer = setTimeout(() => cancel({ type: 'error', error: api.t('panel.timeout'), requestId: id }),
      command.action === 'generate' ? 120000 : command.type === 'commit_message' ? COMMIT_MESSAGE_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
    pending.set(id, { resolve, timer, cleanup: () => signal?.removeEventListener('abort', onAbort) });
  });
  signal?.addEventListener('abort', onAbort, { once: true });
  const sent = await api.send({ ...command, id });
  if (!sent.ok) {
    const waiter = pending.get(id);
    if (waiter) {
      pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.cleanup?.();
      waiter.resolve({ type: 'error', error: sent.message ?? api.t('panel.failed'), requestId: id });
    }
  }
  return promise;
}

/** 输入栏上下文快照复用面板请求/回执配对，但不进入任何整页面板。 */
export function requestPanelCommand(command: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<PanelEnvelope> {
  return request(command, options);
}

function payloadOf(envelope: PanelEnvelope): Record<string, unknown> {
  return envelope.payload && typeof envelope.payload === 'object' ? envelope.payload : {};
}

/** 统一错误出口：面板里任何一个请求失败，都在容器顶部留一条可读的红色说明。 */
function errorOf(envelope: PanelEnvelope): string | null {
  if (envelope.type !== 'error') return null;
  return envelope.error ?? need().t('panel.failed');
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function tokenText(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

function whenText(iso: string): string {
  if (!iso) return '';
  const stamp = Date.parse(iso);
  if (!Number.isFinite(stamp)) return iso;
  const diff = Date.now() - stamp;
  if (diff < 60_000) return need().t('panel.justNow');
  if (diff < 3_600_000) return need().t('panel.minutesAgo', { n: Math.round(diff / 60_000) });
  if (diff < 86_400_000) return need().t('panel.hoursAgo', { n: Math.round(diff / 3_600_000) });
  return new Date(stamp).toLocaleDateString();
}

/** 面板骨架：顶部说明 + 内容区。四块面板共用。 */
function shell(title: string, hint: string, extra = ''): string {
  const api = need();
  return `<div class="settings-block panel-head"><div class="settings-block-head"><b>${api.escapeHtml(title)}</b><span>${api.escapeHtml(hint)}</span></div>${extra}</div>`;
}

function loading(): string {
  return `<p class="inspector-loading">${need().t('panel.loading')}</p>`;
}

function errorBlock(message: string): string {
  return `<p class="panel-error">${need().escapeHtml(message)}</p>`;
}

function emptyBlock(message: string): string {
  return `<p class="inspector-empty">${need().escapeHtml(message)}</p>`;
}

/* ────────────────────────────── 用量面板 ────────────────────────────── */

function usageTable(rows: Array<[string, string]>): string {
  const api = need();
  return `<div class="panel-kv">${rows
    .map(([label, value]) => `<div class="panel-kv-row"><span>${api.escapeHtml(label)}</span><b>${api.escapeHtml(value)}</b></div>`)
    .join('')}</div>`;
}

/** 大数字块：比键值行更适合「一眼看总量」，一块一个指标。 */
function usageTiles(tiles: Array<{ label: string; value: string; hint?: string }>): string {
  const api = need();
  return `<div class="usage-tiles">${tiles
    .map(
      (tile) =>
        `<div class="usage-tile"><span class="usage-tile-label">${api.escapeHtml(tile.label)}</span><b class="usage-tile-value">${api.escapeHtml(tile.value)}</b>${tile.hint ? `<span class="usage-tile-hint">${api.escapeHtml(tile.hint)}</span>` : ''}</div>`,
    )
    .join('')}</div>`;
}

/** 横向条形表：模型 / 工作空间 / 按天的对比，长度按各自最大值归一。 */
function usageBars(rows: Array<{ label: string; value: number; sub?: string }>): string {
  const api = need();
  if (!rows.length) return '';
  const max = rows.reduce((most, row) => Math.max(most, row.value), 0) || 1;
  return `<div class="usage-bars">${rows
    .map((row) => {
      const width = Math.max(2, Math.round((row.value / max) * 100));
      return `<div class="usage-bar-row"><span class="usage-bar-label" title="${api.escapeHtml(row.label)}">${api.escapeHtml(row.label)}</span><span class="usage-bar-track"><span class="usage-bar-fill" style="width:${width}%"></span></span><span class="usage-bar-value">${api.escapeHtml(tokenText(row.value))}</span>${row.sub ? `<span class="usage-bar-sub">${api.escapeHtml(row.sub)}</span>` : ''}</div>`;
    })
    .join('')}</div>`;
}

/* ── 用量图表：环形占比 + 日柱状 ──
 * renderer 没有打包器（见 work-app 的裸包名限制），引不进图表库；形状本身简单，
 * 圆环用 SVG 的 stroke-dasharray、柱子用 DOM，交互由 attachUsageCharts 挂。 */

/** 单个环形图最多 8 片：色板只有 8 色，尾部并成一块「其它」。 */
const USAGE_SLICES = 8;

interface UsagePiece { label: string; value: number; calls: number; sessions: number }

/**
 * 分类行裁到色板容量。
 *
 * 工作空间显示目录名而不是完整路径（图例一行放不下绝对路径）。
 */
function usagePieces(rows: Array<Record<string, unknown>>, labelKey: string): UsagePiece[] {
  const api = need();
  const pieces = rows
    .map((row) => {
      const raw = str(row[labelKey]);
      const short = raw.includes('\\') || raw.includes('/') ? raw.split(/[\\/]/).filter(Boolean).pop() ?? raw : raw;
      return { label: short, value: num(row.input) + num(row.output), calls: num(row.calls), sessions: num(row.sessions) };
    })
    .filter((row) => row.value > 0);
  if (pieces.length <= USAGE_SLICES) return pieces;
  const tail = pieces.slice(USAGE_SLICES - 1);
  return [
    ...pieces.slice(0, USAGE_SLICES - 1),
    {
      label: api.t('usage.others'),
      value: tail.reduce((sum, row) => sum + row.value, 0),
      calls: tail.reduce((sum, row) => sum + row.calls, 0),
      // 会话数不能相加（同一个会话会跨条目重复出现），「其它」只报调用数。
      sessions: 0,
    },
  ];
}

/**
 * 环形占比图：扇区与右侧图例都能点（键盘 Enter/Space 同样生效），点中时下方给出明细。
 *
 * 数据全部落在 DOM 的 data-* 上，attachUsageCharts 只读 DOM 回填明细 —— 重绘后不会出现
 * 「图是新的、明细还是上一份数据」。
 */
function usageDonut(rows: Array<Record<string, unknown>>, labelKey: string): string {
  const api = need();
  const pieces = usagePieces(rows, labelKey);
  if (!pieces.length) return '';
  const total = pieces.reduce((sum, piece) => sum + piece.value, 0) || 1;
  const R = 54;
  const C = 2 * Math.PI * R;
  let drawn = 0;
  const arcs = pieces
    .map((piece, index) => {
      const length = (piece.value / total) * C;
      const pct = ((piece.value / total) * 100).toFixed(1);
      const title = `${piece.label} · ${tokenText(piece.value)} tokens · ${pct}% · ${piece.calls} ${api.t('usage.calls')}` + (piece.sessions ? ` · ${api.t('usage.sessions', { n: piece.sessions })}` : '');
      // 与图例行带同一组 data-*：点扇区时明细箱也能直接读，不必反查图例 DOM。
      const arc = `<circle class="usage-donut-slice" data-usage-slice="${index}" data-label="${api.escapeHtml(piece.label)}" data-value="${piece.value}" data-pct="${pct}" data-calls="${piece.calls}" data-sessions="${piece.sessions}" tabindex="0" role="button" cx="70" cy="70" r="${R}" stroke-dasharray="${length.toFixed(3)} ${(C - length).toFixed(3)}" stroke-dashoffset="${(-drawn).toFixed(3)}" style="stroke:var(--usage-c${index})"><title>${api.escapeHtml(title)}</title></circle>`;
      drawn += length;
      return arc;
    })
    .join('');
  const legend = pieces
    .map((piece, index) => {
      const pct = ((piece.value / total) * 100).toFixed(1);
      const title = `${piece.label} · ${tokenText(piece.value)} tokens · ${pct}% · ${piece.calls} ${api.t('usage.calls')}` + (piece.sessions ? ` · ${api.t('usage.sessions', { n: piece.sessions })}` : '');
      return `<button type="button" class="usage-legend-item" data-usage-slice="${index}" data-label="${api.escapeHtml(piece.label)}" data-value="${piece.value}" data-pct="${pct}" data-calls="${piece.calls}" data-sessions="${piece.sessions}" title="${api.escapeHtml(title)}"><span class="usage-legend-chip" style="background:var(--usage-c${index})"></span><span class="usage-legend-label">${api.escapeHtml(piece.label)}</span><span class="usage-legend-pct">${pct}%</span><span class="usage-legend-value">${api.escapeHtml(tokenText(piece.value))}</span></button>`;
    })
    .join('');
  return `<div class="usage-donut" data-usage-donut><div class="usage-donut-figure"><svg viewBox="0 0 140 140" role="group" aria-label="${api.escapeHtml(api.t('usage.donutPick'))}"><circle class="usage-donut-track" cx="70" cy="70" r="${R}"></circle><g transform="rotate(-90 70 70)">${arcs}</g><text class="usage-donut-total" x="70" y="68" text-anchor="middle">${api.escapeHtml(tokenText(total))}</text><text class="usage-donut-cap" x="70" y="83" text-anchor="middle">${api.escapeHtml(api.t('usage.dayTotal'))}</text></svg></div><div class="usage-legend">${legend}</div><div class="usage-donut-detail" data-usage-donut-detail>${api.escapeHtml(api.t('usage.donutPick'))}</div></div>`;
}

/** 柱状图/热力图的点选明细：日期 + 合计 + 输入/输出拆分 + 调用数。 */
function usageBarDetail(day: string, row: Record<string, unknown> | undefined): string {
  const api = need();
  if (!row) return api.escapeHtml(api.t('usage.dayEmpty'));
  const input = num(row.input);
  const output = num(row.output);
  return `<b>${api.escapeHtml(day)}</b> ${api.escapeHtml(tokenText(input + output))} tokens · ${api.escapeHtml(api.t('usage.input'))} ${api.escapeHtml(tokenText(input))} · ${api.escapeHtml(api.t('usage.output'))} ${api.escapeHtml(tokenText(output))} · ${num(row.calls)} ${api.escapeHtml(api.t('usage.calls'))}`;
}

/** 按天折线里「一天占多少像素」：固定（不按窗口天数缩）才有清晰的横轴与可拖的滚动条。 */
const USAGE_DAY_W = 20;

/**
 * 按天的折线图（一天一个点，纵轴按窗口内最大值归一）。
 *
 * 三处都不能省（都来自反馈）：
 *  1. **一天固定 20px**，窗口多长就把画布画多宽（365 天 ≈ 7300px），靠横向滚动看历史。
 *     按天数均分的话，一年窗口又会挤成一条线（「太小了，看不清」）。
 *  2. 默认**停靠最右端**（最新一天），所以打开就是一屏「最近一个月」；往左拖才回到更早的日期。
 *  3. 纵轴在滚动区之外，拖动时刻度不动；横轴日期跟画布一起滚，才不会和折线错位。
 *
 * 命中区是一天一个透明 `<button>`（不是 SVG 里的点）：SVG 靠 preserveAspectRatio="none"
 * 拉伸，点会变成椭圆；所以图只画线，交互交给叠在上面的按钮 —— 键盘也能 Tab 到某一天。
 */
function usageLine(rows: Array<Record<string, unknown>>, selectedDay: string): string {
  const api = need();
  if (!rows.length) return '';
  const points = rows.map((row) => ({
    day: str(row.day),
    input: num(row.input),
    output: num(row.output),
    value: num(row.input) + num(row.output),
    calls: num(row.calls),
  }));
  const max = points.reduce((most, point) => Math.max(most, point.value), 0) || 1;
  const count = points.length;
  // 坐标系是 0~100 的百分比：x 铺满、y 反转（SVG 向下为正），换算只此一处。
  // x 取每格**中心**（(i+0.5)/n）：画布宽度 = 天数 × 每日像素，命中按钮也均分同一画布，
  // 这样折线上的点正好落在各自格子的中间 —— 点击位置与看到的点不会错半格。
  const xOf = (index: number): number => ((index + 0.5) / count) * 100;
  const yOf = (value: number): number => 100 - (value / max) * 100;
  const coords = points.map((point, index) => ({ x: xOf(index), y: yOf(point.value) }));
  const line = coords.map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ');
  // 面积 = 折线 + 底边闭合；只有一天时折线本身不成形，直接补成整幅梯形。
  const area = count === 1
    ? `0,100 50,${coords[0]!.y.toFixed(2)} 100,100`
    : `0,100 ${line} 100,100`;
  // 横轴刻度按像素密度决定：两天一标太密、十天一标太疏，约 64px 一个日期。
  // 末点单独补一个（离上一个太近就跳过，避免日期叠字）。
  const tickEvery = Math.max(1, Math.ceil(64 / USAGE_DAY_W));
  let lastTickAt = -1;
  const ticks = points
    .map((point, index) => {
      const isLast = index === count - 1;
      const wanted = index % tickEvery === 0 || isLast;
      if (!wanted) return '';
      if (isLast && lastTickAt >= 0 && xOf(index) - lastTickAt < 12) return '';
      lastTickAt = xOf(index);
      const edge = index === 0 ? ' is-first' : isLast ? ' is-last' : '';
      return `<span class="usage-line-tick${edge}" style="left:${xOf(index).toFixed(2)}%">${api.escapeHtml(point.day.slice(5))}</span>`;
    })
    .join('');
  const hits = points
    .map((point, index) => {
      const title = `${point.day} · ${tokenText(point.value)} tokens · ${point.calls} ${api.t('usage.calls')}`;
      const selected = point.day === selectedDay ? ' is-selected' : '';
      // 拆分数字直接写在 data-* 上：点某一天时只读 DOM 回填明细，不必再查一遍 rows。
      return `<button type="button" class="usage-line-hit${selected}" data-usage-line-hit data-day="${api.escapeHtml(point.day)}" data-input="${point.input}" data-output="${point.output}" data-calls="${point.calls}" data-x="${coords[index]!.x.toFixed(2)}" data-y="${coords[index]!.y.toFixed(2)}" title="${api.escapeHtml(title)}" aria-label="${api.escapeHtml(title)}"></button>`;
    })
    .join('');
  const picked = rows.findIndex((row) => str(row.day) === selectedDay);
  const pickedAt = picked >= 0 ? coords[picked]! : null;
  const plotStyle = pickedAt ? ` style="--sel-x:${pickedAt.x.toFixed(2)}%;--sel-y:${pickedAt.y.toFixed(2)}%"` : '';
  const detail = picked >= 0 ? usageBarDetail(selectedDay, rows[picked]) : api.escapeHtml(api.t('usage.barPick'));
  const grid = '<i></i><i></i><i></i>';
  return (
    `<div class="usage-line" data-usage-columns>` +
      `<div class="usage-line-axis" aria-hidden="true"><span>${api.escapeHtml(tokenText(max))}</span><span>${api.escapeHtml(tokenText(max / 2))}</span><span>0</span></div>` +
      `<div class="usage-line-scroll" data-usage-line-scroll>` +
        `<div class="usage-line-canvas" style="width:${count * USAGE_DAY_W}px">` +
          `<div class="usage-line-plot${pickedAt ? ' has-pick' : ''}"${plotStyle}>` +
            `<div class="usage-line-grid" aria-hidden="true">${grid}</div>` +
            `<svg class="usage-line-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polygon class="usage-line-area" points="${area}"></polygon><polyline class="usage-line-path" points="${line}" vector-effect="non-scaling-stroke"></polyline></svg>` +
            `<div class="usage-line-hits">${hits}</div>` +
            `<span class="usage-line-dot" aria-hidden="true"></span>` +
          `</div>` +
          `<div class="usage-line-x" aria-hidden="true">${ticks}</div>` +
        `</div>` +
      `</div>` +
    `</div>` +
    `<div class="usage-col-detail" data-usage-bar-detail>${detail}</div>`
  );
}

/** 热力图窗口档位：方块数与统计窗口完全一致（一格 = 一天）。 */
const USAGE_WINDOWS = [7, 30, 180, 365] as const;

/** 日格明细卡片：点方块后显示当天各项消耗，复用 usageTiles 的视觉。 */
function usageDayDetail(day: Record<string, unknown> | null): string {
  const api = need();
  if (!day) return `<p class="inspector-empty">${api.escapeHtml(api.t('usage.dayPick'))}</p>`;
  const input = num(day.input);
  const output = num(day.output);
  const cached = num(day.cached);
  const calls = num(day.calls);
  const head = `<div class="usage-day-head"><b>${api.escapeHtml(str(day.day))}</b><span>${api.escapeHtml(api.t('usage.dayTotal'))} ${api.escapeHtml(tokenText(input + output))}</span></div>`;
  if (calls === 0 && input + output === 0) {
    return head + `<p class="inspector-empty">${api.escapeHtml(api.t('usage.dayEmpty'))}</p>`;
  }
  const hit = input > 0 && cached > 0 ? `${((cached / input) * 100).toFixed(1)}%` : '';
  return (
    head +
    usageTiles([
      { label: api.t('usage.records'), value: String(calls) },
      { label: api.t('usage.input'), value: tokenText(input) },
      { label: api.t('usage.output'), value: tokenText(output) },
      { label: api.t('usage.cached'), value: tokenText(cached), ...(hit ? { hint: hit } : {}) },
      { label: api.t('usage.reasoning'), value: tokenText(num(day.reasoning)) },
    ]) +
    `<p class="usage-day-foot">${api.escapeHtml(api.t('usage.sessions', { n: num(day.sessions) }))}</p>`
  );
}

/**
 * 日格 token 热力图（**一格 = 一天**，窗口 7 / 30 / 180 / 365 天）。
 *
 * 两个不能省的细节：
 *  1. 格子尺寸跟着窗口伸缩。7 天只有 1~2 列，仍用 11px 会挤成一根竖线；365 天 53 列，
 *     放大到 24px 就必须横向滚到底。所以按列数选尺寸，而不是写死一个值。
 *  2. 方块是 `<button>` 而不是 `<span>`：需求是「点方块看当天消耗」，span 挂 click 之后
 *     键盘/焦点语义全丢（Tab 走不到、回车不响应），按钮只需清掉默认边框与 padding。
 *
 * 每天的量取 input+output；分级用平方根而不是线性，否则一次巨型会话会把其余全压成最浅一级。
 */
function usageHeatmap(days: Array<Record<string, unknown>>, selectedDay: string): string {
  const api = need();
  if (!days.length) return '';
  const totals = days.map((row) => num(row.input) + num(row.output));
  const max = Math.max(0, ...totals);
  const levelOf = (value: number): number => {
    if (value <= 0) return 0;
    const ratio = Math.sqrt(value / (max || 1));
    if (ratio > 0.75) return 4;
    if (ratio > 0.5) return 3;
    if (ratio > 0.25) return 2;
    return 1;
  };
  // 首格对齐到周一：GitHub 图的行是「星期几」，不是「第几天」。
  const first = new Date(`${str(days[0]!.day)}T00:00:00`);
  const lead = Number.isFinite(first.getTime()) ? (first.getDay() + 6) % 7 : 0;
  const cells: Array<{ day: string; value: number; calls: number } | null> = [];
  for (let i = 0; i < lead; i++) cells.push(null);
  for (const row of days) {
    cells.push({ day: str(row.day), value: num(row.input) + num(row.output), calls: num(row.calls) });
  }
  while (cells.length % 7 !== 0) cells.push(null);

  const weeks: Array<Array<{ day: string; value: number; calls: number } | null>> = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));

  // 列少 → 大格，列多 → 小格：7 天约 2 列、30 天约 5 列、180 天约 27 列、365 天 53 列，
  // 四档各给一个尺寸，否则 180 天用 11px 会显得比 365 天还挤。
  const cellSize = weeks.length <= 8 ? 24 : weeks.length <= 16 ? 16 : weeks.length <= 32 ? 13 : 11;
  const gap = cellSize >= 16 ? 4 : 3;

  const monthOf = (iso: string): string => iso.slice(0, 7);
  let lastMonth = '';
  const weekColumns = weeks
    .map((week) => {
      const firstDay = week.find((cell) => cell);
      let label = '';
      if (firstDay && monthOf(firstDay.day) !== lastMonth) {
        lastMonth = monthOf(firstDay.day);
        // 只显示月份数字，窄列宽下仍可读。
        label = `<span class="usage-heat-month">${Number(lastMonth.slice(5, 7))}</span>`;
      }
      const column = week
        .map((cell) => {
          if (!cell) return '<span class="usage-heat-cell is-blank"></span>';
          const title = `${cell.day} · ${tokenText(cell.value)} tokens · ${cell.calls} ${api.t('usage.calls')}`;
          const selected = cell.day === selectedDay ? ' is-selected' : '';
          return `<button class="usage-heat-cell${selected}" data-day="${api.escapeHtml(cell.day)}" data-level="${levelOf(cell.value)}" title="${api.escapeHtml(title)}" aria-label="${api.escapeHtml(title)}"></button>`;
        })
        .join('');
      return `<div class="usage-heat-col"><div class="usage-heat-months">${label}</div>${column}</div>`;
    })
    .join('');

  const legend = [0, 1, 2, 3, 4]
    .map((level) => `<span class="usage-heat-cell" data-level="${level}"></span>`)
    .join('');
  return `<div class="settings-block usage-heat"><div class="settings-block-head"><b>${api.t('usage.heatmap')}</b><span>${api.escapeHtml(api.t('usage.heatmapHint'))}</span></div><div class="usage-heat-scroll"><div class="usage-heat-grid" style="--heat-cell:${cellSize}px;--heat-gap:${gap}px">${weekColumns}</div></div><div class="usage-heat-legend"><span>${api.escapeHtml(api.t('usage.less'))}</span>${legend}<span>${api.escapeHtml(api.t('usage.more'))}</span></div><div class="usage-day-detail" data-usage-day-detail>${usageDayDetail(days.find((row) => str(row.day) === selectedDay) ?? null)}</div></div>`;
}

/**
 * 横向滚动区默认停在最右端 = 最新的一天。
 *
 * 热力图与按天图的画布宽度是内联样式算出来的，写 innerHTML 之后同步量得到；
 * 但面板若还没布局（刚切 tab、容器仍是 hidden），scrollWidth 会读成 0，此时盲设
 * scrollLeft 等于没设 —— 用户一进来看到的是一年前那片空网格（一年 53 列，视口只露出
 * 最早的 ~6 列）。所以量到 0 再等一帧补一次。往左拖永远是看更早的日子。
 */
function scrollToLatest(scroll: HTMLElement | null): void {
  if (!scroll) return;
  const toEnd = (): void => { scroll.scrollLeft = scroll.scrollWidth; };
  toEnd();
  if (scroll.scrollWidth === 0) requestAnimationFrame(toEnd);
}

/**
 * 给环形图与日柱状图挂交互；重绘时整块 innerHTML 换掉，监听随旧节点一起回收。
 *
 * 两种图都只改自己那块明细文案，不重新请求：数据已在 DOM 的 data-* 里。
 * `data-usage-slice` 同时出现在扇区（<circle>）和图例行（<button>）上，选中态要两边同步。
 */
function attachUsageCharts(container: HTMLElement): void {
  for (const donut of Array.from(container.querySelectorAll<HTMLElement>('[data-usage-donut]'))) {
    const detail = donut.querySelector<HTMLElement>('[data-usage-donut-detail]');
    const targets = Array.from(donut.querySelectorAll<HTMLElement>('[data-usage-slice]'));
    for (const target of targets) {
      const select = (): void => {
        const pct = target.dataset.pct ?? '0.0';
        const label = target.dataset.label ?? '';
        if (!detail) return;
        if (label) {
          const sessions = Number(target.dataset.sessions ?? 0);
          const api = need();
          detail.textContent =
            `${label} · ${tokenText(Number(target.dataset.value ?? 0))} tokens · ${api.t('usage.share', { pct })} · ` +
            `${target.dataset.calls ?? 0} ${api.t('usage.calls')}` +
            (sessions > 0 ? ` · ${api.t('usage.sessions', { n: sessions })}` : '');
        }
        for (const other of targets) other.classList.toggle('is-selected', other.dataset.usageSlice === target.dataset.usageSlice);
      };
      target.addEventListener('click', select);
      // 扇区是 <circle tabindex=0>，浏览器不会替它合成 click；图例行本身是 <button>，
      // 回车/空格已由浏览器转成 click，再加一个 keydown 会双触发（幂等但没必要）。
      if (target.tagName.toLowerCase() !== 'button') {
        target.addEventListener('keydown', (event) => {
          const key = (event as KeyboardEvent).key;
          if (key !== 'Enter' && key !== ' ') return;
          event.preventDefault();
          select();
        });
      }
    }
  }

  const columns = container.querySelector<HTMLElement>('[data-usage-columns]');
  const barDetail = container.querySelector<HTMLElement>('[data-usage-bar-detail]');
  if (columns && barDetail) {
    // 滚动起点：默认贴最右（最新一天），打开即「最近一个月」；已经点了某一天就把它带到视野中央。
    // 必须在写入 innerHTML 之后同步做 —— 画布宽度是内联样式算出来的，此时才量得准。
    const scroll = columns.querySelector<HTMLElement>('[data-usage-line-scroll]');
    const pickedHit = columns.querySelector<HTMLElement>('.usage-line-hit.is-selected');
    if (pickedHit && scroll) {
      scroll.scrollLeft = pickedHit.offsetLeft + pickedHit.offsetWidth / 2 - scroll.clientWidth / 2;
    } else {
      scrollToLatest(scroll);
    }
    const plot = columns.querySelector<HTMLElement>('.usage-line-plot');
    const bars = Array.from(columns.querySelectorAll<HTMLButtonElement>('[data-usage-line-hit]'));
    for (const bar of bars) {
      bar.addEventListener('click', () => {
        for (const other of bars) other.classList.toggle('is-selected', other === bar);
        // 选中点只挪坐标变量（CSS 负责画那个圆点），不重绘整张图。
        if (plot) {
          plot.classList.add('has-pick');
          plot.style.setProperty('--sel-x', `${bar.dataset.x ?? 0}%`);
          plot.style.setProperty('--sel-y', `${bar.dataset.y ?? 0}%`);
        }
        // 明细只用行上的数字：raw tokens 已在 title 里，这里要保持「输入/输出拆分」→ 从 title 拿不到，
        // 所以把拆分也写进 data-*（见 usageLine）。
        const input = Number(bar.dataset.input ?? 0);
        const output = Number(bar.dataset.output ?? 0);
        const api = need();
        barDetail.innerHTML = `<b>${api.escapeHtml(bar.dataset.day ?? '')}</b> ${api.escapeHtml(tokenText(input + output))} tokens · ${api.escapeHtml(api.t('usage.input'))} ${api.escapeHtml(tokenText(input))} · ${api.escapeHtml(api.t('usage.output'))} ${api.escapeHtml(tokenText(output))} · ${bar.dataset.calls ?? 0} ${api.escapeHtml(api.t('usage.calls'))}`;
      });
    }
  }
}

/**
 * 给热力图的方块挂点击：只重绘底部明细卡片，不重新请求、不重画整张图。
 * `onPick` 把选中的日期回传给 renderUsage —— 切窗口后仍能停在同一天（若该天在新窗口内）。
 */
function attachHeatmap(
  container: HTMLElement,
  days: Array<Record<string, unknown>>,
  onPick: (day: string) => void,
): void {
  const box = container.querySelector<HTMLElement>('[data-usage-day-detail]');
  if (!box) return;
  // 一进面板就停在最右（最近的一周 / 一个月），往左拖才是更早的日子。
  scrollToLatest(container.querySelector<HTMLElement>('.usage-heat-scroll'));
  const byDay = new Map(days.map((row) => [str(row.day), row]));
  const cells = Array.from(container.querySelectorAll<HTMLButtonElement>('.usage-heat-cell[data-day]'));
  cells.forEach((cell) =>
    cell.addEventListener('click', () => {
      const day = cell.dataset.day ?? '';
      box.innerHTML = usageDayDetail(byDay.get(day) ?? null);
      for (const other of cells) other.classList.toggle('is-selected', other === cell);
      onPick(day);
    }),
  );
}

async function renderUsage(container: HTMLElement): Promise<void> {
  const api = need();
  /**
   * 「本会话」页签需要一条会话：它的命令打到那个任务的 host，读的是该会话自己的
   * usage.jsonl。没有选中任务时（例如刚启动就想看总用量）这一页签无处可去，直接不画 ——
   * 画出来再点了报错，比不显示更让人困惑。global 口径任何时候都在。
   */
  const sessionAvailable = !!api.currentTaskId();
  /**
   * 页签监听必须在**每个**分支都挂上，包括空态和错误态。
   *
   * 这正是这次的坑：session 口径没有用量（新任务 / 没带 sessionId）时会 early return，
   * 页签画出来了却点不动 —— 用户看到「暂无用量记录」+ 三个死按钮，永远切不到跨项目视图。
   * 所以统一收敛成一个 attach()，谁写完 innerHTML 谁调它。
   */
  const attachTabs = (draw: (scope: 'session' | 'global', days: number) => Promise<void>): void => {
    container.querySelectorAll<HTMLButtonElement>('[data-scope]').forEach((button) =>
      button.addEventListener('click', () => void draw(button.dataset.scope === 'global' ? 'global' : 'session', Number(button.dataset.days ?? 7))),
    );
  };
  /** 选中的日期跨重绘保留：切窗口后若该天仍在新窗口内，明细箱继续显示它。 */
  let selectedDay = '';
  const windowLabel = (n: number): string =>
    n === 180 ? api.t('usage.lastHalfYear') : n === 365 ? api.t('usage.lastYear') : api.t('usage.lastDays', { n });
  const draw = async (scope: 'session' | 'global', days = 7): Promise<void> => {
    // 没有任务时「本会话」无从查起：任何调用方（包括旧的页签点击）都退到 global。
    if (scope === 'session' && !sessionAvailable) scope = 'global';
    container.innerHTML = loading();
    // session 口径必须显式带 sessionId：面板命令可能落到一个刚懒启动的 host 上，
    // 那时它进程内的 sessionId 还是空串，查出来永远是 empty。
    const sessionId = api.currentSessionId();
    const env = await request({ type: 'usage', scope, days, ...(sessionId ? { sessionId } : {}) });
    const failure = errorOf(env);
    const head = shell(
      api.t('usage.title'),
      api.t('usage.hint'),
      `<div class="panel-tabs">
        ${sessionAvailable ? `<button class="${scope === 'session' ? 'active' : ''}" data-scope="session">${api.t('usage.session')}</button>` : ''}
        ${USAGE_WINDOWS.map(
          (n) =>
            `<button class="${scope === 'global' && days === n ? 'active' : ''}" data-scope="global" data-days="${n}">${windowLabel(n)}</button>`,
        ).join('')}
      </div>`,
    );
    if (failure) { container.innerHTML = head + errorBlock(failure); attachTabs(draw); return; }
    const payload = payloadOf(env);
    const summary = payload.summary as Record<string, unknown> | undefined;
    const total = (summary?.total ?? {}) as Record<string, unknown>;
    // 空判定必须按口径分开：global 的 GlobalUsageSummary 没有 records 字段（只有 total.calls），
    // 统一读 summary.records 会把「13879 次调用」也判成空 —— 这就是用量面板恒为空的原因。
    const calls = scope === 'global' ? num(total.calls) : num(summary?.records);
    if (!summary || payload.empty === true || calls === 0) {
      container.innerHTML = head + emptyBlock(api.t('usage.empty'));
      attachTabs(draw);
      return;
    }
    // 缓存命中率：两个口径的字段名不同 —— session 口径由 summarizeUsage 直接给
    // cacheHitRate；global 口径（GlobalUsageSummary）只在 total 里有 cached/input。
    const hit = scope === 'global'
      ? (num(total.input) > 0 && num(total.cached) > 0 ? num(total.cached) / num(total.input) : null)
      : (typeof summary.cacheHitRate === 'number' ? summary.cacheHitRate : null);
    const tiles = usageTiles([
      { label: api.t('usage.records'), value: String(calls) },
      { label: api.t('usage.input'), value: tokenText(num(total.input)) },
      { label: api.t('usage.output'), value: tokenText(num(total.output)) },
      { label: api.t('usage.cached'), value: tokenText(num(total.cached)), hint: hit == null ? undefined : `${(hit * 100).toFixed(1)}%` },
      { label: api.t('usage.reasoning'), value: tokenText(num(total.reasoning)) },
    ]);
    if (scope === 'global') {
      // byModel / byDay 嵌在 summary 里（summarizeGlobalUsage 的返回值），不在 payload 顶层。
      const byModel = Array.isArray(summary.byModel) ? (summary.byModel as Array<Record<string, unknown>>) : [];
      const byDay = Array.isArray(summary.byDay) ? (summary.byDay as Array<Record<string, unknown>>) : [];
      const byWorkspace = Array.isArray(summary.byWorkspace) ? (summary.byWorkspace as Array<Record<string, unknown>>) : [];
      const calendar = (payload.calendar ?? {}) as Record<string, unknown>;
      const calendarDays = Array.isArray(calendar.days) ? (calendar.days as Array<Record<string, unknown>>) : [];
      const windowHint = api.t('usage.windowHint', { label: windowLabel(days) });
      const section = (title: string, hint: string, body: string): string =>
        `<div class="settings-block"><div class="settings-block-head"><b>${api.escapeHtml(title)}</b><span>${api.escapeHtml(hint)}</span></div>${body}</div>`;
      // 选中的那天可能落在新窗口外（例如从一年切到 7 天）：此时清掉，明细箱回到「点一格看当天」。
      if (selectedDay && !calendarDays.some((row) => str(row.day) === selectedDay)) selectedDay = '';
      container.innerHTML =
        head +
        usageHeatmap(calendarDays, selectedDay) +
        `<div class="settings-block">${tiles}</div>` +
        section(api.t('usage.byModel'), windowHint, byModel.length ? usageDonut(byModel, 'key') : emptyBlock(api.t('usage.empty'))) +
        section(api.t('usage.byWorkspace'), windowHint, byWorkspace.length ? usageDonut(byWorkspace, 'key') : emptyBlock(api.t('usage.empty'))) +
        section(api.t('usage.byDay'), windowHint, byDay.length ? usageLine(byDay, selectedDay) : emptyBlock(api.t('usage.empty')));
      attachHeatmap(container, calendarDays, (day) => { selectedDay = day; });
      attachUsageCharts(container);
    } else {
      const main = (summary.main ?? {}) as Record<string, unknown>;
      const compact = (summary.compact ?? {}) as Record<string, unknown>;
      const split = usageBars([
        { label: api.t('usage.mainCalls'), value: num(main.calls) },
        { label: api.t('usage.compactCalls'), value: num(compact.calls) },
      ]);
      container.innerHTML =
        head +
        `<div class="settings-block">${tiles}</div>` +
        `<div class="settings-block"><div class="settings-block-head"><b>${api.t('usage.split')}</b><span>${api.t('usage.compactShare', { n: num(compact.calls) })}</span></div>${split}</div>` +
        `<div class="settings-block">${usageTable([
          [api.t('usage.input'), tokenText(num(total.input))],
          [api.t('usage.output'), tokenText(num(total.output))],
          [api.t('usage.cached'), tokenText(num(total.cached))],
          [api.t('usage.reasoning'), tokenText(num(total.reasoning))],
          [api.t('usage.cacheHit'), hit == null ? 'n/a' : `${(hit * 100).toFixed(1)}%`],
        ])}</div>`;
    }
    container.querySelectorAll<HTMLButtonElement>('[data-scope]').forEach((button) =>
      button.addEventListener('click', () => void draw(button.dataset.scope === 'global' ? 'global' : 'session', Number(button.dataset.days ?? 7))),
    );
  };
  // 首屏进「近一年（跨项目）」+ 画布默认停靠最右端：
  //   1) 按天图一天固定 20px，一年 ≈ 7300px、视口约 900px，**打开看到的就是最近一个月**，
  //      往左拖才是更早的日期（用户要求：「展示最新一个月的，加上可往左边拖动的进度条」）。
  //      窗口只给 30 天的话画布比视口还窄，滚动条根本不存在，也就没得拖。
  //   2) 必须走 global 口径：热力图/按天图的数据只有它带 calendar，且刚切换的任务本会话
  //      还没有用量，进 session 口径会先撞一个空白页 + 死页签。
  // 更短窗口都在页签上（7 天 / 近 30 天 / 近半年）。
  await draw('global', 365);
}

/* ────────────────────────────── 记忆面板 ────────────────────────────── */

/** 记忆类型 → 文案键。未知类型原样显示（反思可能引入新类型，不能吞成空串）。 */
const MEMORY_TYPE_KEYS: Record<string, LocaleKey> = {
  decision: 'memory.type.decision',
  fact: 'memory.type.fact',
  pitfall: 'memory.type.pitfall',
  reference: 'memory.type.reference',
  feedback: 'memory.type.feedback',
  episode: 'memory.type.episode',
  unknown: 'memory.type.unknown',
};

function memoryTypeLabel(type: string): string {
  const api = need();
  const key = MEMORY_TYPE_KEYS[type];
  return key ? api.t(key) : type || api.t('memory.type.unknown');
}

function memoryScopeLabel(scope: string): string {
  return need().t(scope === 'global' ? 'memory.scope.global' : 'memory.scope.project');
}

/**
 * 画像里的一条边（待确认 / 已内化）。确认/撤销按钮走 data 属性，事件在 renderMemory 里绑。
 *
 * 候选边必须同时给「确认」和「撤销」：只给确认的话，反思推错的那条会永远挂在待确认区，
 * 用户没有任何出口（终端侧 /memory drop 一直是有的，GUI 漏了这个按钮）。
 */
function profileEdgeRow(edge: Record<string, unknown>, actions: Array<'confirm' | 'drop'>): string {
  const api = need();
  const id = str(edge.id);
  const confidence = typeof edge.confidence === 'number' ? edge.confidence.toFixed(2) : '—';
  const evidence = edge.evidence as Record<string, unknown> | undefined;
  const detail = evidence ? ` · ${num(evidence.confirmed)}+/${num(evidence.contradicted)}-` : '';
  const buttons = actions
    .map((action) => `<button class="btn-ghost${action === 'drop' ? ' danger' : ''}" data-${action}="${api.escapeHtml(id)}">${api.t(action === 'confirm' ? 'memory.confirm' : 'memory.drop')}</button>`)
    .join('');
  return `<div class="panel-row">
    <div class="panel-row-body">
      <span class="panel-row-title">${api.escapeHtml(str(edge.text).slice(0, 160))}</span>
      <span class="panel-row-sub">${api.escapeHtml(str(edge.relation))} · ${api.escapeHtml(api.t('memory.confidence'))} ${api.escapeHtml(confidence)}${detail}</span>
    </div>
    ${buttons ? `<div class="panel-row-actions">${buttons}</div>` : ''}
  </div>`;
}

/**
 * 一条记忆的卡片。
 *
 * 比原先行式列表多三件事：类型/范围做成徽章（扫一眼能分组）、摘要单独一行（原来被截进
 * 副标题里，140 字压成一行根本读不了）、脚注给「更新时间 / 被召回次数 / 来源」——这三项
 * 决定用户要不要留着这条记忆。
 */
function memoryCard(entry: Record<string, unknown>): string {
  const api = need();
  const id = str(entry.id);
  const type = str(entry.type) || 'unknown';
  const scope = str(entry.scope) === 'global' ? 'global' : 'project';
  const pinned = entry.pinned === true;
  const title = str(entry.name) || str(entry.summary).slice(0, 60) || id.slice(0, 8);
  const summary = str(entry.summary);
  const recall = num(entry.recallCount);
  const updated = whenText(str(entry.updatedAt));
  const source = str(entry.seededFrom) || str(entry.fromSession);
  const sourceName = source ? source.split(/[\\/]/).filter(Boolean).pop() ?? source : '';
  return `<article class="memory-card" data-memory-type="${api.escapeHtml(type)}" data-memory-scope="${scope}">
    <header class="memory-card-head">
      <span class="memory-card-title">${pinned ? '<span class="memory-pin" title="pinned">📌</span>' : ''}${api.escapeHtml(title)}</span>
      <span class="memory-card-badges"><span class="memory-badge memory-type-${api.escapeHtml(type)}">${api.escapeHtml(memoryTypeLabel(type))}</span><span class="memory-badge memory-scope-${scope}">${api.escapeHtml(memoryScopeLabel(scope))}</span></span>
    </header>
    ${summary && summary !== title ? `<p class="memory-card-summary">${api.escapeHtml(summary.slice(0, 300))}</p>` : ''}
    <footer class="memory-card-foot">
      <span>${api.escapeHtml(api.t('memory.updated', { when: updated || '—' }))}</span>
      ${recall > 0 ? `<span>${api.escapeHtml(api.t('memory.recall', { n: recall }))}</span>` : ''}
      ${sourceName ? `<span class="memory-card-source" title="${api.escapeHtml(source)}">${api.escapeHtml(sourceName)}</span>` : ''}
      <button class="btn-ghost danger" data-forget="${api.escapeHtml(id)}">${api.t('memory.forget')}</button>
    </footer>
  </article>`;
}

/** 概览顶部的四个数字块。比键值表更快扫读。 */
function memoryStats(counts: Record<string, unknown>): string {
  const api = need();
  const tiles: Array<[string, number]> = [
    [api.t('memory.total'), num(counts.total)],
    [api.t('memory.active'), num(counts.active)],
    [api.t('memory.archived'), num(counts.archived)],
    [api.t('memory.superseded'), num(counts.superseded)],
  ];
  return `<div class="memory-stats">${tiles
    .map(([label, value]) => `<div class="memory-stat"><b>${value}</b><span>${api.escapeHtml(label)}</span></div>`)
    .join('')}</div>`;
}

/** 类型过滤条：只在客户端过滤（条目全量在手），不触发新请求。 */
function memoryTypeFilters(entries: Array<Record<string, unknown>>, current: string): string {
  const api = need();
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const type = str(entry.type) || 'unknown';
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  const chips = [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  const chip = (value: string, label: string, count: number): string =>
    `<button class="memory-filter${value === current ? ' active' : ''}" data-memory-filter="${api.escapeHtml(value)}">${api.escapeHtml(label)}<span>${count}</span></button>`;
  return `<div class="memory-filters">${chip('all', api.t('memory.filterAll'), entries.length)}${chips
    .map(([type, count]) => chip(type, memoryTypeLabel(type), count))
    .join('')}</div>`;
}

/** 图谱右侧的节点详情：类型/范围/度数 + 一跳邻居（关系 → 对方实体）。 */
function memoryGraphDetail(
  node: Record<string, unknown>,
  degree: number,
  neighbors: ReturnType<typeof neighborsOf>,
): string {
  const api = need();
  const title = str(node.name) || str(node.id);
  const type = str(node.type) || 'unknown';
  const scope = str(node.scope) === 'global' ? 'global' : 'project';
  const shared = node.shared as Record<string, unknown> | undefined;
  const evidence = Array.isArray(shared?.evidence) ? shared.evidence as Record<string, unknown>[] : [];
  const rows = neighbors
    .map(
      (item) =>
        `<li><div class="memory-graph-link"><span class="memory-graph-rel">${api.escapeHtml(item.edge.navigation ? api.t('memory.graphNavigation') : item.edge.relation)}</span><span class="memory-graph-arrow" aria-hidden="true">${item.direction === 'out' ? '→' : '←'}</span><button class="memory-graph-jump" data-graph-node="${api.escapeHtml(item.otherId)}">${api.escapeHtml(item.otherName)}</button></div>${item.edge.fact ? `<p>${api.escapeHtml(item.edge.fact)}</p>` : ''}</li>`,
    )
    .join('');
  return `<div class="memory-graph-detail">
    <div class="memory-card-badges"><span class="memory-badge memory-type-${api.escapeHtml(type)}">${api.escapeHtml(memoryTypeLabel(type))}</span><span class="memory-badge memory-scope-${scope}">${api.escapeHtml(memoryScopeLabel(scope))}</span></div>
    <h4 class="memory-graph-title">${api.escapeHtml(title)}</h4>
    ${node.workspaceName ? `<p class="memory-graph-meta">${api.escapeHtml(str(node.workspaceName))}</p>` : ''}
    ${shared ? `<p>${api.escapeHtml(str(shared.trigger))}</p><h4>${api.escapeHtml(api.t('memory.graphEvidence'))}</h4><ul class="memory-graph-links">${evidence.map((item) =>
      `<li><button type="button" class="memory-graph-jump" data-graph-node="${api.escapeHtml(str(item.nodeId))}">${api.escapeHtml(str(item.workspaceName))}</button><p>${api.escapeHtml(str(item.fact))}</p><small>${api.escapeHtml(str(item.sourceSession))}</small></li>`).join('')}</ul>` : ''}
    <p class="memory-graph-meta">${api.escapeHtml(api.t('memory.degree', { n: degree }))}</p>
    <div class="memory-graph-links-head">${api.escapeHtml(api.t('memory.graphNeighbor'))}</div>
    ${neighbors.length ? `<ul class="memory-graph-links">${rows}</ul>` : `<p class="inspector-empty">${api.escapeHtml(api.t('memory.graphNoNeighbor'))}</p>`}
  </div>`;
}

/* ────────────────────────────── 图谱弹窗 ────────────────────────────── */

/**
 * 图谱是一个独立弹窗，而不是面板里的一个 tab。
 *
 * 原因：力导向图要「动」才看得懂结构，而 tab 内嵌在 780px 正文里，画布会被压到一半宽度、
 * 高度还被折叠区限制。弹窗给的是整块画布 + 右侧详情两栏，拖动与缩放才有意义。
 * 弹窗是单例：反复打开复用同一个 DOM，但每次都重新取数（结构可能已经变了），
 * 关闭时销毁 rAF 循环（静止的图不该继续烧 CPU，图也不该在后台偷偷算）。
 */
interface GraphModal {
  root: HTMLElement;
  canvas: HTMLElement;
  side: HTMLElement;
  title: HTMLElement;
  meta: HTMLElement;
  request: AbortController | null;
  toolbar: HTMLElement;
  view: MemoryGraphView | null;
  cachedLayout?: { topology: string; positions: Map<string, MemoryGraphPoint> };
  onKey: (event: KeyboardEvent) => void;
}

let graphModal: GraphModal | null = null;

function closeMemoryGraph(): void {
  if (!graphModal) return;
  graphModal.request?.abort();
  graphModal.view?.destroy();
  graphModal.view = null;
  graphModal.root.classList.add('hidden');
  document.removeEventListener('keydown', graphModal.onKey);
}

function ensureGraphModal(): GraphModal {
  if (graphModal) return graphModal;
  const api = need();
  const root = document.createElement('section');
  root.className = 'modal memory-graph-modal hidden';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  const close = api.escapeHtml(api.t('common.close'));
  root.innerHTML = `<div class="modal-card memory-graph-card">
      <header class="modal-head">
        <b class="memory-graph-modal-title"></b>
        <span class="memory-graph-head-meta"><span class="memory-graph-modal-meta"></span><button class="btn-ghost" data-graph-reset>${api.escapeHtml(api.t('memory.graphReset'))}</button><button class="modal-close icon-button muted" data-graph-close title="${close}" aria-label="${close}">${api.icon('close')}</button></span>
      </header>
      <div class="memory-graph-toolbar" data-graph-toolbar></div>
      <div class="memory-graph-modal-body">
        <div class="memory-graph-canvas" data-graph-canvas></div>
        <aside class="memory-graph-side" data-graph-side></aside>
      </div>
      <div class="memory-graph-legend"><span class="memory-graph-dot memory-scope-project"></span>${api.escapeHtml(api.t('memory.graphLegendProject'))}<span class="memory-graph-dot memory-scope-global"></span>${api.escapeHtml(api.t('memory.graphLegendGlobal'))}</div>
    </div>`;
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeMemoryGraph();
    }
  };
  document.body.append(root);
  root.addEventListener('click', (event) => {
    // 点遮罩关闭；点卡片内部不关。
    if (event.target === root) closeMemoryGraph();
  });
  root.querySelector('[data-graph-close]')?.addEventListener('click', closeMemoryGraph);
  // 「重新布局」只挂一次：弹窗是单例，每次打开都挂一遍会让同一个按钮上叠出 N 个监听器
  // （旧的 view 已经被 destroyed，点一次会把历史 view 全重置一遍）。
  root.querySelector('[data-graph-reset]')?.addEventListener('click', () => {
    if (!graphModal?.view) return;
    graphModal.view.reset();
    graphModal.side.innerHTML = `<p class="inspector-empty">${need().escapeHtml(need().t('memory.graphPick'))}</p>`;
  });
  graphModal = {
    root,
    canvas: root.querySelector<HTMLElement>('[data-graph-canvas]')!,
    side: root.querySelector<HTMLElement>('[data-graph-side]')!,
    title: root.querySelector<HTMLElement>('.memory-graph-modal-title')!,
    meta: root.querySelector<HTMLElement>('.memory-graph-modal-meta')!,
    request: null,
    toolbar: root.querySelector<HTMLElement>('[data-graph-toolbar]')!,
    view: null,
    onKey,
  };
  return graphModal;
}

const WORKER_LAYOUT_MIN_NODES = 240;

async function layoutGraphInWorker(input: MemoryGraphInput, signal: AbortSignal): Promise<Map<string, MemoryGraphPoint>> {
  signal.throwIfAborted();
  const worker = new Worker(new URL('./memory-graph-layout-worker.js', import.meta.url), { type: 'module' });
  let abort: (() => void) | undefined;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      worker.onmessage = (event: MessageEvent<Map<string, MemoryGraphPoint>>) => resolve(event.data);
      worker.onerror = (event) => { event.preventDefault(); reject(new Error(event.message)); };
      worker.onmessageerror = () => reject(new Error('Graph layout worker returned invalid data'));
      worker.postMessage(input);
    });
  } finally {
    if (abort) signal.removeEventListener('abort', abort);
    worker.terminate();
  }
}

/** 打开图谱弹窗：重新取一次图数据，重建 SVG 与物理仿真。 */
export async function openMemoryGraph(): Promise<void> {
  const api = need();
  const modal = ensureGraphModal();
  modal.root.classList.remove('hidden');
  document.addEventListener('keydown', modal.onKey);
  modal.title.textContent = api.t('memory.graph');
  modal.meta.textContent = '';
  modal.toolbar.innerHTML = '';
  modal.canvas.innerHTML = loading();
  modal.side.innerHTML = `<p class="inspector-empty">${api.escapeHtml(api.t('memory.graphPick'))}</p>`;
  modal.view?.destroy();
  modal.view = null;

  modal.request?.abort();
  const lifetime = new AbortController();
  modal.request = lifetime;
  const env = await request({ type: 'memory', action: 'owner_graph' }, { signal: lifetime.signal });
  if (lifetime.signal.aborted) return;
  const failure = errorOf(env);
  if (failure) {
    modal.canvas.innerHTML = '';
    modal.side.innerHTML = errorBlock(failure);
    return;
  }

  const payload = payloadOf(env);
  const owner = str(payload.ownerId);
  const nodes = Array.isArray(payload.nodes) ? (payload.nodes as Array<Record<string, unknown>>) : [];
  const edges = Array.isArray(payload.edges) ? (payload.edges as Array<Record<string, unknown>>) : [];
  const counts = (payload.counts ?? {}) as Record<string, unknown>;
  const workspaces = Array.isArray(payload.workspaces) ? payload.workspaces as Record<string, unknown>[] : [];
  if (!nodes.length) {
    modal.canvas.innerHTML = '';
    modal.side.innerHTML = emptyBlock(api.t('memory.graphEmpty'));
    return;
  }
  const graphNodes = nodes.map((node) => ({
    ...node,
    id: str(node.id),
    name: str(node.name) || (node.id === owner ? api.t('memory.graphOwner') : str(node.id)),
    type: str(node.type),
    scope: str(node.scope),
    workspace: str(node.workspace),
    workspaceName: str(node.workspaceName),
  }));
  const graphEdges = edges.map((edge) => ({
    id: str(edge.id),
    src: str(edge.src),
    dst: str(edge.dst),
    relation: str(edge.relation),
    scope: str(edge.scope),
    fact: str(edge.fact),
    navigation: edge.navigation === true,
    confidence: typeof edge.confidence === 'number' ? edge.confidence : null,
  }));
  const full = { nodes: graphNodes, edges: graphEdges };
  const graphInput = normalizeGraphInput(full);
  const nodeById = new Map(graphNodes.map((node) => [node.id, node]));
  modal.toolbar.innerHTML = `<select class="field-input" aria-label="${api.escapeHtml(api.t('memory.graphWorkspace'))}" data-workspace><option value="">${api.escapeHtml(api.t('memory.graphAll'))}</option><option value="global">${api.escapeHtml(api.t('memory.graphLegendGlobal'))}</option>${workspaces.map((item) =>
    `<option value="${api.escapeHtml(str(item.id))}">${api.escapeHtml(str(item.name))}</option>`).join('')}</select>
    <form data-graph-search><input class="field-input" type="search" maxlength="300" aria-label="${api.escapeHtml(api.t('memory.graphSearch'))}" placeholder="${api.escapeHtml(api.t('memory.graphSearch'))}" required /><button class="btn-ghost" type="submit">${api.escapeHtml(api.t('memory.search'))}</button></form>`;
  const filter = modal.toolbar.querySelector<HTMLSelectElement>('[data-workspace]')!;
  const form = modal.toolbar.querySelector<HTMLFormElement>('[data-graph-search]')!;
  const field = form.querySelector<HTMLInputElement>('input')!;
  let visibleIds = new Set<string>();
  const focus = async (id: string): Promise<void> => {
    if (!nodeById.has(id)) return;
    if (!visibleIds.has(id)) {
      filter.value = '';
      await draw();
    }
    if (!lifetime.signal.aborted) modal.view?.reveal(id);
  };
  const detail = (id: string | null): void => {
    if (!id) {
      const selected = workspaces.find((item) => item.id === filter.value);
      modal.side.innerHTML = `<p class="inspector-empty">${api.escapeHtml(api.t('memory.graphPick'))}</p>${selected
        ? `<p>${api.escapeHtml(api.t('memory.graphSpine', { anchored: num(selected.anchored), nodes: num(selected.nodes) }))}</p>` : ''}`;
      return;
    }
    const node = nodeById.get(id);
    if (!node) return;
    const neighbors = neighborsOf(full, id);
    modal.side.innerHTML = memoryGraphDetail(node, neighbors.filter((item) => !item.edge.navigation).length, neighbors);
    modal.side.querySelectorAll<HTMLButtonElement>('[data-graph-node]').forEach((button) =>
      button.addEventListener('click', () => {
        const target = button.dataset.graphNode;
        if (!target) return;
        if (visibleIds.has(target)) modal.view?.select(target);
        else void focus(target);
      }),
    );
  };
  let pendingLayout: AbortController | undefined;
  const draw = async (): Promise<void> => {
    pendingLayout?.abort();
    pendingLayout = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, pendingLayout.signal]);
    if (signal.aborted) return;
    const view = selectMemoryGraphView(graphInput, { owner, workspace: filter.value || undefined });
    const large = view.nodes.length >= WORKER_LAYOUT_MIN_NODES;
    const topology = large && !filter.value
      ? JSON.stringify([view.nodes.map(({ id }) => id), view.edges.map(({ src, dst }) => [src, dst])])
      : undefined;
    visibleIds.clear();
    modal.view?.destroy();
    modal.view = null;
    detail(null);
    let layout: Map<string, MemoryGraphPoint>;
    if (topology && modal.cachedLayout?.topology === topology) {
      layout = modal.cachedLayout.positions;
    } else if (large) {
      modal.meta.textContent = '';
      modal.canvas.innerHTML = loading();
      try {
        layout = await layoutGraphInWorker(view, signal);
      } catch {
        if (signal.aborted) return;
        layout = layoutGraph(view);
      }
    } else {
      layout = layoutGraph(view);
    }
    if (signal.aborted) return;
    if (topology) modal.cachedLayout = { topology, positions: layout };
    visibleIds = new Set(layout.keys());
    modal.meta.textContent = api.t('memory.graphViewCounts', { shown: view.nodes.length, nodes: num(counts.nodes), edges: num(counts.edges) });
    modal.canvas.innerHTML = memoryGraphSvg(view, layout, { ariaLabel: api.t('memory.graph') });
    const svg = modal.canvas.querySelector<SVGSVGElement>('svg.memory-graph');
    if (!svg) return;
    modal.view = attachMemoryGraphView(svg, view, layout, {
      onSelect: detail,
      width: GRAPH_WIDTH,
      height: GRAPH_HEIGHT,
    });
  };
  filter.onchange = () => void draw();
  let searchVersion = 0;
  form.onsubmit = async (event) => {
    event.preventDefault();
    const query = field.value.trim();
    if (!query) return;
    const version = ++searchVersion;
    modal.side.innerHTML = loading();
    const response = await request({ type: 'memory', action: 'owner_graph_search', query }, { signal: lifetime.signal });
    if (lifetime.signal.aborted || version !== searchVersion) return;
    const error = errorOf(response);
    const results = payloadOf(response).results;
    if (error || !Array.isArray(results)) {
      modal.side.innerHTML = errorBlock(error ?? api.t('panel.failed'));
      return;
    }
    const rows = results.flatMap((result: Record<string, unknown>) => {
      const node = nodeById.get(str(result.id));
      if (!node) return [];
      return [`<li><button type="button" class="memory-graph-jump" data-graph-result="${api.escapeHtml(node.id)}">${api.escapeHtml(node.name)}</button><p>${api.escapeHtml(str(node.workspaceName) || api.t('memory.graphLegendGlobal'))}${result.fact ? ` · ${api.escapeHtml(str(result.fact))}` : ''}</p></li>`];
    });
    modal.side.innerHTML = rows.length ? `<ul class="memory-graph-links">${rows.join('')}</ul>` : emptyBlock(api.t('memory.none'));
    modal.side.querySelectorAll<HTMLButtonElement>('[data-graph-result]').forEach((button) =>
      button.onclick = () => void focus(button.dataset.graphResult ?? ''));
  };
  await draw();
}

const ANCHOR_STATUS: Record<string, LocaleKey> = {
  fresh: 'memory.anchorFresh', stale: 'memory.anchorStale', missing: 'memory.anchorMissing', unknown: 'memory.anchorUnknown',
};

function anchorIssueRows(issues: unknown[]): string {
  const { t, escapeHtml } = need();
  return issues.map((item) => {
    const issue = item as Record<string, unknown>;
    return `<details data-anchor-entry="${escapeHtml(str(issue.id))}" data-anchor-scope="${escapeHtml(str(issue.scope))}">
      <summary>${escapeHtml(str(issue.name))} · ${escapeHtml(memoryScopeLabel(str(issue.scope)))} · ${escapeHtml(t('memory.anchorCounts', { changed: num(issue.changed), missing: num(issue.missing) }))}</summary>
      <div data-anchor-detail></div>
    </details>`;
  }).join('');
}

async function loadAnchorDetail(details: HTMLDetailsElement, canWrite: boolean, onUpdated: () => void): Promise<void> {
  const { t, escapeHtml, toast, openAnchorPath } = need();
  const target = details.querySelector<HTMLElement>('[data-anchor-detail]');
  if (!target) return;
  const entryId = details.dataset.anchorEntry;
  const entryScope = details.dataset.anchorScope;
  target.innerHTML = loading();
  const result = await request({ type: 'memory', action: 'anchor_detail', entryId, entryScope });
  if (!details.isConnected || !details.open) return;
  const failure = errorOf(result);
  if (failure) { target.innerHTML = errorBlock(failure); return; }
  const entry = (payloadOf(result).entry ?? {}) as Record<string, unknown>;
  const anchors = Array.isArray(entry.anchors) ? entry.anchors as Record<string, unknown>[] : [];
  target.innerHTML = `<p>${escapeHtml(str(entry.summary))}</p><pre class="status-output">${escapeHtml(str(entry.body))}</pre>` +
    anchors.map((anchor, index) => {
      const status = t(ANCHOR_STATUS[str(anchor.status)] ?? 'memory.anchorUnknown');
      const movedTo = str(anchor.movedTo);
      const showTarget = Boolean(movedTo) || (anchor.status !== 'missing' && (anchor.kind === 'file' || anchor.kind === 'dir'));
      return `<div class="panel-row"><div class="panel-row-body">
        <span class="panel-row-title">${escapeHtml(str(anchor.label))}</span>
        <span class="panel-row-sub" title="${escapeHtml(str(anchor.detail))}">${escapeHtml(status)}</span>
        ${movedTo ? `<span class="panel-row-sub">${escapeHtml(t('memory.anchorMovedTo', { path: movedTo }))}</span>` : ''}
        </div><div class="panel-row-actions">
        ${showTarget ? `<button class="btn-ghost" data-open-anchor="${index}">${escapeHtml(t('memory.openAnchor'))}</button>` : ''}
        ${canWrite && anchor.token ? `<button class="btn-ghost" data-refresh-anchor="${index}">${escapeHtml(t(movedTo ? 'memory.relocateAnchor' : 'memory.refreshAnchor'))}</button>` : ''}
        </div></div>`;
    }).join('');
  target.querySelectorAll<HTMLButtonElement>('[data-open-anchor]').forEach((button) => {
    const anchor = anchors[Number(button.dataset.openAnchor)];
    button.onclick = () => openAnchorPath(str(anchor.movedTo) || str(anchor.path), anchor.kind === 'dir' ? 'directory' : 'file');
  });
  target.querySelectorAll<HTMLButtonElement>('[data-refresh-anchor]').forEach((button) => {
    const anchor = anchors[Number(button.dataset.refreshAnchor)];
    button.onclick = async () => {
      const movedTo = str(anchor.movedTo);
      const label = str(anchor.label);
      const confirmation = movedTo ? t('memory.confirmRelocate', { from: label, to: movedTo }) : t('memory.confirmAnchor', { path: label });
      if (!window.confirm(confirmation)) return;
      button.disabled = true;
      const update = await request({ type: 'memory', action: 'refresh_anchor', entryId, entryScope, anchorToken: anchor.token, confirm: true });
      const failure = errorOf(update);
      if (failure) {
        toast('error', failure, 6000);
        if (details.isConnected && details.open) void loadAnchorDetail(details, canWrite, onUpdated);
        return;
      }
      toast('success', t('memory.anchorUpdated'));
      if (details.isConnected) onUpdated();
    };
  });
}

const ORPHAN_ACTION: Record<string, LocaleKey> = {
  drop: 'memory.orphanDrop', merge: 'memory.orphanMerge', anchor: 'memory.orphanAttach', review: 'memory.orphanManual',
};

function graphOrphanRows(edges: Record<string, unknown>[], canWrite: boolean): string {
  const { t, escapeHtml } = need();
  return edges.map((edge, index) => {
    const src = (edge.src ?? {}) as Record<string, unknown>;
    const dst = (edge.dst ?? {}) as Record<string, unknown>;
    const title = `${str(src.name)} → ${str(edge.relation)} → ${str(dst.name)}`;
    const verb = t(ORPHAN_ACTION[str(edge.verdict)] ?? 'memory.orphanManual');
    const candidates = Array.isArray(edge.candidates) ? edge.candidates as Record<string, unknown>[] : [];
    return `<details><summary>${escapeHtml(title)} · ${escapeHtml(memoryScopeLabel(str(edge.scope)))}</summary>
      <div class="panel-row"><div class="panel-row-body">
      ${edge.fact ? `<span class="panel-row-title">${escapeHtml(str(edge.fact))}</span>` : ''}
      <span class="panel-row-sub">${escapeHtml(str(edge.reason))}</span>
      ${candidates.length ? `<span class="panel-row-sub">${escapeHtml(t('memory.orphanCandidates', { names: candidates.map((item) => str(item.name)).join(', ') }))}</span>` : ''}
      </div>${canWrite && edge.token ? `<div class="panel-row-actions"><button type="button" class="btn-ghost" data-resolve-orphan="${index}">${escapeHtml(verb)}</button></div>` : ''}</div></details>`;
  }).join('');
}

function graphComponentRows(components: Record<string, unknown>[], canWrite: boolean): string {
  const { t, escapeHtml } = need();
  return components.map((component, index) => {
    const members = Array.isArray(component.members) ? component.members as Record<string, unknown>[] : [];
    const evidence = Array.isArray(component.evidence) ? component.evidence as Record<string, unknown>[] : [];
    const facts = Array.isArray(component.facts) ? component.facts.map(str).filter(Boolean) : [];
    const heading = t('memory.graphComponentTitle', { name: str(members[0]?.name), count: members.length });
    return `<details><summary>${escapeHtml(heading)}</summary><div class="panel-row"><div class="panel-row-body">
      <span class="panel-row-sub">${escapeHtml(members.map((member) => str(member.name)).join(' · '))}</span>
      ${facts.map((fact) => `<span class="panel-row-sub">${escapeHtml(fact)}</span>`).join('')}
      <span class="panel-row-sub">${escapeHtml(evidence.length
        ? t('memory.graphComponentFile', { path: str(evidence[0]?.file) }) : t('memory.graphComponentPending'))}</span>
      </div>${canWrite && component.token ? `<div class="panel-row-actions"><button class="btn-ghost" type="button" data-resolve-component="${index}">${escapeHtml(t('memory.orphanAttach'))}</button></div>` : ''}</div></details>`;
  }).join('');
}

async function renderMemory(container: HTMLElement): Promise<void> {
  const api = need();
  type MemoryTab = 'topics' | 'timeline' | 'overview' | 'profile' | 'health' | 'graph_orphans' | 'audit' | 'storage';
  let previousBytes: number | undefined;
  type Note = Record<string, unknown>;
  const esc = api.escapeHtml;
  const profileSections = (edges: Note[]): string => {
    const groups = new Map<string, Note[]>();
    for (const edge of edges) {
      const text = `${str(edge.relation)} ${str(edge.text)}`;
      const label = /hobby|interest|兴趣|爱好|旅行|摄影/i.test(text) ? api.t('memory.hobbies')
        : /prefer|习惯|偏好|希望|要求/i.test(text) ? api.t('memory.preferences')
        : /works_at|occupation|职级|工程师|工作|研发|岗位/i.test(text) ? api.t('memory.career') : api.t('memory.about');
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label)!.push(edge);
    }
    return [...groups].map(([label, rows]) => `<section class="kb-profile"><h3>${esc(label)}</h3><ul>${rows.map(edge =>
      `<li>${esc(str(edge.text).replace(/^用户兴趣之一[：:]\s*/, ''))}</li>`).join('')}</ul></section>`).join('');
  };
  const noteTime = (note: Note) => Date.parse(str(note.updatedAt)) || 0;
  const dateLabel = (note: Note) => noteTime(note) ? new Date(noteTime(note)).toLocaleDateString() : api.t('memory.undated');
  const excerpt = (note: Note) => {
    const name = str(note.name);
    const text = str(note.summary);
    return (name && text.startsWith(name) ? text.slice(name.length).replace(/^[\s:：—-]+/, '') : text) || name || text;
  };
  const noteRow = (note: Note) => {
    const related = Array.isArray(note.related) ? note.related.map(str) : [];
    return `<details class="kb-note" data-note="${esc(str(note.id))}"><summary>${esc(excerpt(note))}${note.snippet ? `<div class="kb-meta">${esc(str(note.snippet))}</div>` : ''}</summary>
      <div class="kb-meta">${esc(dateLabel(note))} · ${esc(memoryTypeLabel(str(note.type)))}
      ${related.map(t => `<button class="btn-ghost" data-related="${esc(t)}">${esc(t)} →</button>`).join('')}</div>
      <button class="btn-ghost" data-compose="ask">${api.t('memory.ask')}</button><div class="kb-body"></div></details>`;
  };
  const renderLibrary = (notes: Note[], timeline: boolean, filter: string) => {
    const groups = new Map<string, Note[]>();
    notes.forEach(note => {
      const label = timeline ? dateLabel(note) : str(note.topic) || api.t('memory.other');
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label)!.push(note);
    });
    if (!groups.size) return emptyBlock(api.t(notes.length ? 'memory.noHits' : 'memory.none'));
    return [...groups].map(([label, rows], index) => timeline
      ? `<section class="kb-day"><h3>${esc(label)}</h3>${rows.map(noteRow).join('')}</section>`
      : `<details class="kb-topic" ${filter ? 'open' : ''}><summary>
         ${index === 0 && !filter ? `<small>${api.t('memory.latest')} · ${esc(dateLabel(rows[0]))}</small>` : ''}
         <strong>${esc(label)} <small>${rows.length}</small></strong>
         <span class="kb-preview">${esc(excerpt(rows[0]))}</span><span class="kb-read">${api.t('memory.read')} →</span>
         </summary><button class="btn-ghost" data-compose="topic">${api.t('memory.topic')}</button>
         <button class="btn-ghost" data-explore="${esc(label)}" aria-expanded="false">${api.t('memory.explore')}</button>
         <section class="kb-links" aria-live="polite" hidden></section>${rows.map(noteRow).join('')}</details>`).join('');
  };
  /** 类型过滤只影响概览的客户端展示，切 tab 仍然保留。 */
  let typeFilter = 'all';
  const hiddenPairs = new Set<string>();

  const draw = async (tab: MemoryTab, query = ''): Promise<void> => {
    container.innerHTML = loading();
    const reading = tab === 'topics' || tab === 'timeline';
    const env = await request({ type: 'memory', action: reading ? 'library' : tab, limit: 200 });
    const failure = errorOf(env);
    const payload = payloadOf(env);
    const enabled = payload.enabled !== false;
    const paused = payload.paused === true;
    const head = reading || tab === 'profile' ? `<header class="kb-head"><div><h2>${api.t('memory.library')}</h2>
      <button class="btn-ghost" data-tab="overview">${api.t('memory.manage')}</button></div>
      <nav class="panel-tabs">${(['topics', 'timeline', 'profile'] as const).map(key => `<button class="${key === tab ? 'active' : ''}" aria-pressed="${tab === key}" data-tab="${key}">${api.t(`memory.${key}`)}</button>`).join('')}
      <button id="panel-memory-graph">${api.t('memory.openGraph')}</button></nav>
      ${reading && enabled ? `<button class="btn-ghost" data-compose="weekly">${api.t('memory.reports')}</button>` : ''}
      ${reading ? `<form class="panel-search"><input maxlength="200" class="field-input" type="search" id="kb-filter" aria-label="${api.t('memory.filterNotes')}" placeholder="${api.t('memory.filterNotes')}"><button class="btn-ghost">${api.t('memory.search')}</button></form>` : ''}</header>` :
      shell(
        api.t('memory.title'),
        api.t('memory.hint'),
        `<div class="panel-tabs">
        <button data-tab="topics">← ${api.t('memory.library')}</button>
        <button class="${tab === 'overview' ? 'active' : ''}" data-tab="overview">${api.t('memory.overview')}</button>
        <button data-tab="profile">${api.t('memory.profile')}</button>
        <button class="${tab === 'health' ? 'active' : ''}" data-tab="health">${api.t('memory.health')}</button>
        <button class="${tab === 'graph_orphans' ? 'active' : ''}" data-tab="graph_orphans">${api.t('memory.orphanReview')}</button>
        <button class="${tab === 'audit' ? 'active' : ''}" data-tab="audit">${api.t('memory.audit')}</button>
        <button class="${tab === 'storage' ? 'active' : ''}" data-tab="storage">存储与清理</button>
      </div>` +
          `<div class="panel-search"><input id="panel-memory-query" class="field-input" type="text" value="${api.escapeHtml(query)}" placeholder="${api.escapeHtml(api.t('memory.searchPlaceholder'))}" autocomplete="off" spellcheck="false" /><button class="btn-ghost" id="panel-memory-search">${api.t('memory.search')}</button><button class="btn-ghost" id="panel-memory-graph">${api.t('memory.openGraph')}</button><button class="btn-ghost" id="panel-memory-reflect">${api.t('memory.reflect')}</button></div>`,
      );
    const banner = !enabled
      ? `<p class="panel-note">${api.escapeHtml(api.t('memory.disabled'))}</p>`
      : paused
        ? `<p class="panel-note">${api.escapeHtml(api.t('memory.paused'))}</p>`
        : '';
    if (failure) {
      container.innerHTML = head + banner + errorBlock(failure);
      container.querySelector('#panel-memory-graph')?.addEventListener('click', () => void openMemoryGraph());
      return;
    }

    let body = '';
    const orphans = tab === 'graph_orphans' && Array.isArray(payload.edges) ? payload.edges as Record<string, unknown>[] : [];
    const components = tab === 'graph_orphans' && Array.isArray(payload.components) ? payload.components as Record<string, unknown>[] : [];
    const batch = tab === 'graph_orphans' ? payload.verifiedBatch as Record<string, unknown> | undefined : undefined;
    const notes = reading && enabled && Array.isArray(payload.entries) ? (payload.entries as Note[]).slice().sort((a, b) => noteTime(b) - noteTime(a)) : [];
    if (reading) {
      body = `<div class="kb-results">${enabled ? renderLibrary(notes, tab === 'timeline', '') : ''}</div>`;
    } else if (tab === 'overview') {
      const counts = (payload.counts ?? {}) as Record<string, unknown>;
      const entries = Array.isArray(payload.entries) ? (payload.entries as Array<Record<string, unknown>>) : [];
      const shown = typeFilter === 'all' ? entries : entries.filter((entry) => (str(entry.type) || 'unknown') === typeFilter);
      body =
        `<div class="settings-block">${memoryStats(counts)}</div>` +
        `<div class="settings-block">${entries.length ? memoryTypeFilters(entries, typeFilter) : ''}<div class="memory-grid">${
          shown.length ? shown.map(memoryCard).join('') : emptyBlock(api.t('memory.none'))
        }</div></div>`;
    } else if (tab === 'profile') {
      const internalized = Array.isArray(payload.internalized) ? (payload.internalized as Array<Record<string, unknown>>) : [];
      const candidates = Array.isArray(payload.candidates) ? (payload.candidates as Array<Record<string, unknown>>) : [];
      const primary = payload.primary as Record<string, unknown> | null;
      body =
        `<div class="settings-block"><div class="settings-block-head"><b>${api.t('memory.primary')}</b><span>${api.escapeHtml(primary ? str(primary.name) : api.t('memory.none'))}</span></div>${
          internalized.length ? profileSections(internalized) : emptyBlock(api.t('memory.noInternalized'))
        }</div>` +
        `<div class="settings-block"><div class="settings-block-head"><b>${api.t('memory.candidates')}</b></div>${
          candidates.length ? candidates.map((edge) => profileEdgeRow(edge, ['confirm', 'drop'])).join('') : emptyBlock(api.t('memory.noCandidates'))
        }</div>`;
    } else if (tab === 'health') {
      const lines = Array.isArray(payload.lines) ? (payload.lines as string[]) : [];
      body = `<div class="settings-block"><pre class="status-output">${api.escapeHtml(lines.join('\n'))}</pre></div>`;
      const issues = Array.isArray(payload.anchorIssues) ? payload.anchorIssues : [];
      if (issues.length) body += `<div class="settings-block"><div class="settings-block-head"><b>${api.t('memory.anchorReview')}</b></div>${anchorIssueRows(issues)}</div>`;
    } else if (tab === 'graph_orphans') {
      body = `${components.length ? `<div class="settings-block"><div class="settings-block-head"><b>${api.escapeHtml(api.t('memory.graphComponents', { count: components.length }))}</b>${batch && enabled && !paused
        ? `<button type="button" class="btn-ghost" data-resolve-verified>${api.escapeHtml(api.t('memory.graphComponentBatch', { count: num(batch.count) }))}</button>` : ''}</div>${graphComponentRows(components, enabled && !paused)}</div>` : ''}
        <div class="settings-block">${orphans.length
        ? `<p class="panel-note">${api.escapeHtml(api.t('memory.orphansShown', { shown: orphans.length, total: num(payload.total) }))}</p>${graphOrphanRows(orphans, enabled && !paused)}`
        : emptyBlock(api.t('memory.noOrphans'))}</div>`;
    } else {
      const records = Array.isArray(payload.records) ? (payload.records as Array<Record<string, unknown>>) : [];
      body = `<div class="settings-block">${
        records.length
          ? records.map((record) => {
            const ids = Array.isArray(record.ids) ? record.ids.map(str).join(', ') : str(record.entryId ?? record.id);
            const meta = [ids, whenText(str(record.at ?? record.ts)), str(record.detail)].filter(Boolean).join(' · ');
            return `<div class="panel-row"><div class="panel-row-body"><span class="panel-row-title">${api.escapeHtml(str(record.action) || str(record.op))}</span><span class="panel-row-sub">${api.escapeHtml(meta)}</span></div></div>`;
          }).join('')
          : emptyBlock(api.t('memory.noAudit'))
      }</div>`;
    }

    container.innerHTML = reading || tab === 'profile' ? `<div class="kb-space">${head + banner + body}</div>` : head + banner + body;
    if (tab === 'storage') {
      const total = num(payload.total);
      const size = (n:number) => n < 1000 ? `${n} B` : n < 1e6 ? `${(n/1e3).toFixed(1)} KB` : n < 1e9 ? `${(n/1e6).toFixed(2)} MB` : `${(n/1e9).toFixed(2)} GB`;
      const rows = (key:string):Note[] => Array.isArray(payload[key]) ? payload[key] as Note[] : [];
      const candidates = rows('candidates');
      const archived = rows('archived');
      const delta = previousBytes === undefined ? 0 : total - previousBytes;
      if (!payload.partial) previousBytes = total;
      const disabled = !enabled || paused ? 'disabled' : '';
      container.innerHTML = head + banner + `<section class="settings-block kb-space"><h3>当前项目 .mocode · ${size(total)} <button class="btn-ghost" data-tab="storage">重新扫描</button></h3>
        <p>${payload.partial ? '部分路径不可读取或为链接，统计不完整。' : delta ? `较上次扫描${delta > 0 ? '增加' : '减少'} ${size(Math.abs(delta))}` : ''}</p>
        ${rows('groups').map(g => `<div class="panel-row"><span class="panel-row-body">${esc(str(g.name))}</span><progress max="${total || 1}" value="${num(g.bytes)}"></progress> ${size(num(g.bytes))}</div>`).join('')}
        <p>容量提醒（GB） <input type="number" min="0" step="any" data-budget placeholder="仅本次查看"> <span role="status"></span></p>
        <h3>过期轮转日志 · 可清理 ${size(candidates.reduce((n,c)=>n+num(c.bytes),0))}</h3>
        <p>只删除勾选的日志，不删除会话、快照、附件或模型。每次最多 500 项。</p>
        ${candidates.map((c,i)=>`<label class="panel-row"><input type="checkbox" data-log="${i}" ${disabled}><span>${esc(str(c.path))} · ${size(num(c.bytes))}<br><small>${esc(str(c.reason))}</small></span></label>`).join('')}
        <button class="btn-ghost danger" data-clean disabled>清理所选</button>
        <details><summary>已归档的项目记忆 · ${archived.length}</summary><p>归档不会释放磁盘空间。恢复后可重新参与召回。</p>
        ${archived.map((e,i)=>`<div class="panel-row"><span class="panel-row-body">${esc(str(e.summary)||str(e.name))}</span><button class="btn-ghost" data-restore="${i}" ${disabled}>恢复</button></div>`).join('')}</details></section>`;
      const budget = container.querySelector<HTMLInputElement>('[data-budget]')!;
      budget.oninput = () => {budget.nextElementSibling!.textContent = budget.valueAsNumber > 0 && total > budget.valueAsNumber*1e9 ? '已超出提醒值，不会自动删除' : '';};
      const clean = container.querySelector<HTMLButtonElement>('[data-clean]')!;
      const selection = () => Array.from(container.querySelectorAll<HTMLInputElement>('[data-log]:checked'),box=>candidates[Number(box.dataset.log)]);
      container.querySelectorAll('[data-log]').forEach(box=>box.addEventListener('change',()=>{
        const selected = selection();
        clean.disabled = !selected.length || selected.length > 500;
        clean.textContent = `清理所选 ${selected.length} 项 · 预计释放 ${size(selected.reduce((n,c)=>n+num(c.bytes),0))}`;
      }));
      clean.onclick = async () => {
        const selected = selection();
        if (!window.confirm(`${clean.textContent}。将永久删除这些日志，无法撤销。继续？`)) return;
        clean.disabled = true;
        const res = await request({type:'memory',action:'clean_storage',confirm:true,storageTokens:selected.map(c=>c.token)});
        const result = payloadOf(res);
        const error = errorOf(res);
        api.toast(error ? 'error':'success',error || `删除 ${num(result.removed)} 项，释放 ${size(num(result.bytes))}，跳过 ${num(result.skipped)} 项`,6000);
        if (clean.isConnected) void draw('storage');
      };
      container.querySelectorAll<HTMLButtonElement>('[data-restore]').forEach(button=>button.onclick = async () => {
        const note = archived[Number(button.dataset.restore)];
        if (!window.confirm(`恢复记忆：${str(note.summary)||str(note.name)}？`)) return;
        button.disabled = true;
        const res = await request({type:'memory',action:'restore_entry',entryId:note.id,confirm:true});
        const error = errorOf(res);
        if (error) {api.toast('error',error,6000); button.disabled=false;}
        else if (button.isConnected) void draw('storage');
      });
    }
    const filter = container.querySelector<HTMLInputElement>('#kb-filter');
    const results = container.querySelector<HTMLElement>('.kb-results');
    if (filter && results) {
      filter.disabled = !enabled;
      results.addEventListener('click', async event => {
        const trigger = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-explore]');
        if (!trigger) return;
        const area = trigger.nextElementSibling as HTMLElement;
        area.hidden = !area.hidden;
        trigger.setAttribute('aria-expanded', String(!area.hidden));
        area.replaceChildren();
        if (area.hidden) return;
        trigger.disabled = true;
        area.innerHTML = loading();
        const response = await request({type:'memory', action:'library'});
        trigger.disabled = false;
        if (!area.isConnected) return;
        const failure = errorOf(response);
        if (failure) { area.innerHTML = errorBlock(failure); return; }
        const links = discoverLinks(list(payloadOf(response).entries), trigger.dataset.explore!, hiddenPairs);
        area.replaceChildren();
        const side = (note: Note) => `<div><strong>${esc(str(note.topic))}</strong><p>${esc(str(note.summary))}</p>
          <small>${esc(dateLabel(note))} · ${esc(str(note.seededFrom) || str(note.fromSession))}</small>
          ${note.fromSession ? source(str(note.fromSession)) : ''}</div>`;
        for (const link of links) {
          const card = document.createElement('article');
          card.dataset.pair = link.pair;
          const issues = link.issues.join(' · ');
          card.innerHTML = `<strong>${api.t('memory.common')} · ${esc(issues)}</strong>
            <div class="kb-sides">${side(link.left)}${side(link.right)}</div>
            <button class="btn-ghost" data-compare>${api.t('memory.compare')}</button>
            <button class="btn-ghost" data-dismiss>${api.t('memory.dismiss')}</button>`;
          card.querySelector<HTMLButtonElement>('[data-compare]')!.onclick = () => {
            openKnowledgeDraft(container, 'ask', [link.left, link.right], `${api.t('memory.comparePrompt')} ${issues}`);
          };
          card.querySelector<HTMLButtonElement>('[data-dismiss]')!.onclick = () => {
            hiddenPairs.add(link.pair);
            results.querySelectorAll<HTMLElement>('[data-pair]').forEach(item => {
              if (item.dataset.pair !== link.pair) return;
              const parent = item.parentElement!;
              item.remove();
              if (!parent.childElementCount) parent.textContent = api.t('memory.noLinks');
            });
          };
          area.append(card);
        }
        if (!links.length) area.textContent = api.t('memory.noLinks');
      });
      container.querySelector('.kb-space')?.addEventListener('click', event => {
        const button = (event.target as HTMLElement).closest<HTMLElement>('[data-compose]');
        if (!button) return;
        const selected = button.closest<HTMLElement>('[data-note]')?.dataset.note;
        const topic = button.closest('.kb-topic')?.querySelector<HTMLElement>('[data-note]')?.dataset.note;
        const label = notes.find(n => n.id === topic)?.topic;
        const pool = selected ? notes.filter(n => n.id === selected) : label ? notes.filter(n => n.topic === label) : notes;
        openKnowledgeDraft(container, button.dataset.compose!, pool);
      });
      const list = (value: unknown): Note[] => Array.isArray(value) ? value : [];
      const source = (session: string, ref = '') => `<details data-session="${esc(session)}" data-ref="${esc(ref)}"><summary>${api.t('memory.sessionStart')}</summary><div class="kb-context"></div></details>`;
      const context = async (row: HTMLElement, radius: number) => {
        const target = row.querySelector<HTMLElement>('.kb-context')!;
        const response = await request({type: 'memory', action: 'context', entryId: row.dataset.session, query: row.dataset.ref || undefined, limit: radius});
        const data = payloadOf(response);
        if (!target.isConnected) return;
        if (errorOf(response) || data.missing) { target.innerHTML = errorBlock(errorOf(response) || api.t('memory.unavailable')); return; }
        target.innerHTML = list(data.messages).map(m => `<article class="kb-message" ${m.matched ? 'data-match' : ''}><b>${esc(str(m.role))}</b><div>${esc(str(m.text))}</div></article>`).join('');
        if (data.more && radius < 100) {
          const more = document.createElement('button');
          more.className = 'btn-ghost';
          more.textContent = api.t('memory.moreContext');
          more.onclick = () => { more.disabled = true; void context(row, Math.min(100, radius * 3)); };
          target.append(more);
        }
        target.querySelector('[data-match]')?.scrollIntoView({block:'nearest'});
      };
      results.addEventListener('toggle', async event => {
        const row = event.target;
        if (!(row instanceof HTMLDetailsElement) || !row.open) return;
        if (row.dataset.session) { await context(row, 2); return; }
        if (!row.dataset.note) return;
        const body = row.querySelector<HTMLElement>('.kb-body')!;
        body.innerHTML = loading();
        const response = await request({type:'memory', action:'note', entryId:row.dataset.note});
        const data = payloadOf(response);
        if (errorOf(response) || data.missing) { body.innerHTML = errorBlock(errorOf(response) || api.t('memory.unavailable')); return; }
        body.innerHTML = `<article class="kb-message">${esc(str(data.body))}</article>` +
          (data.seededFrom ? `<div>${api.t('memory.fileRef')} · ${esc(str(data.seededFrom))}</div>` : '') +
          (data.fromSession ? source(str(data.fromSession)) : !data.seededFrom ? api.t('memory.noRef') : '');
      }, true);
      let generation = 0;
      const search = async () => {
        const query = filter.value.trim();
        const epoch = ++generation;
        if (!enabled) return;
        if (!query) { results.innerHTML = renderLibrary(notes, tab === 'timeline', ''); return; }
        results.innerHTML = loading();
        const response = await request({type:'memory', action:'library', query});
        if (!results.isConnected || generation !== epoch) return;
        const data = payloadOf(response);
        const matches = list(data.entries).sort((a,b) => noteTime(b)-noteTime(a));
        const facts = list(data.facts);
        results.innerHTML = errorOf(response) ? errorBlock(errorOf(response)!) : (matches.length ? renderLibrary(matches, tab === 'timeline', query) : '') +
          (facts.length ? `<h3>${api.t('memory.facts')}</h3>` + facts.map(f => `<article class="kb-message">${esc(str(f.text))}${f.fromSession ? source(str(f.fromSession)) : ''}</article>`).join('') : '');
        const history = document.createElement('section');
        history.className = 'kb-day';
        history.innerHTML = `<h3>${api.t('memory.history')}</h3>`;
        results.append(history);
        const status = document.createElement('div');
        history.append(status);
        let partial = false;
        const scan = async (cursor?: string): Promise<void> => {
          status.innerHTML = loading();
          const page = await request({type:'memory', action:'history_search', query, entryId:cursor});
          if (!history.isConnected || generation !== epoch) return;
          const report = payloadOf(page);
          partial ||= !!report.partial;
          const hits = list(report.hits);
          status.insertAdjacentHTML('beforebegin', hits.map(h => `<details data-session="${esc(str(h.session))}" data-ref="${esc(str(h.ref))}"><summary><small>${esc(whenText(str(h.at)))} · ${esc(str(h.role))}</small><div>${esc(str(h.text))}</div></summary><div class="kb-context"></div></details>`).join(''));
          const next = str(report.next);
          if (next && !history.querySelector('details')) return scan(next);
          status.innerHTML = errorOf(page) ? errorBlock(errorOf(page)!) : partial ? esc(api.t('memory.partial')) : !history.querySelector('details') ? emptyBlock(api.t('memory.noHits')) : '';
          if (next || errorOf(page)) {
            const more = document.createElement('button');
            more.className = 'btn-ghost';
            more.textContent = api.t('memory.moreHits');
            more.onclick = () => void scan(next || cursor);
            status.append(more);
          }
        };
        await scan();
      };
      filter.form!.onsubmit = e => { e.preventDefault(); void search(); };
      filter.oninput = () => { generation++; if (!filter.value.trim()) void search(); else results.innerHTML = renderLibrary(notes.filter(n => [n.name,n.summary,n.topic].some(v => str(v).toLowerCase().includes(filter.value.trim().toLowerCase()))), tab === 'timeline', filter.value); };
      results.onclick = e => {
        const button = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-related]');
        if (button) { filter.value = button.dataset.related!; void search(); }
      };
      results.onkeydown = e => {
        if (e.key !== 'Escape') return;
        const open = (e.target as HTMLElement).closest<HTMLDetailsElement>('details[open]');
        if (open) { open.open = false; open.querySelector('summary')?.focus(); e.stopPropagation(); }
      };
    }
    const applyComponent = async (button: HTMLButtonElement, item: Record<string, unknown>, confirmation: string): Promise<void> => {
      if (!window.confirm(confirmation)) return;
      button.disabled = true;
      const result = await request({ type: 'memory', action: 'resolve_graph_orphan', entryId: item.id, reviewToken: item.token, confirm: true });
      const error = errorOf(result);
      if (error) api.toast('error', error, 6000);
      else api.toast('success', api.t('memory.orphanResolved'));
      if (button.isConnected) void draw('graph_orphans', query);
    };
    const batchButton = container.querySelector<HTMLButtonElement>('[data-resolve-verified]');
    if (batchButton && batch) batchButton.onclick = () => void applyComponent(batchButton, batch,
      api.t('memory.graphComponentBatchConfirm', { count: num(batch.count) }));
    container.querySelectorAll<HTMLButtonElement>('[data-resolve-component]').forEach((button) => {
      const component = components[Number(button.dataset.resolveComponent)];
      const file = (component?.evidence as Record<string, unknown>[] | undefined)?.[0]?.file;
      if (component) button.onclick = () => void applyComponent(button, component, api.t('memory.graphComponentFile', { path: str(file) }));
    });
    container.querySelectorAll<HTMLButtonElement>('[data-resolve-orphan]').forEach((button) => {
      const edge = orphans[Number(button.dataset.resolveOrphan)];
      button.onclick = async () => {
        if (!window.confirm(api.t('memory.confirmOrphan', { reason: str(edge.reason) }))) return;
        button.disabled = true;
        const result = await request({ type: 'memory', action: 'resolve_graph_orphan', entryId: edge.edgeId, reviewToken: edge.token, confirm: true });
        const error = errorOf(result);
        if (error) api.toast('error', error, 6000);
        else api.toast('success', api.t('memory.orphanResolved'));
        if (button.isConnected) void draw('graph_orphans', query);
      };
    });
    container.querySelectorAll<HTMLDetailsElement>('[data-anchor-entry]').forEach((details) => {
      details.ontoggle = () => {
        if (details.open) void loadAnchorDetail(details, enabled && !paused, () => void draw('health', query));
      };
    });

    // 图谱是弹窗入口：面板里的任何位置（tab 头与概览卡片）都能打开它。
    container.querySelectorAll<HTMLButtonElement>('[data-open-graph], #panel-memory-graph').forEach((button) =>
      button.addEventListener('click', () => void openMemoryGraph()),
    );
    container.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((button) =>
      button.addEventListener('click', () => void draw(button.dataset.tab as MemoryTab, query)),
    );
    container.querySelectorAll<HTMLButtonElement>('[data-memory-filter]').forEach((button) =>
      button.addEventListener('click', () => {
        typeFilter = button.dataset.memoryFilter ?? 'all';
        void draw('overview', query);
      }),
    );
    const input = container.querySelector<HTMLInputElement>('#panel-memory-query');
    const doSearch = async (): Promise<void> => {
      const text = input?.value.trim() ?? '';
      if (!text) return;
      const result = await request({ type: 'memory', action: 'search', query: text, limit: 20 });
      const error = errorOf(result);
      if (error) { api.toast('error', error, 6000); return; }
      const hits = Array.isArray(payloadOf(result).entries) ? (payloadOf(result).entries as Array<Record<string, unknown>>) : [];
      container.innerHTML =
        head +
        `<div class="settings-block"><div class="settings-block-head"><b>${api.t('memory.searchResults')}</b><span>${api.escapeHtml(text)}</span></div>${
          hits.length ? `<div class="memory-grid">${hits.map(memoryCard).join('')}</div>` : emptyBlock(api.t('memory.noHits'))
        }</div>`;
      bindForget();
      container.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((button) =>
        button.addEventListener('click', () => void draw(button.dataset.tab as MemoryTab, text)),
      );
    };
    container.querySelector<HTMLButtonElement>('#panel-memory-search')?.addEventListener('click', () => void doSearch());
    input?.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); void doSearch(); } });
    container.querySelector<HTMLButtonElement>('#panel-memory-reflect')?.addEventListener('click', async () => {
      const result = await request({ type: 'memory', action: 'reflect' });
      const error = errorOf(result);
      if (error) { api.toast('error', error, 6000); return; }
      api.toast('success', api.t('memory.reflected'));
    });

    /**
     * 遗忘需要二次确认：记忆库是用户长期资产，误删一条要走反思重新长出来。
     * 协议侧也要求 confirm:true —— 两边各挡一次，任何一边漏了都不会静默删除。
     */
    function bindForget(): void {
      container.querySelectorAll<HTMLButtonElement>('[data-forget]').forEach((button) =>
        button.addEventListener('click', async () => {
          if (button.dataset.armed !== '1') {
            button.dataset.armed = '1';
            button.textContent = api.t('memory.forgetConfirm');
            setTimeout(() => {
              if (button.dataset.armed === '1' && button.isConnected) {
                button.dataset.armed = '';
                button.textContent = api.t('memory.forget');
              }
            }, 5000);
            return;
          }
          const result = await request({ type: 'memory', action: 'forget', entryId: button.dataset.forget ?? '', confirm: true });
          const error = errorOf(result);
          if (error) { api.toast('error', error, 6000); return; }
          api.toast('success', api.t('memory.forgotten'));
          void draw(tab, query);
        }),
      );
    }
    bindForget();

    container.querySelectorAll<HTMLButtonElement>('[data-confirm]').forEach((button) =>
      button.addEventListener('click', async () => {
        const result = await request({ type: 'memory', action: 'confirm', entryId: button.dataset.confirm ?? '', confirm: true });
        const error = errorOf(result);
        if (error) { api.toast('error', error, 6000); return; }
        api.toast('success', api.t('memory.confirmed'));
        void draw('profile', query);
      }),
    );
    // 撤销同遗忘一样要点两次：误点一次就把一条画像从待确认区踢掉，用户还得自己找回来。
    container.querySelectorAll<HTMLButtonElement>('[data-drop]').forEach((button) =>
      button.addEventListener('click', async () => {
        if (button.dataset.armed !== '1') {
          button.dataset.armed = '1';
          button.textContent = api.t('memory.dropConfirm');
          setTimeout(() => {
            if (button.dataset.armed === '1' && button.isConnected) {
              button.dataset.armed = '';
              button.textContent = api.t('memory.drop');
            }
          }, 5000);
          return;
        }
        const result = await request({ type: 'memory', action: 'drop', entryId: button.dataset.drop ?? '', confirm: true });
        const error = errorOf(result);
        if (error) { api.toast('error', error, 6000); return; }
        api.toast('success', api.t('memory.dropped'));
        void draw('profile', query);
      }),
    );
  };
  await draw('topics');
}

/** 面板入口：renderer 调它把整页内容渲染进容器。 */
export async function renderPanel(kind: PanelKind, container: HTMLElement): Promise<void> {
  activeKind = kind;
  if (kind === 'usage') return renderUsage(container);
  return renderMemory(container);
}



/** 当前展示的是哪块面板（切语言时 renderer 据此重绘）。 */
export function activePanelKind(): PanelKind | null {
  return activeKind;
}

function openKnowledgeDraft(container: HTMLElement, initial: string, pool: Record<string, unknown>[], prompt = '') {
  const api = need();
  const esc = api.escapeHtml;
  const report = initial === 'weekly';
  const dialog = document.createElement('dialog');
  dialog.className = 'kb-draft';
  const day = (date: Date) => Number.isNaN(date.getTime()) ? '' : `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
  const start = new Date();
  start.setDate(start.getDate()-6);
  const titles = {ask:api.t('memory.ask'),topic:api.t('memory.topic'),weekly:api.t('memory.weekly'),retro:api.t('memory.retro'),promotion:api.t('memory.promotion')};
  const topics = [...new Set(pool.map(n => str(n.topic)))];
  dialog.innerHTML = `<header><strong>${report ? api.t('memory.reports') : titles[initial as keyof typeof titles]}</strong><button class="btn-ghost" data-close>×</button></header>
    <fieldset>${report ? `<select class="field-input" data-kind>${(['weekly','retro','promotion'] as const).map(k => `<option value="${k}">${titles[k]}</option>`).join('')}</select>
    <input type="date" data-from value="${day(start)}"> — <input type="date" data-to value="${day(new Date())}">
    <select data-topic><option value="">${api.t('memory.topics')}</option>${topics.map(t => `<option>${esc(t)}</option>`).join('')}</select>` : ''}
    <p>${api.t('memory.disclosure')}</p><div class="kb-choices"></div>
    <button class="btn-ghost" data-review>${api.t('memory.review')}</button>
    <textarea class="field-input" rows="3" maxlength="4000" placeholder="${api.t('memory.instructions')}"></textarea></fieldset>
    <section data-preview></section><div role="status"></div>
    <button class="btn-ghost" data-run disabled>${api.t('memory.send')}</button>
    <button class="btn-ghost" data-stop hidden>${api.t('memory.stop')}</button>
    <article class="kb-message"></article><button class="btn-ghost" data-copy hidden>${api.t('memory.copyMd')}</button>`;
  container.append(dialog);
  const get = <T extends HTMLElement = HTMLButtonElement>(selector:string) => dialog.querySelector<T>(selector)!;
  const choices = get('.kb-choices'), preview = get('[data-preview]'), status = get('[role=status]');
  const run = get('[data-run]'), stop = get('[data-stop]'), copy = get('[data-copy]');
  const form = get<HTMLFieldSetElement>('fieldset');
  const question = get<HTMLTextAreaElement>('textarea');
  question.value = prompt;
  const output = get('article');
  let sources: {id:string;text:string}[] = [];
  let job = '';
  const reset = () => {
    sources = [];
    preview.replaceChildren();
    run.disabled = true;
    output.textContent = status.textContent = '';
    copy.hidden = true;
  };
  const populate = () => {
    reset();
    const from = report && get('[data-from]').value, to = report && get('[data-to]').value;
    const topic = report && get('[data-topic]').value;
    choices.innerHTML = pool.map((n,i) => {
      const date = day(new Date(str(n.updatedAt)));
      if ((topic && n.topic !== topic) || (from && date < from) || (to && date > to)) return '';
      return `<label><input type="checkbox" value="${i}" checked> ${esc(date)} · ${esc(str(n.summary) || str(n.name))}</label>`;
    }).join('') || emptyBlock(api.t('memory.none'));
  };
  populate();
  form.onchange = e => {
    if (e.target === question) return;
    if ((e.target as HTMLElement).matches('[type=checkbox]')) reset(); else populate();
  };
  get('[data-review]').onclick = async () => {
    reset();
    const selected = Array.from(choices.querySelectorAll<HTMLInputElement>('input:checked'), box => pool[Number(box.value)]);
    if (!selected.length || selected.length > 50) {status.textContent = api.t('memory.budget'); return;}
    form.disabled = true;
    status.innerHTML = loading();
    try {
      for (const n of selected) {
        if (!dialog.open) return;
        const id = str(n.id);
        const response = await request({type:'memory',action:'note',entryId:id});
        const text = str(payloadOf(response).body);
        if (!text) { status.textContent = errorOf(response) || api.t('memory.unavailable'); return; }
        sources.push({id,text});
      }
      if (sources.reduce((sum,s) => sum+s.text.length,0)>60000) {status.textContent = api.t('memory.budget'); return;}
      preview.innerHTML = sources.map((s,i) => `<details><summary>[${i+1}] ${esc(str(selected[i].summary))}</summary><article class="kb-message">${esc(s.text)}</article></details>`).join('');
      status.textContent = '';
      run.disabled = false;
      question.focus();
    } finally { form.disabled = false; }
  };
  const cancel = () => {
    if (job) void request({type:'memory',action:'cancel_generation',entryId:job});
    job = '';
    form.disabled = run.disabled = false;
    stop.hidden = true;
    status.textContent = '';
  };
  stop.onclick = cancel;
  get('[data-close]').onclick = () => dialog.close();
  dialog.onclose = () => { cancel(); dialog.remove(); };
  run.onclick = async () => {
    if (initial === 'ask' && !question.value.trim()) {question.focus(); return;}
    const token = job = crypto.randomUUID();
    form.disabled = run.disabled = true;
    stop.hidden = false;
    copy.hidden = true;
    status.innerHTML = loading();
    output.textContent = '';
    const kind = report ? get('[data-kind]').value : initial;
    const response = await request({type:'memory',action:'generate',entryId:token,confirm:true,generation:{kind,question:question.value,sources}});
    if (job !== token || !dialog.isConnected) return;
    job = '';
    cancel();
    const markdown = str(payloadOf(response).markdown);
    if (!markdown) { status.textContent = errorOf(response) || api.t('memory.unavailable'); return; }
    output.innerHTML = esc(markdown).replace(/\[(\d+)\]/g,'<button class="btn-ghost" data-cite="$1">[$1]</button>');
    output.onclick = event => {
      const index = Number((event.target as HTMLElement).dataset.cite)-1;
      const item = preview.querySelectorAll('details')[index];
      if (item) {item.open = true; item.scrollIntoView({block:'nearest'});}
    };
    copy.hidden = false;
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(markdown+'\n\n'+sources.map((s,i) => `[${i+1}] ${s.id}`).join('\n')); }
      catch (err) {status.textContent = String(err);}
    };
    output.scrollIntoView({block:'nearest'});
  };
  dialog.showModal();
}
