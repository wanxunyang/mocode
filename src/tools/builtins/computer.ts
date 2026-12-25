/**
 * computer 工具:桌面 GUI 操控闭环。
 *
 * 结构:校验(纯函数,可单测) → 动作前截屏(拿物理分辨率做 norm1000 换算) →
 * InputInjector 注入动作 → 动作后重截屏 → 缩放 → modelAttachments 回灌。
 * 模型只面对归一化 0-1000 坐标网格,从不感知物理分辨率/DPI/多屏。
 *
 * 安全:risk=dangerous(权限弹窗默认高亮「拒绝」),plan 模式常驻屏蔽,
 * /cu off 时既不进 schema 也被运行时兜底拦截。
 */
import { settleRetriesOverride } from '../../config/runtime-env.js';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { jailResolve } from '../../sandbox/index.js';
import { captureDesktop } from '../../runtime/screen-capture.js';
import {
  decodePng,
  encodePng,
  downscale,
  fitToLongEdge,
  crop,
  readPngSize,
  diffRatio,
  normToPhysical,
  normRectToPhysical,
  physicalToNorm,
  isNormCoord,
  type PngImage,
} from '../../runtime/screen-pipeline.js';
import { createInputInjector, type InputInjector } from '../../runtime/input-injector.js';
import { computerEpoch, guideMessage, isComputerGuide, guideChangedMessage } from '../../runtime/input-takeover.js';
import { currentDesktopControl } from '../../runtime/desktop-control.js';
import { dragGesture } from '../../runtime/drag.js';
import { getUiaService, UiaElementGoneError, UiaWindowGoneError } from '../../runtime/uia-service.js';
import {
  formatWindowList,
  pickWindow,
  pickWindowForReplay,
  type PickResult,
  type WindowItem,
} from '../../runtime/window-list.js';
import {
  clearElementRefNames,
  formatSnapshot,
  matchSelector,
  rectCenter,
  rectToNorm,
  selectDisplayNodes,
  setElementRefNames,
  type DisplayElement,
  type UiaRawTree,
  type UiaSelector,
} from '../../runtime/uia-selector.js';
import {
  describeCondition,
  parseWaitCondition,
  pickTypeMethod,
  shouldRetrySettle,
  sleepWithSignal,
  waitUntil,
  WAIT_UNTIL_DEFAULT_TIMEOUT_MS,
  WAIT_UNTIL_MAX_TIMEOUT_MS,
  WAIT_UNTIL_MIN_TIMEOUT_MS,
  type ElementTarget,
} from '../../runtime/wait-until.js';
import { annotateMarks, markRectForElement, type MarkBox } from '../../runtime/screen-marks.js';
import {
  appendTrace,
  buildTraceEntry,
  isRecordedAction,
  isTraceSuspended,
  nextTraceSeq,
  outputIndicatesChange,
  traceEnabled,
  type TraceBuildContext,
} from '../../flows/trace.js';
import { lookupElementRefName } from '../../runtime/uia-selector.js';
import type { Tool, ToolExecuteResult, ToolOutcome } from '../types.js';

/**
 * 喂模型的截图长边上限。1280 是 Anthropic 的兼容下限,1568 对齐主流视觉模型原生分辨率 ——
 * 4K 屏上小字/密集 UI 的定位精度提升明显,代价是每张图多约 300 token。可用
 * MOCODE_CU_MAX_EDGE 覆盖。
 */
const DEFAULT_MAX_EDGE = 1568;
function maxEdge(): number {
  const raw = Number(process.env.MOCODE_CU_MAX_EDGE);
  if (!Number.isFinite(raw) || raw < 256 || raw > 4096) return DEFAULT_MAX_EDGE;
  return Math.round(raw);
}

/**
 * 帧间差异低于此比例就认为「屏幕没变」,跳过回灌。
 * 0.005 = 0.5%,足以吃掉抗锯齿/光标抖动,又不会漏掉真实重绘(局部重绘通常 >1%)。
 */
const DEFAULT_DIFF_THRESHOLD = 0.005;
function diffThreshold(): number {
  // 空串必须显式回落:Number('') === 0,而 0 能通过下面的区间校验 —— 用户在 .env 里清空这个
  // 变量(注释掉的常见写法)会静默把去重关掉。0 是合法的显式值(关闭去重),空不是。
  const rawEnv = process.env.MOCODE_CU_DIFF_THRESHOLD;
  if (rawEnv === undefined || rawEnv.trim() === '') return DEFAULT_DIFF_THRESHOLD;
  const raw = Number(rawEnv);
  if (!Number.isFinite(raw) || raw < 0 || raw > 1) return DEFAULT_DIFF_THRESHOLD;
  return raw;
}

const WAIT_MAX_MS = 10000;
const SCROLL_MAX = 10;

/**
 * 输入动作后重抓的收尾预算:首帧差异低于阈值时,最多再等几轮、每轮间隔多久。
 * 注入刚返回时界面常常还没重绘完,立刻截屏会误判「没变化」并把旧帧当结果回灌。
 * 只有「首帧没变化」才付这笔延迟;真变了立刻返回。可以设 MOCODE_CU_SETTLE_RETRIES=0 关掉。
 */
const SETTLE_INTERVAL_MS = 200;
const SETTLE_DEFAULT_RETRIES = 2;
function settleRetries(): number {
  const raw = settleRetriesOverride();
  if (!Number.isInteger(raw) || raw < 0 || raw > 5) return SETTLE_DEFAULT_RETRIES;
  return raw;
}
/** 不改变画面的动作(显式等待 / 读光标)不做收尾重抓。 */
const NO_SETTLE_ACTIONS: ReadonlySet<string> = new Set(['wait', 'cursor_position']);

const ACTIONS = [
  'screenshot',
  'zoom',
  'mouse_move',
  'left_click',
  'right_click',
  'middle_click',
  'double_click',
  'triple_click',
  'left_mouse_down',
  'left_mouse_up',
  'left_click_drag',
  'type',
  'key',
  'scroll',
  'wait',
  'wait_until',
  'cursor_position',
  'inspect',
  'click_element',
  'set_value',
  'list_windows',
  'focus_window',
] as const;
type ComputerAction = (typeof ACTIONS)[number];

/** inspect 默认/最大展示节点数(design-notes/computer-use/computer-use-rpa.md §2.4)。 */
const INSPECT_DEFAULT_NODES = 120;
const INSPECT_MAX_NODES = 300;
const ELEMENT_ACTIONS: ReadonlySet<ComputerAction> = new Set(['click_element', 'set_value']);

const ACTIONS_NEEDING_COORDINATE: ReadonlySet<ComputerAction> = new Set([
  'mouse_move',
  'left_click',
  'right_click',
  'middle_click',
  'double_click',
  'triple_click',
  'left_mouse_down',
  'left_mouse_up',
  'left_click_drag',
  'scroll',
]);

function isPair(v: unknown): v is [number, number] {
  return Array.isArray(v) && v.length === 2 && isNormCoord(v[0]) && isNormCoord(v[1]);
}

/**
 * 校验 computer 调用参数。返回 null 表示通过,否则返回面向模型的错误消息。
 * 纯函数,独立可单测。
 */
export function validateComputerArgs(args: Record<string, unknown>): string | null {
  const action = args.action as ComputerAction;
  if (typeof action !== 'string' || !ACTIONS.includes(action)) {
    return `unknown action "${String(args.action)}"; expected one of: ${ACTIONS.join(', ')}`;
  }
  if (ACTIONS_NEEDING_COORDINATE.has(action) && !isPair(args.coordinate)) {
    return `action "${action}" requires coordinate: [x, y] integers in normalized 0-1000 space`;
  }
  if (action === 'left_click_drag' && !isPair(args.coordinate_to)) {
    return 'action "left_click_drag" requires coordinate_to: [x, y] integers in normalized 0-1000 space';
  }
  if (action === 'zoom') {
    const r = args.region;
    if (!Array.isArray(r) || r.length !== 4 || !r.every(isNormCoord)) {
      return 'action "zoom" requires region: [x, y, w, h] integers in normalized 0-1000 space';
    }
    if ((r[2] as number) <= 0 || (r[3] as number) <= 0) {
      return 'zoom region w/h must be > 0';
    }
  }
  if (action === 'type' || action === 'key') {
    if (typeof args.text !== 'string' || args.text.length === 0) {
      return `action "${action}" requires a non-empty text string`;
    }
  }
  if (action === 'type' && args.method !== undefined) {
    if (args.method !== 'auto' && args.method !== 'keys' && args.method !== 'paste') {
      return 'type method must be auto|keys|paste';
    }
  }
  if (action === 'wait_until') {
    const parsed = parseWaitCondition(args.condition, diffThreshold());
    if (!parsed.ok) return parsed.error;
    const to = args.timeout_ms;
    if (
      to !== undefined &&
      (typeof to !== 'number' ||
        !Number.isInteger(to) ||
        to < WAIT_UNTIL_MIN_TIMEOUT_MS ||
        to > WAIT_UNTIL_MAX_TIMEOUT_MS)
    ) {
      return `timeout_ms must be an integer in ${WAIT_UNTIL_MIN_TIMEOUT_MS}-${WAIT_UNTIL_MAX_TIMEOUT_MS}`;
    }
  }
  if (action === 'scroll') {
    const dir = args.scroll_direction;
    if (dir !== 'up' && dir !== 'down' && dir !== 'left' && dir !== 'right') {
      return 'action "scroll" requires scroll_direction: up|down|left|right';
    }
    const amount = args.scroll_amount ?? 3;
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > SCROLL_MAX) {
      return `scroll_amount must be an integer in 1-${SCROLL_MAX}`;
    }
  }
  if (action === 'wait') {
    const ms = args.duration_ms;
    if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 1 || ms > WAIT_MAX_MS) {
      return `action "wait" requires duration_ms: integer in 1-${WAIT_MAX_MS}`;
    }
  }
  if (action === 'inspect' && args.max_nodes !== undefined) {
    const n = args.max_nodes;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > INSPECT_MAX_NODES) {
      return `max_nodes must be an integer in 1-${INSPECT_MAX_NODES}`;
    }
  }
  if (ELEMENT_ACTIONS.has(action)) {
    if (typeof args.ref !== 'string' || !/^e\d+$/.test(args.ref)) {
      return `action "${action}" requires ref: an element ref like "e12" from the latest inspect`;
    }
  }
  if (action === 'click_element') {
    const b = args.button;
    if (b !== undefined && b !== 'left' && b !== 'right' && b !== 'middle') {
      return 'click_element button must be left|right|middle';
    }
    const c = args.click_count;
    if (c !== undefined && c !== 1 && c !== 2 && c !== 3) return 'click_element click_count must be 1, 2 or 3';
    if (args.via !== undefined && args.via !== 'mouse' && args.via !== 'pattern') {
      return 'click_element via must be mouse|pattern';
    }
  }
  if (action === 'set_value') {
    if (typeof args.text !== 'string') return 'action "set_value" requires a text string';
    if (args.via !== undefined && args.via !== 'pattern' && args.via !== 'keys') {
      return 'set_value via must be pattern|keys';
    }
  }
  // 窗口作用域(design-notes/computer-use/computer-use-rpa.md §4):window("wN",来自最近一次 list_windows)与 title_regex 二选一。
  const hasWin = args.window !== undefined;
  const hasRe = args.title_regex !== undefined;
  if (hasWin && (typeof args.window !== 'string' || !/^w\d+$/.test(args.window))) {
    return 'window must look like "w3" (a ref from the latest list_windows); use title_regex to match by title';
  }
  if (hasRe && (typeof args.title_regex !== 'string' || args.title_regex.length === 0)) {
    return 'title_regex must be a non-empty string';
  }
  if (hasWin && hasRe) return 'pass either window or title_regex, not both';
  if (action === 'focus_window' && !hasWin && !hasRe) {
    return 'action "focus_window" requires window ("wN" from list_windows) or title_regex';
  }
  if (args.move_to_primary !== undefined && typeof args.move_to_primary !== 'boolean') {
    return 'move_to_primary must be a boolean';
  }
  return null;
}

/**
 * 屏幕几何:截图尺寸与点击坐标尺寸**必须分开**。
 * - shotW/H:抓到的位图尺寸,只用于裁剪(zoom)与展示;
 * - physW/H:主屏真实物理分辨率,只用于 norm1000 → SetCursorPos 换算。
 * 在 DPI 虚拟化生效时(默认 PowerShell 是 DPI UNAWARE)两者差一个缩放比(150% 屏上为 1.5×),
 * 若混用会导致所有点击落在正确位置的 1/scale 处。
 */
interface ScreenState {
  shotW: number;
  shotH: number;
  physW: number;
  physH: number;
  originX: number;
  originY: number;
}

/**
 * 会话级几何缓存。显示器分辨率/DPI 在一次会话里几乎不变,而每次调用都重抓一次屏只为拿
 * 宽高是纯粹的浪费 —— 抓屏是整条链路最贵的一步(冷启动 PowerShell + 4K 位图 CopyFromScreen)。
 * 缓存后每个输入动作只需**一次**抓屏(动作后的重截屏),比原来少一半。
 *
 * 失效:每次动作后的重截屏都会回传 geometry,与之不符就立即更新缓存并提示模型重试
 * (插拔外接屏 / 改缩放比时,这一步的坐标是用旧几何算的,必须让模型知道)。
 */
let geometryCache: ScreenState | null = null;

/** 会话级上一帧(已 downscale),用于差分。/cu off 时清空。 */
let lastFrame: PngImage | null = null;

/**
 * 会话级 UIA 快照(design-notes/computer-use/computer-use-rpa.md §2.2):每次 inspect 整体替换、generation 递增。
 * click_element/set_value 只接受当前快照里的 ref,且执行前必按 hwnd+path 重定位并校验 role/name,
 * 不信任旧矩形。
 */
interface ElementSnapshot {
  generation: number;
  tree: UiaRawTree;
  items: Map<string, DisplayElement>;
}
let elementSnapshot: ElementSnapshot | null = null;
let snapshotGeneration = 0;

/**
 * 最近一次 list_windows 的窗口快照(w1..wN → hwnd)。ref 只在下一次 list_windows 之前有效;
 * title_regex 选择走实时枚举、不覆盖它,以免悄悄让模型手里的 wN 失效。
 */
let windowSnapshot: WindowItem[] = [];

/** 窗口选择失败(ref 过期 / 正则无匹配或歧义)。execute 据此返回专门前缀,让模型重新 list_windows。 */
class WindowSelectionError extends Error {}

/** 按 window:'wN'(快照)或 title_regex(实时枚举)选窗口。 */
async function resolveWindow(
  args: Record<string, unknown>,
  screen: ScreenState,
  signal: AbortSignal | undefined,
): Promise<WindowItem> {
  let picked: PickResult;
  if (typeof args.window === 'string') {
    picked = pickWindow(windowSnapshot, { ref: args.window });
  } else {
    const { items } = formatWindowList(await getUiaService().windows(signal), screen);
    picked = pickWindow(items, { titleRegex: args.title_regex as string });
  }
  if (!picked.ok) throw new WindowSelectionError(picked.error);
  return picked.item;
}

function windowLabel(w: WindowItem): string {
  const title = w.title.replace(/\s+/g, ' ').trim();
  return `${w.ref} ${w.processName ? `${w.processName}.exe` : 'unknown'} ${JSON.stringify(title.length > 60 ? `${title.slice(0, 60)}…` : title)}`;
}

function guideChangedResult(): ToolOutcome {
  resetComputerState();
  return { status: 'aborted', code: 'ABORTED', retryable: false, output: guideChangedMessage };
}

export function resetComputerState(): void {
  geometryCache = null;
  lastFrame = null;
  elementSnapshot = null;
  windowSnapshot = [];
  clearElementRefNames();
}

/** 抓一次主屏并返回几何信息。Windows 走 captureDesktop 的 geometry(零解码);其余平台只读 IHDR。 */
async function capturePrimary(signal?: AbortSignal): Promise<{ path: string } & ScreenState> {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outputPath = jailResolve(`.mocode/screenshots/computer-${ts}-${Math.random().toString(36).slice(2, 8)}.png`);
  await mkdir(dirname(outputPath), { recursive: true });
  const cap = await captureDesktop(outputPath, 'primary', signal);
  if (cap.status !== 'passed') {
    throw new Error(`screenshot capture failed: ${cap.detail}`);
  }
  const g = cap.geometry;
  if (g && g.shotW > 0 && g.shotH > 0 && g.physW > 0 && g.physH > 0) {
    return {
      path: outputPath,
      shotW: g.shotW,
      shotH: g.shotH,
      physW: g.physW,
      physH: g.physH,
      originX: g.originX,
      originY: g.originY,
    };
  }
  // 非 Windows 或 geometry 缺失:只读 IHDR,不要为了两个数字解码 14MB 像素。
  const size = readPngSize(await readFile(outputPath));
  if (!size) throw new Error('screenshot captured but its dimensions could not be read');
  return {
    path: outputPath,
    shotW: size.width,
    shotH: size.height,
    physW: size.width,
    physH: size.height,
    originX: 0,
    originY: 0,
  };
}

/** 取当前屏幕几何:命中缓存则不抓屏(path 为 undefined)。 */
async function resolveScreen(signal?: AbortSignal): Promise<{ screen: ScreenState; path?: string }> {
  if (geometryCache) return { screen: geometryCache };
  const shot = await capturePrimary(signal);
  geometryCache = {
    shotW: shot.shotW,
    shotH: shot.shotH,
    physW: shot.physW,
    physH: shot.physH,
    originX: shot.originX,
    originY: shot.originY,
  };
  return { screen: geometryCache, path: shot.path };
}

/** 用最新一次抓屏的几何校正缓存;返回 true 表示本次动作的坐标可能是用过期几何算的。 */
function syncGeometry(shot: ScreenState): boolean {
  const prev = geometryCache;
  const changed =
    !prev ||
    prev.physW !== shot.physW ||
    prev.physH !== shot.physH ||
    prev.shotW !== shot.shotW ||
    prev.shotH !== shot.shotH ||
    prev.originX !== shot.originX ||
    prev.originY !== shot.originY;
  geometryCache = { ...shot };
  return changed && prev !== null;
}

interface Frame {
  dataUrl: string;
  bytes: number;
  dispW: number;
  dispH: number;
  /** 与上一帧的差异比例;undefined = 无基准(会话首帧)。 */
  diff?: number;
}

/** 读 PNG 文件 → 缩放 → 编码 → dataUrl,顺带算出与上一帧的差异。 */
async function toAttachment(path: string, m?: ComputerMetric): Promise<Frame & { img: PngImage }> {
  let t = Date.now();
  const png = decodePng(await readFile(path));
  if (m) m.decodeMs += Date.now() - t;
  t = Date.now();
  const { img } = downscale(png, maxEdge());
  if (m) m.scaleMs += Date.now() - t;
  return encodeAttachment(img, m);
}

function encodeAttachment(img: PngImage, m: ComputerMetric | undefined): Frame & { img: PngImage } {
  const prev = lastFrame;
  let diff: number | undefined;
  if (prev && prev.width === img.width && prev.height === img.height) {
    diff = diffRatio(prev, img);
  }
  const t = Date.now();
  const buf = encodePng(img);
  if (m) m.encodeMs += Date.now() - t;
  return {
    dataUrl: `data:image/png;base64,${buf.toString('base64')}`,
    bytes: buf.length,
    dispW: img.width,
    dispH: img.height,
    diff,
    img,
  };
}

/** 回灌了一帧:把它设为新的差分基准。 */
function commitFrame(img: PngImage): void {
  lastFrame = img;
}

/** 元素动作无法定位目标(ref 过期 / 元素消失)。execute 据此返回专门提示,让模型重新 inspect。 */
class ElementNotFoundError extends Error {}

interface ResolvedElement {
  hwnd: number;
  pid: number;
  item: DisplayElement;
}

/** 按 ref 查当前快照;未 inspect 或 ref 不在当前 generation → ElementNotFoundError。 */
function lookupElement(ref: string): ResolvedElement {
  if (!elementSnapshot) {
    throw new ElementNotFoundError(`no element snapshot yet; call inspect before using ref ${ref}`);
  }
  const item = elementSnapshot.items.get(ref);
  if (!item) {
    throw new ElementNotFoundError(
      `ref ${ref} is not in the current snapshot (generation ${elementSnapshot.generation}); call inspect again`,
    );
  }
  const { hwnd, pid } = elementSnapshot.tree.window;
  return { hwnd, pid, item };
}

/** 按 UIA 语义优先级选择点击 pattern。 */
export function pickClickPattern(patterns: readonly string[]): 'invoke' | 'toggle' | 'select' | 'expand' | null {
  for (const p of ['invoke', 'toggle', 'select', 'expand'] as const) {
    if (patterns.includes(p)) return p;
  }
  return null;
}

/**
 * 默认单击走 UIA，避免抢占用户鼠标；多击和非左键必须保留真实鼠标语义。
 * 显式 via 优先，且无可用 pattern 时由调用方回退 mouse。
 */
export function shouldUseClickPattern(
  via: 'mouse' | 'pattern' | undefined,
  button: 'left' | 'right' | 'middle' | undefined,
  clickCount: number | undefined,
  patterns: readonly string[],
): boolean {
  if (via === 'mouse') return false;
  if (via === 'pattern') return true;
  return (button ?? 'left') === 'left' && (clickCount ?? 1) === 1 && pickClickPattern(patterns) !== null;
}

/** 调 UIA act;元素已变化/消失统一转成 ElementNotFoundError。 */
async function actOnElement(
  el: ResolvedElement,
  kind: 'invoke' | 'toggle' | 'select' | 'expand' | 'setvalue' | 'focus' | 'rect',
  signal: AbortSignal | undefined,
  text?: string,
  hitTest?: 'center' | 'cursor',
): Promise<{ rect: { x: number; y: number; w: number; h: number } }> {
  const { node } = el.item;
  try {
    return await getUiaService().act(
      {
        hwnd: el.hwnd,
        path: node.path,
        kind,
        text,
        hitTest,
        expectPid: el.pid,
        expectRole: node.role,
        expectName: node.name,
        expectAutomationId: node.automationId,
        expectClassName: node.className,
      },
      signal,
    );
  } catch (error) {
    if (error instanceof UiaElementGoneError) {
      throw new ElementNotFoundError(
        `element ${el.item.ref} ${node.role} ${JSON.stringify(node.name)} is gone or changed (${error.message}); call inspect again`,
      );
    }
    throw error;
  }
}

import { currentComputerBatch } from '../../runtime/computer-batch.js';
import { isLiveVoice, liveCache } from '../../agent/live-scope.js';
import { liveElementWait, liveObservation } from '../live-observation.js';
import { liveScroll } from '../live-scroll.js';

export function captureInspectFrame<T>(
  hwnd: number | undefined,
  target: (hwnd: number) => Promise<T>,
  primary: () => Promise<T>,
): Promise<T> {
  return hwnd === undefined ? primary() : target(hwnd);
}

interface PatternSubmission {
  summary: string;
  hwnd: number;
  pid: number;
}

/** 后台写入后只核对窗口身份，不把前台画面当成操作结果。 */
export async function observePatternSubmission(
  submission: PatternSubmission,
  includeScreenshot: boolean,
  windows: () => Promise<readonly { hwnd: number; pid: number }[]>,
  capture: (hwnd: number) => Promise<string>,
): Promise<ToolOutcome> {
  const { summary, hwnd, pid } = submission;
  try {
    if (!(await windows()).some((w) => w.hwnd === hwnd && w.pid === pid)) throw new Error('target changed');
    const image = includeScreenshot ? await capture(hwnd) : undefined;
    return {
      status: 'success',
      code: 'OK',
      retryable: false,
      output:
        `${summary}. Target window still present; outcome unverified. ` +
        (image
          ? 'Check the attached window image (not primary-screen coordinates).'
          : 'Inspect the target window to verify before continuing.'),
      ...(image
        ? {
            modelAttachments: [
              { type: 'image' as const, name: 'computer-result.png', mime: 'image/png', dataUrl: image },
            ],
          }
        : {}),
    };
  } catch {
    return {
      status: 'error',
      code: 'POSTCONDITION_FAILED',
      retryable: false,
      output: `${summary}. Already submitted; target observation unavailable. Outcome unknown. Do not repeat; verify manually.`,
    };
  }
}

async function executeAction(
  injector: InputInjector,
  action: ComputerAction,
  args: Record<string, unknown>,
  screen: ScreenState,
  signal?: AbortSignal,
): Promise<string | PatternSubmission> {
  const { physW, physH, originX, originY } = screen;
  // norm1000 → 虚拟桌面物理像素:先按物理分辨率缩放,再叠加主屏原点(多屏)。
  const toPhys = (pair: [number, number]): [number, number] => {
    const [x, y] = normToPhysical(pair[0], pair[1], physW, physH);
    return [originX + x, originY + y];
  };
  switch (action) {
    case 'mouse_move': {
      const [x, y] = toPhys(args.coordinate as [number, number]);
      await injector.moveTo(x, y);
      return `moved cursor to (${x}, ${y})`;
    }
    case 'left_click':
    case 'right_click':
    case 'middle_click':
    case 'double_click':
    case 'triple_click': {
      const [x, y] = toPhys(args.coordinate as [number, number]);
      await injector.moveTo(x, y);
      const button = action.startsWith('right') ? 'right' : action.startsWith('middle') ? 'middle' : 'left';
      const count = action === 'double_click' ? 2 : action === 'triple_click' ? 3 : 1;
      await injector.click(button, count as 1 | 2 | 3);
      return `${action} at (${x}, ${y})`;
    }
    case 'left_mouse_down':
    case 'left_mouse_up': {
      const [x, y] = toPhys(args.coordinate as [number, number]);
      await injector.moveTo(x, y);
      if (action === 'left_mouse_down') await injector.mouseDown('left');
      else await injector.mouseUp('left');
      return `${action} at (${x}, ${y})`;
    }
    case 'left_click_drag': {
      const [x0, y0] = toPhys(args.coordinate as [number, number]);
      const [x1, y1] = toPhys(args.coordinate_to as [number, number]);
      await dragGesture(injector, [x0, y0], [x1, y1], signal);
      return `dragged from (${x0}, ${y0}) to (${x1}, ${y1})`;
    }
    case 'type': {
      const text = args.text as string;
      const rawMethod = args.method as 'auto' | 'keys' | 'paste' | undefined;
      const method = pickTypeMethod(text, rawMethod === 'auto' ? undefined : rawMethod);
      if (method === 'paste') {
        const { clipboardOverwritten } = await injector.paste(text);
        return (
          `pasted ${text.length} characters via clipboard` +
          (clipboardOverwritten
            ? ' (WARNING: the previous clipboard held non-text data (image/files) and could not be restored)'
            : '')
        );
      }
      await injector.typeText(text);
      return `typed ${text.length} characters`;
    }
    case 'key': {
      await injector.pressKey(args.text as string);
      return `pressed key combo "${args.text}"`;
    }
    case 'scroll': {
      const [x, y] = toPhys(args.coordinate as [number, number]);
      const amount = (args.scroll_amount as number | undefined) ?? 3;
      // Live 的分次滚动沿用现有 window 和 scroll_amount 参数，普通滚动不变。
      if (isLiveVoice() && args.window !== undefined && amount > 1 && !isTraceSuspended()) {
        const epoch = computerEpoch();
        const target = await resolveWindow(args, screen, signal);
        return liveScroll(
          injector,
          target,
          () => getUiaService().windows(signal),
          () => epoch === computerEpoch() && !isComputerGuide() && currentComputerBatch()?.canContinue() !== false,
          x,
          y,
          args.scroll_direction as 'up' | 'down' | 'left' | 'right',
          amount,
          100,
          signal,
        );
      }
      await injector.moveTo(x, y);
      await injector.scroll(args.scroll_direction as 'up' | 'down' | 'left' | 'right', amount);
      return `scrolled ${args.scroll_direction} by ${amount} at (${x}, ${y})`;
    }
    case 'wait': {
      if (isLiveVoice()) await sleepWithSignal(args.duration_ms as number, signal);
      else await new Promise((r) => setTimeout(r, args.duration_ms as number));
      return `waited ${args.duration_ms}ms`;
    }
    case 'cursor_position': {
      const pos = await injector.cursorPosition();
      const [nx, ny] = physicalToNorm(pos.x - originX, pos.y - originY, physW, physH);
      return `cursor at physical (${pos.x}, ${pos.y}) = normalized (${nx}, ${ny})`;
    }
    case 'click_element': {
      const el = lookupElement(args.ref as string);
      const { node } = el.item;
      const label = `element ${el.item.ref} ${node.role} ${JSON.stringify(node.name)}`;
      const button = (args.button as 'left' | 'right' | 'middle' | undefined) ?? 'left';
      const count = (args.click_count as 1 | 2 | 3 | undefined) ?? 1;
      const via = args.via as 'mouse' | 'pattern' | undefined;
      const kind = pickClickPattern(node.patterns);
      const usePattern = shouldUseClickPattern(via, button, count, node.patterns);
      if (usePattern && kind) {
        await actOnElement(el, kind, signal);
        return { summary: `clicked ${label} via ${kind} pattern`, hwnd: el.hwnd, pid: el.pid };
      }
      if (via === 'pattern' && !kind) {
        throw new Error(`${label} exposes no invoke/toggle/select/expand pattern; no click performed`);
      }
      // mouse:按 hwnd+path 重定位拿**实时**矩形,不信任 inspect 时的旧矩形(窗口可能已移动)。
      const { rect } = await actOnElement(el, 'rect', signal, undefined, 'center');
      if (rect.w <= 0 || rect.h <= 0) {
        throw new Error(`${label} has an empty bounding rectangle (hidden or collapsed); call inspect again`);
      }
      const [x, y] = rectCenter(rect);
      await injector.moveTo(x, y);
      // 悬停可能弹出遮挡窗口,移动后重新校验目标与实际光标。
      await actOnElement(el, 'rect', signal, undefined, 'cursor');
      signal?.throwIfAborted();
      await injector.click(button, count);
      return `clicked ${label} at (${x}, ${y})`;
    }
    case 'set_value': {
      const el = lookupElement(args.ref as string);
      const { node } = el.item;
      const text = args.text as string;
      const label = `element ${el.item.ref} ${node.role} ${JSON.stringify(node.name)}`;
      // 密码框:模型不代填密码(design-notes/computer-use/computer-use-rpa.md §2.6),用户需要时手动输入。
      if (node.isPassword)
        throw new Error(`${label} is a password field; refusing to fill it — ask the user to type it`);
      currentComputerBatch()?.bind(elementSnapshot, el.item.ref);
      const hasValuePattern = node.patterns.includes('value');
      const via = (args.via as 'pattern' | 'keys' | undefined) ?? (hasValuePattern ? 'pattern' : 'keys');
      if (via === 'pattern') {
        if (!hasValuePattern) {
          throw new Error(`${label} does not support ValuePattern; no input sent`);
        }
        await actOnElement(el, 'setvalue', signal, text);
      } else {
        await injector.checkForeground();
        await actOnElement(el, 'focus', signal);
        await injector.pressKey('ctrl+a');
        if (text.length > 0) await injector.typeText(text);
        else await injector.pressKey('Delete');
      }
      const summary = `set value of ${label} (${text.length} chars) via ${via}`;
      return via === 'pattern' ? { summary, hwnd: el.hwnd, pid: el.pid } : summary;
    }
    default:
      throw new Error(`no executor for action "${action}"`);
  }
}

// ── 埋点 ────────────────────────────────────────────────────────────────
// 优化必须可度量:先有基线 p50/p95,再谈优化。这里不走 turnLifecycle(ToolContext 拿不到),
// 用模块级 ring buffer + /cu status 暴露,零依赖、零 I/O、不污染 TUI。

export interface ComputerMetric {
  action: string;
  captureMs: number;
  decodeMs: number;
  scaleMs: number;
  encodeMs: number;
  injectMs: number;
  totalMs: number;
  bytes: number;
  diff?: number;
  /** 差分命中、未回灌图片。 */
  skipped: boolean;
  /** 动作后收尾等待累计毫秒(重抓等界面重绘)。 */
  settleMs?: number;
}

const METRIC_CAP = 50;
const metrics: ComputerMetric[] = [];

function recordMetric(m: ComputerMetric): void {
  metrics.push(m);
  if (metrics.length > METRIC_CAP) metrics.shift();
}

function pct(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))));
  return Math.round(s[i]);
}

export interface ComputerMetricsSummary {
  count: number;
  totalP50: number;
  totalP95: number;
  captureP50: number;
  skippedRatio: number;
  avgBytes: number;
  /** 按 action 分组的总耗时分位数(基于同一个 ring buffer),新动作(inspect/wait_until 等)可单独对比基线。 */
  byAction: Record<string, { count: number; p50: number; p95: number }>;
  last?: ComputerMetric;
}

export function getComputerMetrics(): ComputerMetricsSummary {
  return summarizeMetrics(metrics);
}

/** 纯函数:把一批度量汇总成分位数(导出供单测用合成数据覆盖,不依赖模块级 ring buffer)。 */
export function summarizeMetrics(metrics: readonly ComputerMetric[]): ComputerMetricsSummary {
  const totals = metrics.map((m) => m.totalMs);
  const caps = metrics.map((m) => m.captureMs);
  const skipped = metrics.filter((m) => m.skipped).length;
  const bytes = metrics.reduce((a, m) => a + m.bytes, 0);
  const grouped = new Map<string, number[]>();
  for (const m of metrics) {
    const list = grouped.get(m.action);
    if (list) list.push(m.totalMs);
    else grouped.set(m.action, [m.totalMs]);
  }
  const byAction: ComputerMetricsSummary['byAction'] = {};
  for (const [action, list] of grouped) {
    byAction[action] = { count: list.length, p50: pct(list, 50), p95: pct(list, 95) };
  }
  return {
    byAction,
    count: metrics.length,
    totalP50: pct(totals, 50),
    totalP95: pct(totals, 95),
    captureP50: pct(caps, 50),
    skippedRatio: metrics.length ? skipped / metrics.length : 0,
    avgBytes: metrics.length ? Math.round(bytes / metrics.length) : 0,
    last: metrics[metrics.length - 1],
  };
}

export function resetComputerMetrics(): void {
  metrics.length = 0;
}

const computerToolBase: Tool = {
  name: 'computer',
  description:
    'Control desktop apps with mouse, keyboard and UIA. Even UIA writes can activate the target window. ' +
    'For dragging use left_click_drag: left_mouse_down is released when its call returns and cannot hold across calls. ' +
    'UIA pattern actions check the target window instead of capturing the desktop. For foreground input, if the screen is unchanged since the last screenshot you saw, no image is ' +
    'attached and the result says so — treat the previous screenshot as still current instead of assuming the action failed. ' +
    'Inspect each attached screenshot before the next action and self-correct. ' +
    'Coordinates use a normalized 0-1000 grid (x right, y down) over the primary screen; you never need the physical resolution. ' +
    'Use zoom on a tight region before clicking small or dense UI elements. ' +
    'Prefer inspect + click_element/set_value for standard desktop apps (Windows UI Automation): element refs are exact and ' +
    'cheaper than screenshots. For colors, layout or inaccessible canvas content, capture the target window directly. ' +
    'Only batch independent non-sensitive set_value calls via "pattern" on distinct refs from one inspect in a single turn. Each field is read back before continuing. Never batch submit or dependent actions. ' +
    'Destructive or sensitive targets (form submit, payment, credentials, delete/send) require explicit user intent — ask first.',
  risk: 'dangerous',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: [...ACTIONS] },
      coordinate: {
        type: 'array',
        items: { type: 'integer' },
        minItems: 2,
        maxItems: 2,
        description: '[x, y] in normalized 0-1000 space. Required for move/click/scroll/drag start.',
      },
      coordinate_to: {
        type: 'array',
        items: { type: 'integer' },
        minItems: 2,
        maxItems: 2,
        description: 'Drag destination in normalized 0-1000 space (left_click_drag only).',
      },
      text: {
        type: 'string',
        description:
          'Text to type (type), key combo like "ctrl+s" / "Return" / "ctrl+shift+t" (key), or the new value (set_value; may be empty to clear).',
      },
      scroll_direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
      scroll_amount: { type: 'integer', description: `Scroll clicks 1-${SCROLL_MAX} (default 3).` },
      region: {
        type: 'array',
        items: { type: 'integer' },
        minItems: 4,
        maxItems: 4,
        description: 'zoom only: [x, y, w, h] in normalized 0-1000 space.',
      },
      duration_ms: { type: 'integer', description: `wait only: milliseconds (1-${WAIT_MAX_MS}).` },
      target: {
        type: 'string',
        enum: ['primary', 'all'],
        description: 'screenshot only: display scope (default primary). All other actions act on the primary screen.',
      },
      max_nodes: {
        type: 'integer',
        description: `inspect only: max elements listed (1-${INSPECT_MAX_NODES}, default ${INSPECT_DEFAULT_NODES}).`,
      },
      include_screenshot: {
        type: 'boolean',
        description:
          'inspect or UIA pattern actions: also attach a screenshot (default false; pattern actions capture only the target window).',
      },
      window: {
        type: 'string',
        description:
          'Window ref like "w3" from the latest list_windows. focus_window: the window to bring to front. ' +
          'inspect / screenshot: scope to that window (works even when it is covered by other windows).',
      },
      title_regex: {
        type: 'string',
        description:
          'Alternative to window: case-insensitive regex matched against window titles (must match exactly one window). ' +
          'focus_window / inspect / screenshot.',
      },
      move_to_primary: {
        type: 'boolean',
        description:
          'focus_window only: if the window is on a secondary display or off-screen, move it to the primary screen first ' +
          '(default false: a window on another display is only reported, not moved).',
      },
      ref: {
        type: 'string',
        description:
          'click_element/set_value: element ref like "e12" from the latest inspect (refs expire on the next inspect).',
      },
      button: {
        type: 'string',
        enum: ['left', 'right', 'middle'],
        description: 'click_element only: mouse button (default left).',
      },
      click_count: { type: 'integer', description: 'click_element only: 1-3 (default 1).' },
      via: {
        type: 'string',
        enum: ['mouse', 'pattern', 'keys'],
        description:
          'click_element: default is UIA Invoke/Toggle/Select/Expand when a pattern is available for a single left click; otherwise mouse fallback. ' +
          'Use "mouse" for explicit mouse semantics, including right/middle or double/triple clicks; use "pattern" to require UIA and fail if unavailable. ' +
          'set_value: "pattern" (ValuePattern, default when supported) or "keys" (focus, select all, type).',
      },
      condition: {
        type: 'object',
        description:
          'wait_until only. { kind: "stable" | "changed" | "element_present" | "element_absent", ' +
          'frames?: 2-5 (stable), threshold?: 0-1 frame-diff ratio, interval_ms?: 200-2000, ' +
          'ref?: "e12" or selector_text?: \'Button:"OK"\' (element_* only, exactly one) }. ' +
          '"stable" = screen stops changing (page/app finished loading); "changed" = screen differs from the last screenshot you saw.',
      },
      timeout_ms: {
        type: 'integer',
        description: `wait_until only: give up after this many ms (${WAIT_UNTIL_MIN_TIMEOUT_MS}-${WAIT_UNTIL_MAX_TIMEOUT_MS}, default ${WAIT_UNTIL_DEFAULT_TIMEOUT_MS}).`,
      },
      method: {
        type: 'string',
        enum: ['auto', 'keys', 'paste'],
        description:
          'type only: "keys" (per-character key events), "paste" (clipboard paste, fast and IME-safe; restores text clipboard), ' +
          'or "auto" (default: paste for text >200 chars or containing newlines, else keys).',
      },
    },
    required: ['action'],
    additionalProperties: false,
  },
  async execute(args, ctx): Promise<ToolOutcome> {
    if (isComputerGuide()) {
      if (!['screenshot', 'inspect', 'list_windows', 'zoom'].includes(args.action as string)) {
        return { status: 'aborted', code: 'ABORTED', retryable: false, output: guideMessage };
      }
    }
    const invalid = validateComputerArgs(args);
    if (invalid) {
      return {
        status: 'error',
        code: 'INVALID_ARGUMENTS',
        retryable: false,
        output: `Invalid computer action: ${invalid}`,
      };
    }
    const action = args.action as ComputerAction;
    const epoch = computerEpoch();

    const started = Date.now();
    const m: ComputerMetric = {
      action,
      captureMs: 0,
      decodeMs: 0,
      scaleMs: 0,
      encodeMs: 0,
      injectMs: 0,
      totalMs: 0,
      bytes: 0,
      skipped: false,
    };

    let injector: InputInjector;
    try {
      injector = createInputInjector();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { status: 'error', code: 'EXECUTION_ERROR', retryable: false, output: message };
    }
    injector.bindSignal(ctx?.signal);

    // left_mouse_down 之后若中途失败/中断,鼠标会一直处于按下状态 —— 用户的桌面就废了。
    // 这里统一在 finally 里兜底释放。
    let pendingMouseDown = false;

    try {
      // 只有 zoom / screenshot 真正需要一张新位图;输入动作只需要**几何**,命中会话缓存就不抓屏
      // (抓屏是整条链路最贵的一步,省掉这一步等于把每步的本地开销砍半)。
      let screen: ScreenState;
      let freshPath: string | undefined;
      // 窗口作用域的 screenshot 走 PrintWindow,不需要整屏位图,只要几何(命中缓存即免抓屏)。
      const windowScoped = args.window !== undefined || args.title_regex !== undefined;
      if (action === 'zoom' || (action === 'screenshot' && !windowScoped)) {
        const t = Date.now();
        const shot = await capturePrimary(ctx?.signal);
        m.captureMs += Date.now() - t;
        screen = {
          shotW: shot.shotW,
          shotH: shot.shotH,
          physW: shot.physW,
          physH: shot.physH,
          originX: shot.originX,
          originY: shot.originY,
        };
        syncGeometry(screen);
        freshPath = shot.path;
      } else {
        const t = Date.now();
        const r = await resolveScreen(ctx?.signal);
        m.captureMs += Date.now() - t;
        screen = r.screen;
        freshPath = r.path;
      }

      // zoom:不注入输入,裁 region 放大回灌。裁剪发生在截图位图上,故用 shotW/shotH。
      if (action === 'zoom' && freshPath) {
        const rect = normRectToPhysical(args.region as [number, number, number, number], screen.shotW, screen.shotH);
        let t = Date.now();
        const png = decodePng(await readFile(freshPath));
        m.decodeMs += Date.now() - t;
        t = Date.now();
        const zoomed = fitToLongEdge(crop(png, rect.x, rect.y, rect.w, rect.h), maxEdge());
        m.scaleMs += Date.now() - t;
        t = Date.now();
        const buf = encodePng(zoomed);
        m.encodeMs += Date.now() - t;
        m.bytes = buf.length;
        // zoom 出的图不是全屏基准,不能喂给差分。
        lastFrame = null;
        return {
          status: 'success',
          code: 'OK',
          retryable: false,
          output:
            `Zoomed into region ${JSON.stringify(args.region)} → screenshot pixels (${rect.x}, ${rect.y}, ${rect.w}×${rect.h}), ` +
            `magnified to ${zoomed.width}×${zoomed.height}. The attached image shows ONLY this region — ` +
            `coordinates you output still map to the FULL screen, so do not reuse this region's local coordinates for clicks.`,
          modelAttachments: [
            {
              type: 'image',
              name: 'computer-zoom.png',
              mime: 'image/png',
              dataUrl: `data:image/png;base64,${buf.toString('base64')}`,
            },
          ],
        };
      }

      // list_windows:枚举顶层窗口并刷新 wN 快照;不注入输入、不附截图。
      if (action === 'list_windows') {
        const t = Date.now();
        const raw = await getUiaService().windows(ctx?.signal);
        m.injectMs += Date.now() - t;
        const { text, items } = formatWindowList(raw, screen);
        windowSnapshot = items;
        return { status: 'success', code: 'OK', retryable: false, output: text };
      }

      // focus_window:还原 + 置前。副屏窗口默认只报告不搬动(computer 的动作只作用于主屏),move_to_primary 才挪到主屏。
      if (action === 'focus_window') {
        const w = await resolveWindow(args, screen, ctx?.signal);
        const moveToPrimary = args.move_to_primary === true;
        if (!w.minimized && !w.onPrimary && !moveToPrimary) {
          return {
            status: 'success',
            code: 'OK',
            retryable: false,
            output:
              `${windowLabel(w)} is on a secondary display or off-screen, so it was NOT focused or moved ` +
              '(computer actions only reach the primary screen). Retry focus_window with move_to_primary: true to bring it onto the primary screen.',
          };
        }
        const t = Date.now();
        await injector.checkForeground();
        if (epoch !== computerEpoch()) return guideChangedResult();
        const res = await getUiaService().focusWindow(
          {
            hwnd: w.hwnd,
            moveTo: moveToPrimary && !w.onPrimary ? { x: screen.originX + 40, y: screen.originY + 40 } : undefined,
          },
          ctx?.signal,
        );
        m.injectMs += Date.now() - t;
        const norm = rectToNorm(res.rect, screen);
        const cx = res.rect.x + res.rect.w / 2;
        const cy = res.rect.y + res.rect.h / 2;
        const nowOnPrimary =
          cx >= screen.originX &&
          cx < screen.originX + screen.physW &&
          cy >= screen.originY &&
          cy < screen.originY + screen.physH;
        const notes: string[] = [];
        if (!res.foreground) {
          notes.push(
            'The OS refused the foreground switch (focus-stealing protection); the window may still be behind others — retry once or click its title bar.',
          );
        }
        if (!nowOnPrimary) {
          notes.push('The window is not on the primary screen; retry with move_to_primary: true.');
        }
        const t2 = Date.now();
        const shot = await capturePrimary(ctx?.signal);
        m.captureMs += Date.now() - t2;
        syncGeometry(shot);
        const att = await toAttachment(shot.path, m);
        commitFrame(att.img);
        m.bytes = att.bytes;
        return {
          status: 'success',
          code: 'OK',
          retryable: false,
          output:
            `Focused ${windowLabel(w)}${nowOnPrimary ? ` rect=[${norm.join(', ')}] (normalized 0-1000 over the primary screen)` : ''}. ` +
            `Screen re-captured (shown at ${att.dispW}×${att.dispH}).${notes.length ? ` ${notes.join(' ')}` : ''}`,
          modelAttachments: [{ type: 'image', name: 'computer-result.png', mime: 'image/png', dataUrl: att.dataUrl }],
        };
      }

      // screenshot + window/title_regex:PrintWindow 截单个窗口(被遮挡也能截),不是整屏基准,不参与差分。
      if (action === 'screenshot' && windowScoped) {
        const w = await resolveWindow(args, screen, ctx?.signal);
        if (w.minimized) {
          throw new WindowSelectionError(`${windowLabel(w)} is minimized; call focus_window first`);
        }
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const winPath = jailResolve(`.mocode/screenshots/computer-${ts}-window.png`);
        await mkdir(dirname(winPath), { recursive: true });
        const t = Date.now();
        const cap = await getUiaService().captureWindow({ hwnd: w.hwnd, path: winPath }, ctx?.signal);
        m.captureMs += Date.now() - t;
        const att = await toAttachment(winPath, m);
        lastFrame = null;
        m.bytes = att.bytes;
        const norm = rectToNorm(cap.rect, screen);
        return {
          status: 'success',
          code: 'OK',
          retryable: false,
          output:
            `Window screenshot of ${windowLabel(w)} (${cap.method}, ${cap.width}×${cap.height} physical, shown at ${att.dispW}×${att.dispH}). ` +
            `On the primary screen this window occupies normalized rect [${norm.join(', ')}] (x, y, w, h): ` +
            'the attached image shows ONLY the window, so convert image-local fractions to screen coordinates ' +
            '(x = rect.x + fx·rect.w, y = rect.y + fy·rect.h) before clicking. If other windows cover it, focus_window first — clicks hit whatever is on top.',
          modelAttachments: [{ type: 'image', name: 'computer-window.png', mime: 'image/png', dataUrl: att.dataUrl }],
        };
      }

      // screenshot:只截屏回灌(target 可指定 all)。
      if (action === 'screenshot') {
        let shotPath = freshPath;
        if (args.target === 'all') {
          const ts = new Date().toISOString().replace(/[:.]/g, '-');
          const allPath = jailResolve(`.mocode/screenshots/computer-${ts}-all.png`);
          await mkdir(dirname(allPath), { recursive: true });
          const t = Date.now();
          const cap = await captureDesktop(allPath, 'all', ctx?.signal);
          m.captureMs += Date.now() - t;
          if (cap.status !== 'passed') throw new Error(`screenshot capture failed: ${cap.detail}`);
          shotPath = allPath;
        }
        const att = await toAttachment(shotPath as string, m);
        commitFrame(att.img);
        m.bytes = att.bytes;
        return {
          status: 'success',
          code: 'OK',
          retryable: false,
          output:
            `Screenshot captured (primary screen ${screen.physW}×${screen.physH} physical, shown at ${att.dispW}×${att.dispH}). ` +
            'Coordinates remain normalized 0-1000 over the primary screen. Visual content is attached to the next model request.',
          modelAttachments: [
            { type: 'image', name: 'computer-screenshot.png', mime: 'image/png', dataUrl: att.dataUrl },
          ],
        };
      }

      const captureTarget = async (hwnd: number) => {
        const start = Date.now();
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const path = jailResolve(`.mocode/screenshots/computer-${ts}-uia-window.png`);
        await mkdir(dirname(path), { recursive: true });
        await getUiaService().captureWindow({ hwnd, path }, ctx?.signal);
        m.captureMs += Date.now() - start;
        const att = await toAttachment(path, m);
        m.bytes = att.bytes;
        return att;
      };

      // inspect:读前台窗口 UIA 元素树,文本回灌;不注入输入,默认不附截图(元素清单本身就是感知结果)。
      if (action === 'inspect') {
        // window/title_regex:按 hwnd 读指定窗口(可被遮挡);省略 = 前台窗口。
        let inspectHwnd: number | undefined;
        if (windowScoped) {
          const w = await resolveWindow(args, screen, ctx?.signal);
          if (w.minimized) {
            throw new WindowSelectionError(`${windowLabel(w)} is minimized; call focus_window first`);
          }
          inspectHwnd = w.hwnd;
        }
        const t = Date.now();
        const tree = await getUiaService().tree(inspectHwnd !== undefined ? { hwnd: inspectHwnd } : {}, ctx?.signal);
        m.injectMs += Date.now() - t;
        const maxNodes = (args.max_nodes as number | undefined) ?? INSPECT_DEFAULT_NODES;
        const { items, truncated } = selectDisplayNodes(tree, maxNodes);
        snapshotGeneration += 1;
        elementSnapshot = {
          generation: snapshotGeneration,
          tree,
          items: new Map(items.map((it) => [it.ref, it])),
        };
        setElementRefNames(items);
        const text = formatSnapshot(tree, items, {
          generation: snapshotGeneration,
          truncated,
          maxNodes,
          geometry: screen,
        });
        if (args.include_screenshot === true) {
          const t2 = Date.now();
          const att = await captureInspectFrame(inspectHwnd, captureTarget, async () => {
            const shot = await capturePrimary(ctx?.signal);
            m.captureMs += Date.now() - t2;
            syncGeometry(shot);
            return toAttachment(shot.path, m);
          });
          if (!windowScoped) commitFrame(att.img);
          m.bytes = att.bytes;
          // set-of-marks:把 ref 直接画在截图上(黄框 + 左上角编号),模型读图上编号,
          // 不必自己把文本里的坐标表映射到画面。只标画得出来的元素,越界的不标。
          const marks: MarkBox[] = [];
          // 窗口截图是窗口局部坐标，当前标注函数使用主屏坐标；避免画出错误标记。
          if (!windowScoped)
            for (const it of items) {
              const rect = markRectForElement(it.node.rect, screen, att.img.width, att.img.height);
              if (rect) marks.push({ label: it.ref, rect });
            }
          const marked = marks.length > 0 ? annotateMarks(att.img, marks) : att.img;
          const markedBuf = encodePng(marked);
          m.bytes = markedBuf.length;
          const note =
            marks.length > 0
              ? ` ${marks.length} of ${items.length} elements are outlined on the attached screenshot and labeled with their ref (eN).`
              : '';
          return {
            status: 'success',
            code: 'OK',
            retryable: false,
            output: `${text}${note}`,
            modelAttachments: [
              {
                type: 'image',
                name: 'computer-inspect.png',
                mime: 'image/png',
                dataUrl: `data:image/png;base64,${markedBuf.toString('base64')}`,
              },
            ],
          };
        }
        return { status: 'success', code: 'OK', retryable: false, output: text };
      }

      // wait_until:轮询直到画面稳定/变化或元素出现/消失;不注入输入(design-notes/computer-use/computer-use-rpa.md §3.1)。
      // 轮询帧只在内存里比对、用完即删文件;仅结束时抓一张正式截图回灌并设为新的差分基准。
      if (action === 'wait_until') {
        const parsed = parseWaitCondition(args.condition, diffThreshold());
        if (!parsed.ok) throw new Error(parsed.error); // validate 已拦过,这里只为收窄类型
        const cond = parsed.condition;
        const timeoutMs = (args.timeout_ms as number | undefined) ?? WAIT_UNTIL_DEFAULT_TIMEOUT_MS;

        const live = isLiveVoice() && !isTraceSuspended();
        const cache = live ? liveCache() : undefined;
        const frames = cache && liveObservation<{ img: PngImage; shot: ScreenState }>(cache);
        const events = live && process.platform === 'win32' && 'target' in cond ? liveElementWait() : undefined;
        const grab = async (): Promise<PngImage> => {
          const t0 = Date.now();
          const shot = await capturePrimary(ctx?.signal);
          const capturedAt = Date.now();
          m.captureMs += capturedAt - t0;
          try {
            const img = downscale(decodePng(await readFile(shot.path)), maxEdge()).img;
            frames?.remember({ img, shot }, capturedAt);
            return img;
          } finally {
            await rm(shot.path, { force: true }).catch(() => undefined);
          }
        };
        // 元素存在性:在前台窗口当前 UIA 树里按 role+name 找(ref 取自最近一次 inspect 快照)。
        const elementExists = async (target: ElementTarget): Promise<boolean> => {
          let role: string | undefined;
          let name: string | undefined;
          if ('ref' in target) {
            const known = lookupElement(target.ref).item.node;
            role = known.role;
            name = known.name;
          } else {
            role = target.step.role;
            name = target.step.name;
          }
          const tree = await getUiaService().tree({}, ctx?.signal);
          return tree.nodes.some(
            (n) => n.id !== 0 && (role === undefined || n.role === role) && (name === undefined || n.name === name),
          );
        };

        const res = await waitUntil(cond, timeoutMs, {
          captureFrame: grab,
          elementExists,
          baseline: lastFrame,
          signal: ctx?.signal,
          sleep: events?.sleep,
        }).finally(() => events?.close());
        const lastPoll = frames?.take();
        if (res.outcome === 'aborted') {
          return { status: 'aborted', code: 'ABORTED', retryable: false, output: 'wait_until aborted' };
        }

        const timedOut = res.outcome === 'timeout';
        const desc = describeCondition(cond);
        const stats =
          `${res.elapsedMs}ms, ${res.polls} polls` +
          (res.lastDiff !== undefined ? `, last frame diff ${(res.lastDiff * 100).toFixed(2)}%` : '');
        // 画面类条件、以及任何超时,都回灌一张最终截图;元素类条件满足时纯文本即可。
        const wantShot = timedOut || cond.kind === 'stable' || cond.kind === 'changed';
        let attachments: ToolOutcome['modelAttachments'];
        if (wantShot) {
          if (live && epoch !== computerEpoch()) return guideChangedResult();
          let att: Frame & { img: PngImage };
          if (lastPoll) {
            syncGeometry(lastPoll.shot);
            att = encodeAttachment(lastPoll.img, m);
          } else {
            const t2 = Date.now();
            const shot = await capturePrimary(ctx?.signal);
            m.captureMs += Date.now() - t2;
            syncGeometry(shot);
            att = await toAttachment(shot.path, m);
          }
          commitFrame(att.img);
          m.bytes = att.bytes;
          m.diff = att.diff;
          attachments = [{ type: 'image', name: 'computer-wait.png', mime: 'image/png', dataUrl: att.dataUrl }];
        }
        const shotNote = wantShot
          ? ` Screen re-captured (primary screen ${screen.physW}×${screen.physH} physical): inspect the attached screenshot.`
          : '';
        if (timedOut) {
          // 超时不自动重试(TIMEOUT 契约):已烧掉整个等待窗口,由模型决定改条件/加长超时/换思路。
          return {
            status: 'error',
            code: 'TIMEOUT',
            retryable: false,
            output:
              `waited until ${desc}: timed out (${stats}). The condition did not hold within ${timeoutMs}ms.` +
              `${shotNote} Check the screenshot, then adjust the condition, raise timeout_ms, or take a different approach.`,
            modelAttachments: attachments,
          };
        }
        return {
          status: 'success',
          code: 'OK',
          retryable: false,
          output: `waited until ${desc}: met (${stats}).${shotNote}`,
          modelAttachments: attachments,
        };
      }

      // 输入动作:注入 → 重截屏回灌(wait 也回灌,等待后界面往往已变化)。
      if (epoch !== computerEpoch()) return guideChangedResult();
      if (action === 'left_mouse_down') pendingMouseDown = true;
      let t = Date.now();
      const summary = await executeAction(injector, action, args, screen, ctx?.signal);
      m.injectMs += Date.now() - t;
      if (action === 'left_mouse_up') pendingMouseDown = false;
      if (typeof summary !== 'string') {
        return await observePatternSubmission(
          summary,
          args.include_screenshot === true,
          () => getUiaService().windows(ctx?.signal),
          async (hwnd) => (await captureTarget(hwnd)).dataUrl,
        );
      }

      t = Date.now();
      let after = await capturePrimary(ctx?.signal);
      m.captureMs += Date.now() - t;
      const geometryStale = syncGeometry(after);

      let att = await toAttachment(after.path, m);
      // 收尾:首帧与上一帧相同不代表动作无效,可能只是 UI 还没重绘。
      // 以同一基准(lastFrame 未变)重抓到有变化或预算用尽为止;真变了立刻停。
      const retries = NO_SETTLE_ACTIONS.has(action) ? 0 : settleRetries();
      let settleAttempts = 0;
      while (shouldRetrySettle(att.diff, settleAttempts + 1, retries, diffThreshold())) {
        settleAttempts++;
        const ts = Date.now();
        await sleepWithSignal(SETTLE_INTERVAL_MS, ctx?.signal);
        after = await capturePrimary(ctx?.signal);
        m.captureMs += Date.now() - ts;
        att = await toAttachment(after.path, m);
      }
      if (settleAttempts > 0) m.settleMs = settleAttempts * SETTLE_INTERVAL_MS;
      m.bytes = att.bytes;
      m.diff = att.diff;

      const staleNote = geometryStale
        ? ' WARNING: display geometry changed mid-action (monitor or scaling change); ' +
          'coordinates for this action used the previous geometry — verify and repeat if the click landed wrong.'
        : '';

      // 差分命中:屏幕与模型上次看到的相比没变,再发一张同样的图只是白烧 token 和 prefill。
      if (att.diff !== undefined && att.diff < diffThreshold()) {
        m.skipped = true;
        return {
          status: 'success',
          code: 'OK',
          retryable: false,
          output:
            `${summary}. No visible change on screen (frame diff ${(att.diff * 100).toFixed(2)}% < ` +
            `${(diffThreshold() * 100).toFixed(2)}% threshold) — no new screenshot is attached; ` +
            'the previous screenshot is still current. If you expected a change, the action likely did not ' +
            `take effect: re-check the target coordinates or try a different approach.${staleNote}`,
        };
      }
      commitFrame(att.img);

      return {
        status: 'success',
        code: 'OK',
        retryable: false,
        output:
          `${summary}. Screen re-captured (primary screen ${screen.physW}×${screen.physH} physical, shown at ${att.dispW}×${att.dispH}): ` +
          `inspect the attached screenshot to verify the result before the next action.${staleNote}`,
        modelAttachments: [{ type: 'image', name: 'computer-result.png', mime: 'image/png', dataUrl: att.dataUrl }],
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (epoch !== computerEpoch()) return guideChangedResult();
      if (ctx?.signal?.aborted || /aborted/i.test(message)) {
        return { status: 'aborted', code: 'ABORTED', retryable: false, output: message };
      }
      if (error instanceof ElementNotFoundError) {
        // ToolOutcomeCode 无 ELEMENT_NOT_FOUND;用 POSTCONDITION_FAILED 表达「前置定位不成立」,
        // 输出前缀固定,供台账识别。不自动重试:界面已变,必须让模型重新 inspect。
        return {
          status: 'error',
          code: 'POSTCONDITION_FAILED',
          retryable: false,
          output: `computer action failed: ELEMENT_NOT_FOUND: ${message}`,
        };
      }
      if (error instanceof WindowSelectionError || error instanceof UiaWindowGoneError) {
        // 窗口选不到 / 已关闭:同样是「前置定位不成立」,不自动重试,让模型重新 list_windows。
        return {
          status: 'error',
          code: 'POSTCONDITION_FAILED',
          retryable: false,
          output: `computer action failed: WINDOW_NOT_FOUND: ${message}`,
        };
      }
      return {
        status: 'error',
        code: 'EXECUTION_ERROR',
        retryable: false,
        output: `computer action failed: ${message}`,
      };
    } finally {
      if (pendingMouseDown) {
        try {
          await injector.mouseUp('left');
        } catch {
          // 释放失败也要让上层拿到原本的错误,不掩盖。
        }
      }
      m.totalMs = Date.now() - started;
      recordMetric(m);
    }
  },
};

/**
 * 构造 trace 条目的上下文:必须在执行前读取模块级快照(执行后 inspect/list_windows 可能已替换)。
 * 任何异常都按"不录制"处理,绝不影响动作本身。
 */
function buildTraceForCall(args: Record<string, unknown>): ReturnType<typeof buildTraceEntry> {
  const ctx: TraceBuildContext = {
    seq: nextTraceSeq(),
    geometry: geometryCache ?? undefined,
    lookupRef: lookupElementRefName,
  };
  if ((args.action === 'click_element' || args.action === 'set_value') && typeof args.ref === 'string') {
    const item = elementSnapshot?.items.get(args.ref);
    if (elementSnapshot && item) ctx.element = { tree: elementSnapshot.tree, nodeId: item.node.id };
  }
  if (args.action === 'focus_window' && typeof args.window === 'string') {
    ctx.windowProcess = windowSnapshot.find((w) => w.ref === args.window)?.processName || undefined;
  }
  return buildTraceEntry(args, ctx);
}

/**
 * 对外导出的 computer 工具 = 基础工具 + 结构化录制(design-notes/computer-use/computer-use-rpa.md §5.1)。
 * 仅在动作成功后追加一行 gui-trace.jsonl;回放期间(withTraceSuspended)与 MOCODE_FLOW_TRACE=false 时不录。
 */
export const computerTool: Tool = {
  ...computerToolBase,
  async execute(args, ctx): Promise<ToolExecuteResult> {
    let entry: ReturnType<typeof buildTraceEntry> = null;
    if (traceEnabled() && !isTraceSuspended() && typeof args.action === 'string' && isRecordedAction(args.action)) {
      try {
        entry = buildTraceForCall(args);
      } catch {
        entry = null;
      }
    }
    const epoch = computerEpoch();
    const control = currentDesktopControl();
    const result =
      control && !isComputerGuide()
        ? await control.perform(String(args.action), ctx?.signal, async (signal) => {
            const outcome = await computerToolBase.execute(args, { ...ctx, signal });
            return typeof outcome === 'string'
              ? { status: 'success', code: 'OK', retryable: false, output: outcome }
              : outcome;
          })
        : await computerToolBase.execute(args, ctx);
    if (isComputerGuide() && typeof result !== 'string' && result.output !== guideMessage) {
      return { ...result, output: `${result.output}\n${guideMessage}` };
    }
    if (epoch !== computerEpoch()) return guideChangedResult();
    if (entry && typeof result !== 'string' && result.status === 'success') {
      entry.changed = outputIndicatesChange(entry.action, result.output);
      appendTrace(entry);
    }
    return result;
  },
};

// ── flow 回放接入点(src/flows/runner.ts 的 RunnerDeps 由 run_flow 工具接到这里) ─────────────

/**
 * 把录制的 selector 现场解析成当前快照里的 ref:按 processName(+titleRegex) 选窗 → 读该窗口 UIA 树 →
 * matchSelector(歧义即失败)→ 目标必须在展示集中(与 inspect 同口径),并把整棵展示集登记为新快照,
 * 这样随后的 click_element/set_value 带 ref 走原有"执行前按 hwnd+path 重定位并校验 role/name"路径。
 */
export async function resolveSelectorToRef(
  selector: UiaSelector,
  signal?: AbortSignal,
): Promise<{ ok: true; ref: string } | { ok: false; error: string }> {
  try {
    const raw = await getUiaService().windows(signal);
    const picked = pickWindowForReplay(raw, {
      processName: selector.window.processName,
      titleRegex: selector.window.titleRegex,
    });
    if (!picked.ok) return { ok: false, error: picked.error };
    if (picked.window.minimized) {
      return {
        ok: false,
        error: `window ${JSON.stringify(picked.window.title.slice(0, 40))} is minimized; a focus_window step must run first`,
      };
    }
    const tree = await getUiaService().tree({ hwnd: picked.window.hwnd }, signal);
    const node = matchSelector(tree, selector);
    if (!node) {
      return { ok: false, error: 'no unique element matches the recorded selector in the current window' };
    }
    const { items } = selectDisplayNodes(tree, tree.nodes.length);
    const hit = items.find((it) => it.node.id === node.id);
    if (!hit) {
      return {
        ok: false,
        error: `the matched ${node.role} ${JSON.stringify(node.name.slice(0, 40))} is not an interactive, visible element right now`,
      };
    }
    snapshotGeneration += 1;
    elementSnapshot = {
      generation: snapshotGeneration,
      tree,
      items: new Map(items.map((it) => [it.ref, it])),
    };
    setElementRefNames(items);
    return { ok: true, ref: hit.ref };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * focus_window 回放:按 processName(+titleRegex) 现场选窗,刷新 wN 快照并返回 computer 能接受的 {window:'wN'}。
 */
export async function resolveWindowForReplay(
  win: { processName?: string; titleRegex?: string },
  signal?: AbortSignal,
): Promise<{ ok: true; args: Record<string, unknown> } | { ok: false; error: string }> {
  try {
    const raw = await getUiaService().windows(signal);
    const picked = pickWindowForReplay(raw, win);
    if (!picked.ok) return { ok: false, error: picked.error };
    const { screen } = await resolveScreen(signal);
    const { items } = formatWindowList(raw, screen);
    const item = items.find((i) => i.hwnd === picked.window.hwnd);
    if (!item) return { ok: false, error: 'the matching window is not in the visible window list' };
    windowSnapshot = items;
    return { ok: true, args: { window: item.ref } };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
