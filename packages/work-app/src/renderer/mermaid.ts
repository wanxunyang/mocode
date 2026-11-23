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
    fontFamily: 'inherit',
  });
  initializedTheme = theme;
}

function fail(el: HTMLElement, message: string): void {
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

async function paint(blocks: HTMLElement[]): Promise<void> {
  const api = await loadMermaid();
  if (!api) {
    for (const el of blocks) fail(el, t('md.mermaidUnavailable'));
    return;
  }
  ensureInit(api);
  for (const el of blocks) {
    const source = el.querySelector('.md-mermaid-source')?.textContent ?? '';
    if (!source.trim()) continue;
    el.dataset.mermaidState = 'rendering';
    try {
      const { svg } = await api.render(`mmd_${++seq}`, source);
      // 源码 `<pre>` 必须留着：主题切换后要按新 theme 重画，图是从这段文本来的。
      // 画成功时靠 CSS（[data-mermaid-state="rendered"]）把它藏起来。
      el.querySelector('.md-mermaid-svg')?.remove();
      el.insertAdjacentHTML('afterbegin', `<div class="md-mermaid-svg">${svg}</div>`);
      el.querySelector('.md-mermaid-error')?.remove();
      el.dataset.mermaidState = 'rendered';
      el.dataset.mermaidTheme = currentTheme();
    } catch (error) {
      // mermaid 的报错文案是英文且带语法位置，原样附在本地化前缀后面比吞掉有用得多。
      fail(el, error instanceof Error ? error.message : String(error));
    }
  }
}

/** 深浅主题切换后调用：把已画的块标记为待重画，并按当前主题重画一遍。 */
export function refreshMermaidTheme(): void {
  const stale = Array.from(document.querySelectorAll<HTMLElement>('.md-mermaid[data-mermaid-state="rendered"]'))
    .filter((el) => el.dataset.mermaidTheme !== currentTheme());
  if (!stale.length) return;
  for (const el of stale) el.dataset.mermaidState = 'pending';
  void paint(stale);
}