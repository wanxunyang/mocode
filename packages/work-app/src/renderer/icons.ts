/**
 * 整套 UI 图标 —— 1.75px 描边、20x20 viewBox、currentColor、stroke-linecap=round。
 * 在 index.html / renderer.ts 里通过 data-icon="<name>" 占位,
 * renderer init 时调用 mountIcons() 把 SVG 字符串注入。
 * 加新图标只需在 ICONS 里加一项即可。
 *
 * 描边从 1.5 提到 1.75:图标实际渲染尺寸只有 16px(20 viewBox 缩到 16),
 * 1.5/20×16 = 1.2px 实线太虚、凑在一起就显得毛糙;1.75 → 1.4px 才压得住界面重量。
 */

const SVG_ATTRS = 'viewBox="0 0 20 20" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"';

export const ICONS: Record<string, string> = {
  // 设置：侧栏底部那行用它。
  // 8 齿齿轮，齿顶 r=8.05、齿根 r=6.15，与其它 UI 图标同一档描边重量；
  // 外圈用闭合 path 而不是多个 rect，圆角接头才连得起来。
  'gear': `<svg ${SVG_ATTRS}><path d="M8.77 3.97L8.99 2.01L11.01 2.01L11.23 3.97L13.39 4.87L14.93 3.64L16.36 5.07L15.13 6.61L16.03 8.77L17.99 8.99L17.99 11.01L16.03 11.23L15.13 13.39L16.36 14.93L14.93 16.36L13.39 15.13L11.23 16.03L11.01 17.99L8.99 17.99L8.77 16.03L6.61 15.13L5.07 16.36L3.64 14.93L4.87 13.39L3.97 11.23L2.01 11.01L2.01 8.99L3.97 8.77L4.87 6.61L3.64 5.07L5.07 3.64L6.61 4.87Z"/><circle cx="10" cy="10" r="2.5"/></svg>`,

  // 导航 / sidebar
  'store': `<svg ${SVG_ATTRS}><path d="M3 8l2-5h10l2 5M3 8q1.75 3 3.5 0 1.75 3 3.5 0 1.75 3 3.5 0 1.75 3 3.5 0M4 10v6h12v-6M8 16v-4h4v4"/></svg>`,
  'plug': `<svg ${SVG_ATTRS}><path d="M7 3v4m6-4v4M5 7h10v2a5 5 0 0 1-10 0zM10 14v3"/></svg>`,
  'brain': `<svg ${SVG_ATTRS}><path stroke-width="1.6" d="M10 4.5C9.8 1.8 5.5 1.8 5 5 2.8 5.2 2 7.7 3.1 9.4 1.4 11.2 2.3 14.6 4.5 15 4.7 18.3 8.8 18.7 10 16.1 11.2 18.7 15.3 18.3 15.5 15 17.7 14.6 18.6 11.2 16.9 9.4 18 7.7 17.2 5.2 15 5 14.5 1.8 10.2 1.8 10 4.5ZM10 4.5v11.6M3.1 9.4q2.2.5 2.8-1.6M16.9 9.4q-2.2.5-2.8-1.6M4.5 15q.2-2 2.2-2.3M15.5 15q-.2-2-2.2-2.3"/></svg>`,
  'circle-plus': `<svg ${SVG_ATTRS}><circle cx="10" cy="10" r="6.5"/><path d="M10 7v6M7 10h6"/></svg>`,
  // 定时任务：表盘 + 时针分针。指到 10:10（钟表广告位）比整点更像「时间」而非进度圈。
  'clock': `<svg ${SVG_ATTRS}><circle cx="10" cy="10" r="6.6"/><path d="M10 6.2V10l2.6 1.6"/></svg>`,
  'folder': `<svg ${SVG_ATTRS}><path d="M2.5 6.8a1 1 0 0 1 1-1h4l1.5 1.5h7.5a1 1 0 0 1 1 1V14a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1V6.8z"/></svg>`,
  'folder-open': `<svg ${SVG_ATTRS}><path d="M2.5 6.8a1 1 0 0 1 1-1h4l1.5 1.5h7.5a1 1 0 0 1 1 1V14a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1V6.8z"/><path d="M2 8h16"/></svg>`,
  'plus': `<svg ${SVG_ATTRS}><path d="M10 4v12M4 10h12"/></svg>`,
  'minus': `<svg ${SVG_ATTRS}><path d="M4 10h12"/></svg>`,
  'close': `<svg ${SVG_ATTRS}><path d="M5 5l10 10M15 5L5 15"/></svg>`,
  'arrow-left': `<svg ${SVG_ATTRS}><path d="M13.5 4.5L8 10l5.5 5.5"/><path d="M8 10h8.5"/></svg>`,
  'more': `<svg ${SVG_ATTRS}><circle cx="5.5" cy="10" r="1"/><circle cx="10" cy="10" r="1"/><circle cx="14.5" cy="10" r="1"/></svg>`,

  // 顶栏
  'search': `<svg ${SVG_ATTRS}><circle cx="9" cy="9" r="5"/><path d="M13 13l4 4"/></svg>`,
  'moon': `<svg ${SVG_ATTRS}><path d="M16 11.5A6 6 0 1 1 8.5 4a5 5 0 0 0 7.5 7.5z"/></svg>`,
  'sun': `<svg ${SVG_ATTRS}><circle cx="10" cy="10" r="3.5"/><path d="M10 2v2M10 16v2M2 10h2M16 10h2M4.2 4.2l1.4 1.4M14.4 14.4l1.4 1.4M4.2 15.8l1.4-1.4M14.4 5.6l1.4-1.4"/></svg>`,
  // 收起 / 展开侧栏:圆角矩形 + 右侧一道竖线(代表侧栏)。
  'panel-right': `<svg ${SVG_ATTRS}><rect x="3" y="3" width="14" height="14" rx="2"/><line x1="13" y1="3" x2="13" y2="17"/></svg>`,

  // workspace actions
  'layout': `<svg ${SVG_ATTRS}><rect x="3" y="3" width="14" height="14" rx="1.5"/><path d="M3 8h14M8 8v9"/></svg>`,
  'files': `<svg ${SVG_ATTRS}><path d="M5 3h7l3 3v11H5z"/><path d="M12 3v3h3"/></svg>`,
  'grid': `<svg ${SVG_ATTRS}><rect x="3" y="3" width="5" height="5" rx="1"/><rect x="12" y="3" width="5" height="5" rx="1"/><rect x="3" y="12" width="5" height="5" rx="1"/><rect x="12" y="12" width="5" height="5" rx="1"/></svg>`,
  // 改动：一张纸上叠 +/− 两道横线，与「文件」区分开（不是同一张纸）。
  'changes': `<svg ${SVG_ATTRS}><path d="M5 3h7l3 3v11H5z"/><path d="M12 3v3h3"/><path d="M7 11h3"/><path d="M8.5 9.5v3"/><path d="M11.5 14h3"/></svg>`,
  // 检查：清单 + 对勾，语义是「该验哪些」而不是「已经验过」。
  'checks': `<svg ${SVG_ATTRS}><path d="M4 5.5l1.5 1.5L8 4.5"/><path d="M4 11l1.5 1.5L8 10"/><path d="M4 16.5l1.5 1.5L8 15.5"/><path d="M11 6h5M11 11.5h5M11 17h5"/></svg>`,

  // composer
  'paper-airplane': `<svg ${SVG_ATTRS}><path fill="currentColor" stroke="none" d="M10 2.5 16.5 17 10 14 3.5 17Z"/></svg>`,
  'square': `<svg viewBox="0 0 20 20" fill="currentColor" stroke="none"><rect x="6" y="6" width="8" height="8" rx="1"/></svg>`,
  'shield': `<svg ${SVG_ATTRS}><path d="M10 2.5l6 2.4v4.5c0 3.6-2.2 6.2-6 8.1-3.8-1.9-6-4.5-6-8.1V4.9z"/><path d="M7.3 10l1.8 1.8 3.8-3.9"/></svg>`,
  'bolt': `<svg ${SVG_ATTRS}><path d="M11 2.5 4 11h5l-1 6.5 8-9h-5z"/></svg>`,
  'mic': `<svg ${SVG_ATTRS}><rect x="7" y="2.5" width="6" height="10" rx="3"/><path d="M4.5 10a5.5 5.5 0 0 0 11 0"/><path d="M10 15.5V18"/></svg>`,
  'sparkles': `<svg ${SVG_ATTRS}><path d="M10 3l1.5 3.8L15 8.5l-3.5 1.7L10 14l-1.5-3.8L5 8.5l3.5-1.7z"/><path d="M15 13.5l.7 1.5L17 15.5l-1.3.6L15 17.5l-.7-1.4L13 15.5l1.3-.6z"/></svg>`,
  'layers-compress': `<svg ${SVG_ATTRS}><path d="M10 2v5M7 4l3 3 3-3M3 10h14M10 18v-5m-3 3 3-3 3 3"/></svg>`,
  // 两个 chevron 的墨量按 0.25×0.5 定(原先是 0.20×0.40:20px 盒里只有 4×8 的笔画,
  // 与 terminal/files 图标同排时明显偏小;14px 盒里更只剩 2.8×5.6)。
  // 仍是 20 viewBox + 居中,只把笔画本身放大 1.25 倍。
  'chevron-down': `<svg ${SVG_ATTRS}><path d="M5 7.5l5 5 5-5"/></svg>`,
  'chevron-right': `<svg ${SVG_ATTRS}><path d="M7.5 5l5 5-5 5"/></svg>`,
  'keyboard': `<svg ${SVG_ATTRS}><rect x="3" y="6" width="14" height="8" rx="1.5"/><path d="M5 8h1.5M8 8h1.5M11 8h1.5M14 8h1.5M5 11h1.5M8 11h1.5M11 11h1.5M14 11h1.5M6.5 9.5h1M9.5 9.5h1M12.5 9.5h1"/></svg>`,
  'image': `<svg ${SVG_ATTRS}><rect x="3" y="4" width="14" height="12" rx="1.5"/><circle cx="8" cy="9" r="1.5"/><path d="M3 14l4-4 4 4 3-3 3 3"/></svg>`,
  'x-circle': `<svg ${SVG_ATTRS}><circle cx="10" cy="10" r="6.5"/><path d="M7.5 7.5l5 5M12.5 7.5l-5 5"/></svg>`,

  // composer context
  'home': `<svg ${SVG_ATTRS}><path d="M3 9l7-5 7 5v8a1 1 0 0 1-1 1h-4v-5H8v5H4a1 1 0 0 1-1-1V9z"/></svg>`,
  'branch': `<svg ${SVG_ATTRS}><circle cx="6" cy="4" r="1.5"/><circle cx="6" cy="16" r="1.5"/><circle cx="14" cy="9" r="1.5"/><path d="M6 5.5v9"/><path d="M14 10.5V8a3 3 0 0 0-3-3H7.5"/></svg>`,
  // 历史：三个节点 + 一条竖直连线，读起来是「提交时间线」而不是时钟/回退。
  'history': `<svg ${SVG_ATTRS}><circle cx="5" cy="5" r="1.5"/><circle cx="5" cy="10" r="1.5"/><circle cx="5" cy="15" r="1.5"/><path d="M5 6.5v2M5 11.5v2"/><path d="M7.5 5H15M7.5 10H15M7.5 15H12"/></svg>`,
  'globe': `<svg ${SVG_ATTRS}><circle cx="10" cy="10" r="6.5"/><path d="M3.5 10h13M10 3.5a9 9 0 0 1 0 13M10 3.5a9 9 0 0 0 0 13"/></svg>`,
  // 手机接入：竖屏机身 + 听筒条。刻意不画信号格，避免与「网络连接」图标混淆。
  'smartphone': `<svg ${SVG_ATTRS}><rect x="5.5" y="2.5" width="9" height="15" rx="1.8"/><path d="M8.6 5h2.8"/><path d="M9 15.2h2"/></svg>`,

  // 消息头像
  'user': `<svg ${SVG_ATTRS}><circle cx="10" cy="7" r="3"/><path d="M3.5 17a6.5 6.5 0 0 1 13 0"/></svg>`,
  'spark-bot': `<svg ${SVG_ATTRS}><rect x="4" y="7" width="12" height="9" rx="2"/><path d="M10 4v3M7.5 4h5\"/><circle cx="8" cy="11.5" r="0.8" fill="currentColor"/><circle cx="12" cy="11.5" r="0.8" fill="currentColor"/><path d=\"M8.5 14.5h3\"/></svg>`,

  // 任务状态 / 通用
  'dot-running': `<svg viewBox="0 0 20 20" fill="currentColor" stroke="none"><circle cx="10" cy="10" r="3"/></svg>`,
  'loader': `<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M10 2a8 8 0 0 1 8 8" opacity=".9"/><path d="M18 10a8 8 0 0 1-8 8" opacity=".5"/><path d="M10 18a8 8 0 0 1-8-8" opacity=".25"/></svg>`,

  // 消息操作
  'copy': `<svg ${SVG_ATTRS}><rect x="7" y="3" width="10" height="10" rx="1.5"/><path d="M13 17H5a1.5 1.5 0 0 1-1.5-1.5V6"/></svg>`,
  'regen': `<svg ${SVG_ATTRS}><path d="M4 10a6 6 0 0 1 10-4.5L16 7"/><path d="M16 3v4h-4"/><path d="M16 10a6 6 0 0 1-10 4.5L4 13"/><path d="M4 17v-4h4"/></svg>`,
  // 逆时针箭头(回退到过去):用户消息右下角的「回滚」用它 —— 只回滚对话,不还原磁盘文件。
  'rollback': `<svg ${SVG_ATTRS}><path d="M2.6 12.4A7.6 7.6 0 1 0 4.4 4.6L1.4 8.2"/><path d="M1.4 3.6v4.6h6"/></svg>`,
  'edit': `<svg ${SVG_ATTRS}><path d="M13 3l4 4-9 9H4v-4l9-9z"/><path d="M11 5l4 4"/></svg>`,
  'trash': `<svg ${SVG_ATTRS}><path d="M4 6h12M8 6V4h4v2M6 6l1 11h6l1-11"/></svg>`,
  'check': `<svg ${SVG_ATTRS}><path d="M4 10l4 4 8-8"/></svg>`,
  'warn': `<svg ${SVG_ATTRS}><path d="M10 3l8 14H2L10 3z"/><path d="M10 9v4M10 15.5v.5"/></svg>`,
  'info': `<svg ${SVG_ATTRS}><circle cx="10" cy="10" r="6.5"/><path d="M10 9v4M10 6.5v.5"/></svg>`,
  'fail': `<svg ${SVG_ATTRS}><circle cx="10" cy="10" r="6.5"/><path d="M7 7l6 6M13 7l-6 6"/></svg>`,

  // 空状态 idea-mark 备用装饰
  'arrow-up': `<svg ${SVG_ATTRS}><path d="M10 16V4M5 9l5-5 5 5"/></svg>`,
  'arrow-down': `<svg ${SVG_ATTRS}><path d="M10 4v12M5 11l5 5 5-5"/></svg>`,
  'panel-left': `<svg ${SVG_ATTRS}><rect x="2" y="2" width="16" height="16" rx="2"/><path d="M8 2v16"/></svg>`,
  'panel-left-close': `<svg ${SVG_ATTRS}><rect x="2" y="2" width="16" height="16" rx="2"/><path d="M8 2v16M14 8l-3 3 3 3"/></svg>`,
  'panel-left-open': `<svg ${SVG_ATTRS}><rect x="2" y="2" width="16" height="16" rx="2"/><path d="M8 2v16M12 8l3 3-3 3"/></svg>`,
  'panel-right-close': `<svg ${SVG_ATTRS}><g stroke-width="1.6"><rect x="1.5" y="3" width="17" height="14" rx="2"/><path d="M13 3.5v13M6 7l3 3-3 3"/></g></svg>`,
  'panel-right-open': `<svg ${SVG_ATTRS}><g stroke-width="1.6"><rect x="1.5" y="3" width="17" height="14" rx="2"/><path d="M13 3.5v13M9 7l-3 3 3 3"/></g></svg>`,

  // 文档全屏阅读入口：四角外扩箭头（「放大到全屏」而不是「新开窗口」）
  'maximize': `<svg ${SVG_ATTRS}><path d="M7.5 3H3v4.5"/><path d="M12.5 3H17v4.5"/><path d="M7.5 17H3v-4.5"/><path d="M12.5 17H17v-4.5"/></svg>`,

  // 工具行(tool-entry)专用
  'terminal': `<svg ${SVG_ATTRS}><rect x="2.5" y="3.5" width="15" height="13" rx="2"/><path d="M6 8l2.5 2.5L6 13"/><path d="M10.5 13H14"/></svg>`,
  'wrench': `<svg ${SVG_ATTRS}><path d="M13.5 6.5a3.5 3.5 0 0 0-4.6 4.6L4 15.9 6.1 18l4.8-4.9a3.5 3.5 0 0 0 4.6-4.6l-2.6 2.6-2.4-2.4 2.6-2.6z"/></svg>`,
  // 邮件通知设置
  'mail': `<svg ${SVG_ATTRS}><rect x="2.5" y="4.5" width="15" height="11" rx="2"/><path d="M3 6l7 5 7-5"/></svg>`,
};

/**
 * 把 SVG 字符串解析成一个独立的 svg 元素。
 * 用 Range.createContextualFragment 而不是 innerHTML,
 * 因为 svg 元素设置 innerHTML 时,内嵌的 `<svg>` 标签会被当 SVG 子元素忽略(viewBox 丢失,导致残缺)。
 * 而 createContextualFragment 会正确把外层 `<svg>` 解析为新元素。
 */
function parseSvg(svgString: string): Element | null {
  const range = document.createRange();
  range.selectNodeContents(document.body);
  const frag = range.createContextualFragment(svgString);
  return frag.firstElementChild;
}

/** 把 target 替换为 name 对应的全新 svg 元素。会保留 target 自身的 class。 */
export function setIcon(target: HTMLElement, name: string): void {
  const svgString = ICONS[name];
  if (!svgString) return;
  const svg = parseSvg(svgString);
  if (!svg) return;
  // 只继承 class(其它属性 id/title 在 svg 元素上没意义,新 svg 字符串里没有 class)
  const cls = target.getAttribute('class');
  if (cls) svg.setAttribute('class', cls);
  // 一律整体替换 —— click 用事件代理,button 被销毁不影响
  target.replaceWith(svg);
}

/**
 * 把 root 里所有 [data-icon] 占位元素替换为对应 SVG。
 * 占位写法: <span data-icon="search"></span> 或 <svg data-icon="x"></svg>
 *
 * ⚠ **不要把 data-icon 写在 <button> 上**。这里是把整个元素 replaceWith 成 svg（setIcon），
 * 只继承 class —— 写在按钮上等于把按钮整颗换成一张图标：id、文字、type 全没了。
 * 之后任何 `$('#该按钮')` 都会拿到 null，紧跟的 addEventListener 抛 TypeError 并中断
 * 调用方函数余下的全部接线。previewFile 曾因此出现「点 md 文件面板卡死、按钮全哑」。
 * 需要图标 + 文字的按钮，把占位放进按钮内部：
 *   <button id="x"><svg class="icon" data-icon="folder-open"></svg>文字</button>
 */
export function mountIcons(root: ParentNode = document.body): void {
  root.querySelectorAll<HTMLElement>('[data-icon]').forEach((el) => {
    if (el.dataset.iconMounted) return;
    const name = el.dataset.icon;
    if (!name) return;
    setIcon(el, name);
    el.dataset.iconMounted = '1';
  });
}

export function icon(name: string): string {
  const svg = ICONS[name] ?? '';
  // innerHTML 注入的 SVG 没有占位元素可继承 class,必须自带 .icon,
  // 否则所有 `.xxx .icon { width/height }` 的尺寸规则都命中不了 ——
  // SVG 会按 width=20/height=20 属性原尺寸溢出容器,这就是设置页/消息操作
  // 图标错位、顶到文字上的根因。
  return svg ? svg.replace('<svg ', '<svg class="icon" ') : '';
}
