/**
 * 文档全屏阅读视图（md / markdown / mdx）。
 *
 * 为什么单独一层，而不是把右侧检查器拉宽：检查器是「同时看几样东西」的工具面板
 * （文件树、源码管理、终端），宽度再拉也带着 340px 的拖拽语义与一条工具栏；
 * 读长文档要的恰好是**没有别的东西**。所以这里是一块覆盖整窗的浮层：
 * 正文居中成一条阅读栏，左边挂标题大纲。
 *
 * 三条约定：
 *  1. 代码块完整可读：正文里的超高代码用内部滚动条，阅读视图不限制代码高度。
 *  2. 大纲不是第二次解析：直接从渲染后的 h1–h6 收集，锚点 id 也在这一步才写进去。
 *     markdown.ts 不生成 id —— 它只需负责「文本 → 结构」，锚点命名是视图的事。
 *  3. 层级只影响缩进，不影响跳转。层级跳级（h2 后面直接 h4）的文档很常见，
 *     逼着它补齐层级反而会造出假的空节点。
 */
import { renderMarkdown, enhanceCodeBlocks } from './markdown.js';
import { linkifyFilePaths } from './file-links.js';
import { renderMermaidBlocks } from './mermaid.js';
import { loadDocumentImages, type ReadDocumentImage } from './doc-images.js';

export interface DocViewApi {
  t: (key: string, vars?: Record<string, string | number>) => string;
  /** 读文件：返回 { content } 或 { error }，与 preload 的 readFile 同形。 */
  readFile: (path: string) => Promise<{ content?: string; error?: string; tooLarge?: boolean; size?: number; truncated?: boolean }>;
  /** 本地 Markdown 图片：由主进程按当前文档目录解析并读取。 */
  readImage: ReadDocumentImage;
  /** 文档里出现的其它文件路径，点击后走与检查器同一条分流（文件预览 / 产物进文件夹）。 */
  openFilePath: (file: string, kind?: string) => void;
  /** 路径菜单需要的基准根（选中空间的根目录）。 */
  baseRoot: () => string;
}

interface HeadingEntry {
  id: string;
  level: number;
  text: string;
  el: HTMLElement;
}

let api: DocViewApi | null = null;
let panel: HTMLElement | null = null;
let titleEl: HTMLElement | null = null;
let outlineHeadEl: HTMLElement | null = null;
let outlineListEl: HTMLElement | null = null;
let bodyEl: HTMLElement | null = null;
let docEl: HTMLElement | null = null;
let outlineButton: HTMLButtonElement | null = null;
let closeButton: HTMLButtonElement | null = null;

let headings: HeadingEntry[] = [];
/** 大纲里每条的按钮，按锚点 id 索引 —— 滚动高亮时按 id 反查，避免每帧遍历 DOM。 */
const outlineButtons = new Map<string, HTMLButtonElement>();

let currentFile: string | null = null;
let scrollFrame = 0;
let outlineVisible = true;

function need(): DocViewApi {
  if (!api) throw new Error('doc view not initialized');
  return api;
}

/** 面板已建好且可见。raw 之下的读写都要求这个为真。 */
export function isDocViewOpen(): boolean {
  return panel != null && !panel.classList.contains('hidden');
}

/**
 * 建好整块浮层（只建一次）。挂在传入的宿主里，之后只切 hidden 与内容 ——
 * 反复卸载重建会让滚动位置、大纲选中态全部丢掉。
 */
export function initDocView(host: HTMLElement, docApi: DocViewApi): void {
  api = docApi;
  host.innerHTML = `
    <header class="doc-view-head">
      <span class="doc-view-mark">${DOC_MARK}</span>
      <b class="doc-view-title"></b>
      <div class="doc-view-actions">
        <button class="doc-view-action" type="button" data-doc-action="outline"></button>
        <button class="doc-view-action" type="button" data-doc-action="close"></button>
      </div>
    </header>
    <div class="doc-view-body">
      <aside class="doc-view-outline">
        <div class="doc-view-outline-head"></div>
        <nav class="doc-view-outline-list"></nav>
      </aside>
      <div class="doc-view-main">
        <article class="doc-view-doc message-body md-rendered file-doc"></article>
      </div>
    </div>`;

  panel = host;
  titleEl = host.querySelector('.doc-view-title');
  outlineHeadEl = host.querySelector('.doc-view-outline-head');
  outlineListEl = host.querySelector('.doc-view-outline-list');
  bodyEl = host.querySelector('.doc-view-main');
  docEl = host.querySelector('.doc-view-doc');
  outlineButton = host.querySelector('[data-doc-action="outline"]');
  closeButton = host.querySelector('[data-doc-action="close"]');

  outlineButton?.addEventListener('click', () => {
    outlineVisible = !outlineVisible;
    panel?.classList.toggle('is-outline-hidden', !outlineVisible);
    refreshDocViewLabels();
  });
  closeButton?.addEventListener('click', closeDocView);

  // 大纲点击 → 滚到那节。scroll-margin-top 在 CSS 里给，这样标题不会顶在容器上沿。
  outlineListEl?.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-doc-target]');
    if (!button) return;
    const target = headings.find((entry) => entry.id === button.dataset.docTarget);
    target?.el.scrollIntoView({ block: 'start' });
  });

  // 滚动时高亮当前所在小节。rAF 合帧：长文档一次滚动能触发几十次 scroll 事件。
  bodyEl?.addEventListener('scroll', () => {
    if (scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      syncActiveHeading();
    });
  });

  // 文档里的文件路径：与检查器预览同一条分流，不是另开一套。
  docEl?.addEventListener('click', (event) => {
    const link = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-file-path]');
    if (!link) return;
    event.preventDefault();
    need().openFilePath(link.dataset.filePath ?? '', link.dataset.fileKind);
  });

  refreshDocViewLabels();
}

/** 文案跟随语言：大纲标题、两个按钮的 title/aria 都要重刷（它们不是 data-i18n 静态标记）。 */
export function refreshDocViewLabels(): void {
  if (!api || !panel) return;
  const t = need().t;
  if (outlineHeadEl) outlineHeadEl.textContent = t('doc.outline');
  if (outlineButton) {
    const label = outlineVisible ? t('doc.hideOutline') : t('doc.showOutline');
    outlineButton.title = label;
    outlineButton.setAttribute('aria-label', label);
    outlineButton.setAttribute('aria-expanded', String(outlineVisible));
    outlineButton.innerHTML = outlineIcon(outlineVisible);
  }
  if (closeButton) {
    closeButton.title = t('common.close');
    closeButton.setAttribute('aria-label', t('common.close'));
    closeButton.innerHTML = closeIcon();
  }
}

/* 图标全内联在模块里，而不是往 icons.ts 加条目：
 * 大纲按钮是「有状态」的（开/关各一个形状），icons.ts 那套是静态名字表。 */
const DOC_MARK = '<svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="icon"><path d="M5 3h7l3 3v11H5z"/><path d="M12 3v3h3"/></svg>';

function outlineIcon(visible: boolean): string {
  const attrs = 'viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="icon"';
  const lines = '<path d="M8 5h8M8 10h8M8 15h8"/><path d="M4 5h.01M4 10h.01M4 15h.01"/>';
  return visible
    ? `<svg ${attrs}>${lines}<rect x="1.5" y="2.5" width="17" height="15" rx="2" opacity=".38"/></svg>`
    : `<svg ${attrs}>${lines}</svg>`;
}

function closeIcon(): string {
  return '<svg viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" class="icon"><path d="M5 5l10 10M15 5L5 15"/></svg>';
}

/** 截断横幅里报文件大小。与 renderer.ts 的同名逻辑一致，但那个是模块私有，不跨模块导出。 */
function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !isDocViewOpen()) return;
  event.preventDefault();
  closeDocView();
}

/** 打开（或换一份）文档。同一文件重复打开会被调用方拦掉，这里不做去重。 */
export async function openDocView(file: string): Promise<void> {
  if (!panel || !api || !docEl || !titleEl || !bodyEl) return;
  const read = await need().readFile(file);
  currentFile = file;
  titleEl.textContent = file;
  titleEl.title = file;

  // 读不了：正文位置只放一句说明，不要把错误文案当 markdown 排出来。
  if (read.error) {
    docEl.innerHTML = `<p class="inspector-empty"></p>`;
    (docEl.firstElementChild as HTMLElement).textContent = read.error;
    headings = [];
    outlineButtons.clear();
    if (outlineListEl) outlineListEl.innerHTML = '';
    bodyEl.scrollTop = 0;
    panel.classList.remove('hidden');
    panel.classList.toggle('is-outline-hidden', !outlineVisible);
    document.addEventListener('keydown', onKeyDown);
    return;
  }
  const raw = read.content ?? '';

  docEl.innerHTML = renderMarkdown(raw);
  docEl.dataset.path = file;
  docEl.dataset.pathBase = need().baseRoot();
  docEl.dataset.pathKind = 'file';
  // 截断横幅必须排在最前：主进程只给头部 20 万字符，不说清楚用户会把「读到一半没了」
  // 当成文档本身就这么短（或者以为渲染坏了）。
  if (read.truncated) {
    const note = document.createElement('p');
    note.className = 'inspector-truncated';
    note.textContent = need().t('inspector.truncated', {
      shown: String(raw.length),
      size: formatByteSize(read.size ?? raw.length),
    });
    docEl.prepend(note);
  }

  // 相对路径图片走受限 IPC，不能让 file:// 把它们解析成应用安装目录。
  void loadDocumentImages(docEl, file, need().readImage);
  // 代码块的复制交互与正文共用同一个实现。
  enhanceCodeBlocks(docEl);
  linkifyFilePaths(docEl);
  // 阅读视图里更该出图：这是「用 mocode 读 md」的主场景。
  renderMermaidBlocks(docEl);
  buildOutline();

  bodyEl.scrollTop = 0;
  panel.classList.remove('hidden');
  panel.classList.toggle('is-outline-hidden', !outlineVisible);
  document.addEventListener('keydown', onKeyDown);
  syncActiveHeading();
}

/** 关闭并释放正文：长文档的 DOM 留着没有意义，但面板壳必须留着（下次打开才不复位）。 */
export function closeDocView(): void {
  if (!panel) return;
  panel.classList.add('hidden');
  if (docEl) docEl.innerHTML = '';
  headings = [];
  outlineButtons.clear();
  if (outlineListEl) outlineListEl.innerHTML = '';
  currentFile = null;
  document.removeEventListener('keydown', onKeyDown);
}

/**
 * 从渲染后的正文收集标题 → 注入锚点 → 生成大纲。
 *
 * 锚点 id 用序号而不是标题文本：中文标题做 slug 会得到一长串百分号编码，
 * 且同一文档里重复标题很常见（「小结」），按文本命名必然撞车。
 */
function buildOutline(): void {
  headings = [];
  outlineButtons.clear();
  if (!docEl || !outlineListEl) return;

  const nodes = Array.from(docEl.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'));
  const frag = document.createDocumentFragment();

  nodes.forEach((el, index) => {
    const level = Number(el.tagName.slice(1));
    const text = (el.textContent ?? '').trim();
    if (!text) return;
    const id = `docsec-${index}`;
    el.id = id;
    const entry: HeadingEntry = { id, level, text, el };
    headings.push(entry);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'doc-outline-item';
    button.dataset.docTarget = id;
    button.dataset.level = String(level);
    button.textContent = text;
    button.title = text;
    outlineButtons.set(id, button);
    frag.append(button);
  });

  outlineListEl.innerHTML = '';
  if (!headings.length) {
    const empty = document.createElement('p');
    empty.className = 'doc-outline-empty';
    empty.textContent = need().t('doc.noHeadings');
    outlineListEl.append(empty);
    return;
  }
  outlineListEl.append(frag);
}

/** 当前读到哪一节：取「已经滚过阅读标题线」的最后一个标题。 */
function syncActiveHeading(): void {
  if (!bodyEl || !headings.length) return;
  const line = bodyEl.getBoundingClientRect().top + 64;
  let active: HeadingEntry | undefined;
  for (const heading of headings) {
    if (heading.el.getBoundingClientRect().top <= line) active = heading;
    else break;
  }
  // 滚到底时最后一节永远够不到标题线：把最后一条标成当前，否则大纲会一直停在倒数第二节。
  if (bodyEl.scrollTop + bodyEl.clientHeight >= bodyEl.scrollHeight - 4) {
    active = headings[headings.length - 1];
  }
  outlineButtons.forEach((button) => button.classList.remove('is-current'));
  if (active) outlineButtons.get(active.id)?.classList.add('is-current');
}
