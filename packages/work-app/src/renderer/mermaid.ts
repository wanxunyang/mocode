/**
 * ```mermaid 围栏 → 真图（agent 输出区、md 预览、全屏阅读视图三处共用）。
 *
 * 四条设计约束：
 *  1. **源码永远是兜底**：markdown.ts 只输出一个带 `<pre class="md-mermaid-source">` 的容器，
 *     图是后挂上去的。加载失败 / 语法错 → 用户看到的仍是那段 mermaid 源码，不是一块空白。
 *  2. **按需加载**：mermaid.min.js 5.5MB，绝大多数文档里没有图。没有 `.md-mermaid` 就完全不碰它，
 *     普通 md 的渲染路径一点都不变慢。
 *  3. **流式期间不画**：会话流每 80ms 重渲染一次，mermaid 每次都要走完整布局 + 测字，
 *     逐帧画等于把输入卡住。`.message.is-streaming` 里的块先留着源码，收尾时（finalize/seal
 *     已经摘掉 is-streaming）再一次性画。
 *  4. **主题跟着走**：图的配色由 mermaid 的 theme 决定，拿不到 CSS 变量。深浅主题切换后
 *     已画的块要按新主题重画，否则深色窗口里会留着几张白底图。
 */
import { t } from '../i18n/index.js';

interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  render(id: string, text: string): Promise<{ svg: string }>;
}

/** 相对 index.html 的路径（copy-static.mjs 把 dist/mermaid.min.js 拷到这里）。 */
const SCRIPT_SRC = 'vendor/mermaid.min.js';

/** 模块级单例：一个页面只注入一次 script，失败也缓存（不反复重试 5MB 的加载）。 */
let loading: Promise<MermaidApi | null> | null = null;
/** 已 initialize 过的主题；mermaid 的 theme 只能通过 initialize 换。 */
let initializedTheme = '';
let seq = 0;
const MIN_SCALE = 0.1;
const MAX_SCALE = 4;
const SCALE_STEP = 0.25;
let fullscreen: HTMLElement | null = null;
let fullscreenStage: HTMLElement | null = null;
let fullscreenCanvas: HTMLElement | null = null;
let fullscreenScale = 1;
let fullscreenX = 0;
let fullscreenY = 0;
let fullscreenDragging = false;
let fullscreenDragStart = { x: 0, y: 0, originX: 0, originY: 0 };

function currentTheme(): 'dark' | 'default' {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'default';
}

function loadMermaid(): Promise<MermaidApi | null> {
  if (loading) return loading;
  loading = new Promise((resolve) => {
    // 已经有人在页面上装了（例如开发者手动引入）就直接用。
    const existing = (window as unknown as { mermaid?: MermaidApi }).mermaid;
    if (existing) { resolve(existing); return; }
    const script = document.createElement('script');
    script.src = SCRIPT_SRC;
    script.async = true;
    script.onload = () => resolve((window as unknown as { mermaid?: MermaidApi }).mermaid ?? null);
    script.onerror = () => resolve(null);
    document.head.append(script);
  });
  return loading;
}

function ensureInit(api: MermaidApi): void {
  const theme = currentTheme();
  if (initializedTheme === theme) return;
  api.initialize({
    startOnLoad: false,
    theme,
    // 文档里的图来自用户自己的文件，不该执行其中的脚本 / 链接。strict 仍允许 <br/> 换行，
    // 这是 mermaid 图里最常见的排版手段（本项目的方案文档就大量用它）。
    securityLevel: 'strict',
    // Mermaid 的 SVG 文本测量对中文和多行 label 不稳定，显式给出中文字体与字号。
    // 多行中文标签使用 HTML label，配合更大的节点内边距，避免最后一行贴着节点底部被裁掉。
    fontFamily: '"Microsoft YaHei", "Noto Sans CJK SC", "PingFang SC", sans-serif',
    fontSize: 16,
    // padding 是 Mermaid 节点内部留白，不是外层 CSS 留白；必须在布局阶段参与节点高度计算。
    flowchart: { htmlLabels: true, useMaxWidth: false, padding: 28 },
  });
  initializedTheme = theme;
}

function fail(el: HTMLElement, message: string): void {
  el.style.height = el.style.overflow = '';
  el.dataset.mermaidState = 'failed';
  let note = el.querySelector<HTMLElement>('.md-mermaid-error');
  if (!note) {
    note = document.createElement('div');
    note.className = 'md-mermaid-error';
    el.append(note);
  }
  note.textContent = t('md.mermaidFailed', { message });
}

/**
 * 把 root 里所有 mermaid 容器画成图。**同步返回、异步补画** ——
 * 调用方（renderMessageBody / previewFile / doc-view）不该为了等一张图而阻塞渲染。
 */
export function renderMermaidBlocks(root: ParentNode): void {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>('.md-mermaid')).filter((el) => {
    const state = el.dataset.mermaidState ?? 'pending';
    if (state === 'failed' || state === 'rendering') return false;
    // 已画且主题一致 → 不用重画。主题变了才进来。
    if (state === 'rendered') return el.dataset.mermaidTheme !== currentTheme();
    // 流式输出中先显示源码，收尾时再画（见文件头第 3 条）。
    return !el.closest('.message.is-streaming');
  });
  if (!blocks.length) return;
  void paint(blocks);
}

// 历史回放逐张绘制，拖动时跳过已经离开缓冲区的排队项。
const nearby = new Set<HTMLElement>();
let paintingHistory = false;
async function paintNearby(): Promise<void> {
  if (paintingHistory) return;
  paintingHistory = true;
  try {
    for (const block of nearby) {
      nearby.delete(block);
      historyMedia.unobserve(block);
      if (!block.isConnected) continue;
      await paint([block]);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  } finally {
    paintingHistory = false;
  }
}

const historyMedia = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    const el = target as HTMLElement;
    if (!isIntersecting || !el.isConnected) { nearby.delete(el); continue; }
    if (el instanceof HTMLImageElement) {
      historyMedia.unobserve(el);
      const clear = (): void => { el.style.minHeight = ''; };
      el.onload = el.onerror = clear;
      el.src = el.dataset.historySrc!;
      delete el.dataset.historySrc;
    } else nearby.add(el);
  }
  if (nearby.size) void paintNearby();
}, { root: document.getElementById('conversation'), rootMargin: '900px 0px' });

export function observeHistoryMedia(body: HTMLElement): void {
  for (const el of Array.from(body.querySelectorAll<HTMLElement>('.md-mermaid, img[data-history-src]'))) {
    if (el instanceof HTMLImageElement) el.style.minHeight = '120px';
    else {
      el.style.height = `${Math.min(640, 180 + (el.textContent?.split('\n').length ?? 0) * 16)}px`;
      el.style.overflow = 'hidden';
    }
    historyMedia.observe(el);
  }
}

export function forgetHistoryMedia(message: HTMLElement): void {
  for (const el of Array.from(message.querySelectorAll<HTMLElement>('.md-mermaid, img[data-history-src]'))) {
    nearby.delete(el);
    historyMedia.unobserve(el);
  }
}

async function paint(blocks: HTMLElement[]): Promise<void> {
  const api = await loadMermaid();
  if (!api) {
    for (const el of blocks) fail(el, t('md.mermaidUnavailable'));
    return;
  }
  ensureInit(api);
  await Promise.all(blocks.map(async (el) => {
    const source = el.querySelector('.md-mermaid-source')?.textContent ?? '';
    if (!source.trim()) return;
    el.dataset.mermaidState = 'rendering';
    try {
      const { svg } = await api.render(`mmd_${++seq}`, source);
      el.querySelector('.md-mermaid-svg')?.remove();
      el.insertAdjacentHTML('afterbegin', mermaidMarkup(svg));
      el.style.height = el.style.overflow = '';
      el.dataset.mermaidState = 'rendered';
      el.dataset.mermaidTheme = currentTheme();
      el.querySelector('.md-mermaid-error')?.remove();
      bindMermaidControls(el);
    } catch (error) {
      fail(el, error instanceof Error ? error.message : String(error));
    }
  }));
}

function mermaidMarkup(svg: string): string {
  return `<div class="md-mermaid-svg">
    <div class="md-mermaid-toolbar" role="toolbar">
      <button type="button" data-mermaid-action="decrease" aria-label="${t('md.mermaidZoomOut')}" title="${t('md.mermaidZoomOut')}">−</button>
      <span data-mermaid-scale aria-live="polite">100%</span>
      <button type="button" data-mermaid-action="increase" aria-label="${t('md.mermaidZoomIn')}" title="${t('md.mermaidZoomIn')}">+</button>
      <button type="button" data-mermaid-action="fullscreen" aria-label="${t('md.mermaidFullscreen')}" title="${t('md.mermaidFullscreen')}">⛶</button>
    </div>
    <div class="md-mermaid-stage" data-mermaid-stage>
      <div class="md-mermaid-canvas" data-mermaid-canvas>${svg}</div>
    </div>
  </div>`;
}

function clampScale(value: number, snap = true): number {
  const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
  // 按钮走 25% 一档；Ctrl+滚轮保持连续，否则滚一格就跳一大截。
  return snap ? Math.round(clamped / SCALE_STEP) * SCALE_STEP : clamped;
}

function updateScale(host: HTMLElement, scale: number, snap = true): void {
  const canvas = host.querySelector<HTMLElement>('[data-mermaid-canvas]');
  const label = host.querySelector<HTMLElement>('[data-mermaid-scale]');
  if (!canvas || !label) return;
  const next = clampScale(scale, snap);
  // 用 zoom 而不是 transform：transform 不改变布局尺寸，放大后滚动条不会出现，
  // 图会被舞台裁掉。work-app 只在 Chromium 里跑，zoom 的布局语义正好是我们要的。
  canvas.style.zoom = String(next);
  label.textContent = `${Math.round(next * 100)}%`;
  host.dataset.mermaidScale = String(next);
}

/**
 * 默认倍率 = 让整张图完整落进卡片宽度的倍率（不超过原始尺寸，小图不放大）。
 * 图比卡片宽时按比例缩小，而不是让它溢出成横向滚动条、右侧被裁掉。
 */
function fitInlineScale(_host: HTMLElement): number {
  // SVG 已由 CSS 按容器宽度自适应；默认倍率保持 100%，避免测量时序改变布局。
  return 1;
}

function bindMermaidControls(host: HTMLElement): void {
  if (host.dataset.mermaidControlsBound === '1') return;
  host.dataset.mermaidControlsBound = '1';
  // 先按原始尺寸挂载，避免 SVG 刚插入时尚未完成测量，fitInlineScale 读到 0 导致图体空白。
  updateScale(host, 1, false);
  const fit = (): void => {
    if (host.isConnected && host.dataset.mermaidState === 'rendered') {
      updateScale(host, fitInlineScale(host), false);
    }
  };
  requestAnimationFrame(() => requestAnimationFrame(fit));
  host.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-mermaid-action]');
    if (!button) return;
    const action = button.dataset.mermaidAction;
    if (action === 'decrease' || action === 'increase') {
      const current = Number(host.dataset.mermaidScale ?? 1);
      updateScale(host, current + (action === 'increase' ? SCALE_STEP : -SCALE_STEP));
    } else if (action === 'fullscreen') {
      openFullscreen(host);
    }
  });
  // 卡片内也用捕获阶段挂在整张卡上：光标停在图、留白或工具栏上都能缩放。
  host.addEventListener('wheel', (event) => {
    const wheel = event as WheelEvent;
    if (!wheel.ctrlKey) return;
    wheel.preventDefault();
    wheel.stopPropagation();
    const current = Number(host.dataset.mermaidScale ?? 1);
    updateScale(host, current * Math.exp(-wheel.deltaY * 0.002), false);
  }, { passive: false, capture: true });
}

function ensureFullscreen(): void {
  if (fullscreen) return;
  fullscreen = document.createElement('div');
  fullscreen.className = 'md-mermaid-fullscreen hidden';
  fullscreen.innerHTML = `<div class="md-mermaid-fullscreen-stage" data-mermaid-fullscreen-stage></div>
  <div class="md-mermaid-fullscreen-toolbar" role="toolbar">
    <button type="button" data-mermaid-fullscreen-action="decrease" aria-label="${t('md.mermaidZoomOut')}" title="${t('md.mermaidZoomOut')}">−</button>
    <span data-mermaid-fullscreen-scale aria-live="polite">100%</span>
    <button type="button" data-mermaid-fullscreen-action="increase" aria-label="${t('md.mermaidZoomIn')}" title="${t('md.mermaidZoomIn')}">+</button>
    <button type="button" data-mermaid-fullscreen-action="close" aria-label="${t('common.close')}" title="${t('common.close')}">×</button>
  </div>`;
  document.body.append(fullscreen);
  document.addEventListener('keydown', onMermaidKeyDown);
  fullscreenStage = fullscreen.querySelector('[data-mermaid-fullscreen-stage]');
  fullscreen.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest<HTMLButtonElement>('[data-mermaid-fullscreen-action]');
    if (!button || !fullscreen?.contains(button)) return;
    event.preventDefault();
    event.stopPropagation();
    const action = button.dataset.mermaidFullscreenAction;
    if (action === 'close') closeFullscreen();
    else setFullscreenScale(fullscreenScale + (action === 'increase' ? SCALE_STEP : -SCALE_STEP));
  });
  fullscreen.addEventListener('wheel', (event) => {
    const wheel = event as WheelEvent;
    if (!wheel.ctrlKey || fullscreen?.classList.contains('hidden')) return;
    wheel.preventDefault();
    wheel.stopPropagation();
    setFullscreenScale(fullscreenScale * Math.exp(-wheel.deltaY * 0.002), false);
  }, { passive: false, capture: true });
  fullscreenStage?.addEventListener('pointerdown', (event) => {
    if (!fullscreenCanvas) return;
    fullscreenDragging = true;
    fullscreenDragStart = { x: event.clientX, y: event.clientY, originX: fullscreenX, originY: fullscreenY };
    fullscreenStage?.setPointerCapture(event.pointerId);
  });
  fullscreenStage?.addEventListener('pointermove', (event) => {
    if (!fullscreenDragging) return;
    fullscreenX = fullscreenDragStart.originX + event.clientX - fullscreenDragStart.x;
    fullscreenY = fullscreenDragStart.originY + event.clientY - fullscreenDragStart.y;
    updateFullscreenTransform();
  });
  fullscreenStage?.addEventListener('pointerup', () => { fullscreenDragging = false; });
}

function updateFullscreenTransform(): void {
  if (fullscreenCanvas) fullscreenCanvas.style.transform = `translate(${fullscreenX}px, ${fullscreenY}px) scale(${fullscreenScale})`;
  fullscreen?.querySelector('[data-mermaid-fullscreen-scale]')?.replaceChildren(document.createTextNode(`${Math.round(fullscreenScale * 100)}%`));
}

function setFullscreenScale(scale: number, snap = true): void {
  fullscreenScale = clampScale(scale, snap);
  updateFullscreenTransform();
}

function fullscreenFitScale(): number {
  if (!fullscreenStage || !fullscreenCanvas) return 1;
  const style = getComputedStyle(fullscreenStage);
  const availableWidth = fullscreenStage.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  const availableHeight = fullscreenStage.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
  const rect = fullscreenCanvas.getBoundingClientRect();
  if (!rect.width || !rect.height || !availableWidth || !availableHeight) return 1;
  return Math.min(1, availableWidth / rect.width, availableHeight / rect.height);
}

function openFullscreen(host: HTMLElement): void {
  ensureFullscreen();
  if (!fullscreen || !fullscreenStage) return;
  fullscreenStage.replaceChildren(host.querySelector('[data-mermaid-canvas]')?.firstElementChild?.cloneNode(true) ?? document.createElement('div'));
  fullscreenCanvas = fullscreenStage.firstElementChild as HTMLElement;
  fullscreenScale = 1;
  fullscreenX = 0;
  fullscreenY = 0;
  fullscreen.classList.remove('hidden');
  updateFullscreenTransform();
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!fullscreenCanvas || !fullscreen || fullscreen.classList.contains('hidden')) return;
    fullscreenScale = fullscreenFitScale();
    updateFullscreenTransform();
  }));
}

function closeFullscreen(): void {
  fullscreen?.classList.add('hidden');
  fullscreenCanvas = null;
  fullscreenDragging = false;
}

function onMermaidKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && fullscreen && !fullscreen.classList.contains('hidden')) {
    event.preventDefault();
    closeFullscreen();
  }
}

/** 页面启动即预热 Mermaid，避免进入预览后才开始加载运行库。 */
void loadMermaid();

/** 深浅主题切换后调用：把已画的块标记为待重画，并按当前主题重画一遍。 */
export function refreshMermaidTheme(): void {
  const stale = Array.from(document.querySelectorAll<HTMLElement>('.md-mermaid[data-mermaid-state="rendered"]'))
    .filter((el) => el.dataset.mermaidTheme !== currentTheme());
  if (!stale.length) return;
  for (const el of stale) el.dataset.mermaidState = 'pending';
  void paint(stale);
}