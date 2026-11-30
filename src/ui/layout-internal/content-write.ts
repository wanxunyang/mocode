// L3 内容写入:续写位状态机 / markdown 流式段 / banner / 欢迎块 / resize 重排。
// 从 layout-internal/core.ts 按依赖分层拆出;可变运行态集中在 ./state.ts。

import { stdout } from 'node:process';
import { charWidth, truncateAnsi, ansiDisplayWidth, remapWrappedPoint, stripAnsi } from '../render.js';
import { ui } from '../theme.js';
import { UserMessageView } from '../user-message.js';
import * as content from '../content.js';
import { reset as resetBatches, shiftBatchesAfter, shiftBatchesForReflow } from '../batch.js';
import { renderMarkdownWithMeta } from '../markdown.js';
import { state } from './state.js';
import { isStdoutMuted } from '../output-sink.js';
import { esc, cup, getGeo, getEffectiveContentBottom, setRegion, runningCaretPos } from './screen.js';
import { viewportAbsStart, repaintViewport } from './scroll.js';

// ── 流式 markdown 渲染节流(2026-10-05)──
// 背景:原实现每收到一个 onText chunk 就把**累积的整个 mdBuf** 重渲一遍(渲成自洽 ANSI 行
// 替换缓冲段 + repaintViewport 全画)。这是 O(n²):实测一次 5879 字符的回复被切成~1960 个
// chunk,累计扫描 5.5MB、纯 CPU ~900ms,且全程同步阻塞事件循环(TUI 的 spinner/输入都跟着卡)。
// renderMarkdown 内有 LRU memo(key = 完整 text),但流式下每次 text 都是新串 → 必然 miss。
// 分块归因实测:单次 render 仅 0.05ms 量级,带 lang 的代码块最贵(0.097ms),无 lang 近乎免费。
// → 结论是「贵在次数,不在单次」,故按时间/内容节流降次数,而不是优化单次渲染。

/**
 * 两次渲染的最小间隔(ms)。
 *
 * 取 32ms(~30fps)而非 16ms:终端正文流式本来肉眼无法分辨更高帧率,32ms 把渲染次数压到
 * 1/20 左右的量级而观感无差异。低于此值收益边际递减(受 pty 写吞吐约束),高于此值
 * 长文本回复会有肉眼可见的「一段一段蹦」感。
 */
const MD_RENDER_INTERVAL_MS = 32;

/**
 * 两次渲染的最小字符增量(**仅用于防饿死**,不是常规触发路径)。
 *
 * 后端可能一次性吐出一个大 chunk(如整段代码 / 工具参数),此时距上次渲染可能才过去
 * 1~2ms,纯按时间判定会把它推迟到下个间隔才上屏。攒够这么多字符就立刻渲,保证
 * 「有实质进展就尽快上屏」,同时仍拦住小碎 chunk 的逐个重渲。
 *
 * **取值的关键**:必须**远大于**「一个节流间隔内正常 chunk 的累积量」,否则它会抢在
 * 时间节流前面触发,节流退化成「每 N 个 chunk 渲一次」—— 时间维度失效。
 * 高速后端(约 5ms/chunk、1~2 token ≈ 5 字符)在一个 32ms 间隔内约累积 30 字符,
 * 取 512 留出 17 倍余量:突发大段能快速上屏,正常流里则几乎只由时间节流驱动。
 */
const MD_RENDER_BURST_CHARS = 512;

/**
 * 节流判定(纯函数,导出供单测 —— TUI 渲染路径本身需要真 TTY,无法在测试里驱动)。
 *
 * @param elapsedNow距上次渲染的毫秒数
 * @param pendingChars 本次 chunk 累积后、尚未渲染的字符数
 * @returns true=本次就渲染;false=只累积并挂补渲定时器
 */
export function shouldRenderMdSegment(elapsedNow: number, pendingChars: number): boolean {
  return elapsedNow >= MD_RENDER_INTERVAL_MS || pendingChars >= MD_RENDER_BURST_CHARS;
}

/**
 * 内容区正文写:CUP 到续写位 + 写出 + 按字符宽度/折行更新续写位 + 同步入 content 缓冲(供滚动回看)。
 * 滚动区域内写满自动在区域内滚动,底栏在区域外不被顶。非 TTY / 未激活:直接 stdout.write(内联退化)。
 *
 * 逐字符分类(按码点取字符,SGR 序列整段识别):SGR 码 → 0 宽跟踪 + content.feedSgr;其他 CSI/OSC → 跳过
 * (callers 理论上不传);\n / 折行 / tab 换行 → 行推进 + content.breakRow;可见字符 → charWidth 跟踪 +
 * content.feedChar。SGR 在终端 0 宽,故续写位只按可见字符推进(与终端实际光标一致)。
 */
export function contentWrite(s: string): void {
  if (!state.active || !ui.isTTY) {
    if (!isStdoutMuted()) stdout.write(s);
    return;
  }
  if (state.mdActive) commitMd(); // 非 md 写接续:先收尾 md 段(清 segMark,否则 setLines 会截到旧段)
  // 滚动回看时(scrollOffset>0)只喂缓冲 + 推进续写位,不物理写——否则新流式内容覆盖 viewport 历史行。
  // 回尾(scrollOffset===0)才物理写;写起点 = 当前续写位(loop 会推进续写位,故先捕获)。
  const g = getGeo();
  const cols = g.cols;
  const bottom = g.contentBottom;
  // resize 缩窄后，当前待写行可能已占满或超过新列宽。必须在捕获物理写起点前
  // 先提交该行并移到下一行；否则 CUP 会把 cols+1 钳到末列，下一字符覆盖旧行尾。
  if (state.contentCol > cols) {
    content.breakRow();
    state.contentRow = state.contentRow >= bottom ? bottom : state.contentRow + 1;
    state.contentCol = 1;
  }
  // resize 后 contentRow 可能过时(拖终端框):
  //  - 缩小:contentRow > 新 bottom → 钳到新 bottom
  //  - 放大:contentRow < 新 bottom 且回尾 → 推进到 min(committed+1, bottom)
  // committed+1 是合法「待写位」(所有行已 breakRow 提交、光标在新空行);用 committed 会把续写位拉回到
  // 最后一行 banner/content 上,首次 contentWrite 覆盖 banner(首条消息「插到 logo 下面」bug)。
  // 注意:不能用 totalRows()+1——breakRow 后 hasCurrent=true,totalRows 已含当前空行,再 +1 会多跳一行,
  // 导致 onDone 摘要行等写 \n 后的 contentWrite 入口多跳 1 行(2 空行 bug)。
  if (state.contentRow > bottom) state.contentRow = bottom;
  else if (state.scrollOffset === 0 && state.contentRow < bottom) {
    state.contentRow = Math.min(content.committedRows() + 1, bottom);
  }
  const startRow = state.contentRow;
  const startCol = state.contentCol;
  const advanceRow = (r: number): number => (r >= bottom ? bottom : r + 1); // 到底则滚动,续写位留底
  // 滚动回看冻结(仿 ink store.pushBlock 的 offset+=newLines):scrollOffset>0 时新内容只入缓冲,
  // 但缓冲增长后若 offset 不变,下次 scrollBy→repaintViewport 会取漂移窗口、把新内容画进历史视图
  // (「工具消息跳到上面覆盖」bug;滚回底又正常,因 buffer 正确)。故入缓冲前后算 totalRows 差,
  // offset += 差以冻住视图(窗口停原绝对行,无需 repaint;滚回底自显尾部新内容)。
  const scrolled = state.scrollOffset > 0;
  const totalBefore = scrolled ? content.totalRows() : 0;
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    // SGR 序列 \x1B[...m:0 宽 + 喂缓冲
    const sgr = /^\x1b\[[0-9;]*m/.exec(rest);
    if (sgr) {
      content.feedSgr(sgr[0]);
      i += sgr[0].length;
      continue;
    }
    // 其他 CSI / OSC 序列(兜底跳过,不喂缓冲——callers 不该传控制码)
    if (s[i] === '\x1b') {
      const csi = /^\x1b\[[0-9;]*[A-Za-z]/.exec(rest);
      if (csi) {
        i += csi[0].length;
        continue;
      }
      const osc = /^\x1b\][^\x07]*(\x07|\x1b\\)/.exec(rest);
      if (osc) {
        i += osc[0].length;
        continue;
      }
      i += 1;
      continue;
    }
    const cp = s.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    if (ch === '\n') {
      state.contentRow = advanceRow(state.contentRow);
      content.breakRow();
      state.contentCol = 1;
      i += ch.length;
      continue;
    }
    if (ch === '\r') {
      state.contentCol = 1;
      i += ch.length;
      continue;
    }
    if (ch === '\t') {
      const next = Math.floor((state.contentCol - 1) / 8) * 8 + 8 + 1;
      if (next > cols) {
        state.contentRow = advanceRow(state.contentRow);
        content.breakRow();
        state.contentCol = 1;
      } else state.contentCol = next;
      i += ch.length;
      continue;
    }
    const cw = charWidth(cp);
    if (cw === 0) {
      i += ch.length;
      continue; // 组合符 / 零宽:不推进
    }
    if (state.contentCol + cw - 1 > cols) {
      // 当前行放不下:折行
      state.contentRow = advanceRow(state.contentRow);
      content.breakRow();
      state.contentCol = 1;
    }
    state.contentCol += cw;
    content.feedChar(ch);
    i += ch.length;
  }
  // 跨调用 pending-wrap 提交:循环末若 contentCol>cols(末字符恰好落在最后一列,终端 pending-wrap),
  // 必须在此提交换行——否则下一 chunk 的 cup(startRow, cols+1) 被终端 clamp 到 col=cols 且 CUP 清除
  // pending,下一可打印字符会覆盖上一行末字符(「新输出插到上文中间」bug);paintLiveAtCursor 也会
  // cup 到 cols+1 并 \x1B[2K 擦掉整行。提交后模拟与终端都停在 (下一行,1)、无 pending,等价 ink 的
  // 「新输出永远在底」。代价:chunk 恰在末列结束且下一 chunk 以 \n 开头时多一个空行(cosmetic,远好于覆盖)。
  // 模拟归一化在物理写 guard 之外(滚动态也要保 buffer 自洽);物理补的 \n 在 guard 之内(滚动态/暂停态不物理写)。
  const pendingWrap = state.contentCol > cols;
  if (pendingWrap) {
    content.breakRow();
    state.contentRow = advanceRow(state.contentRow);
    state.contentCol = 1;
  }
  // 滚动回看冻结:新内容入缓冲后 offset += delta(contentWrite 只增故 ≥0;md 路径可负),钳到 [0, maxOff],
  // viewport 窗口停原绝对行(不漂移到新工具消息)。无需 repaint——窗口未变(屏仍显原历史)。
  if (scrolled) {
    const delta = content.totalRows() - totalBefore;
    if (delta !== 0) {
      const maxOff = Math.max(0, content.totalRows() - g.contentBottom);
      state.scrollOffset = Math.max(0, Math.min(state.scrollOffset + delta, maxOff));
    }
  }
  // 物理写(回尾 offset=0):cup 写起点 + s + (pending 时补 \n 提交换行)+ (运行态 cup 回输入框)。
  // 打字中不再暂停物理写——单次 write 结尾 cup 回 runningCaretPos(输入框),IME 锚定不动(跟踪每次 write
  // 最终位置);旧设计 isStreamingPaused 暂停写致流式卡顿,现单次写归位已无需暂停。
  // 覆盖层(composer)打开中:只喂缓冲不物理写,关闭后 repaintViewport 整幅还原。
  if (state.scrollOffset === 0 && !state.overlayActive) {
    let out = cup(startRow, startCol) + s;
    if (pendingWrap) out += '\n'; // 滚动区域底行触发 DECSTBM 上滚、中段 LF 下移到 (下一行,1)
    if (state.mode === 'running') {
      const p = runningCaretPos();
      out += cup(p.row, p.col);
    }
    stdout.write(out);
  }
}

/** 进入 markdown 流式段:标记段起点(layout 续写位 + content.beginSegment),清 accumulator。 */
function beginMdSegment(): void {
  state.segmentStartRow = state.contentRow;
  content.beginSegment();
  state.mdBuf = '';
  state.mdActive = true;
  state.mdLastRenderAt = 0;
  state.mdRenderedLen = 0;
}

/**
 * 提交 markdown 段:清 accumulator + content.commitSegment(后续非 md 写不再被 setLines 截断)。
 *
 * 必须先 flushMdSegment:commitSegment 会清 segMark,此后 setLines 不再截断到段头——若此时
 * mdBuf 还有未渲的 chunk,那部分内容将永远进不了缓冲(静默丢字)。故「收尾」语义在这里
 * 兑现:任何离开 md 段的路径都先把累积内容渲上屏。这也是节流的安全网:定时器只是兜底,
 * 真正的收尾由本函数保证。
 */
function commitMd(): void {
  if (!state.mdActive) return;
  flushMdSegment();
  state.mdActive = false;
  state.mdBuf = '';
  state.mdLastRenderAt = 0;
  state.mdRenderedLen = 0;
  content.commitSegment();
}

// ── Banner(启动横幅/模式切换横幅)固定顶部行 ──
// 与 contentWrite 的「续写式追加」不同:banner 自带模式行集合(MoCode logo + 信息行),
// 反复 writeBanner(同一启动会话内同一份 banner 反复画 — 启动后、换 model 后、刷新 snapshot 后)
// 应让 buffer 顶部始终是「最新的一份 banner」,而不是堆 5 份。
// rewriteBanner 在 banner 已建好时原地等长替换顶部 bannerH 行,viewport 自动从 rows[] 头读新版。
//
// bannerH = bannerLines(banner()) 的行数(目前 7:6 行 logo+info + 1 空行分隔)。如未来
// bannerString 变化,调用方需重调 writeBanner 重设 bannerH。

/**
 * 在 content 缓冲顶部建一份 banner;**首次**调用建好(bannerH = lines.length),**重复**调用
 * 等价 rewriteBanner(lines)(覆盖式刷新,供启动后再写 banner 也安全)。
 *
 * lines 必须与首次写入等长(否则 content.replaceHead 抛错)— 调用方应统一传 bannerLines(banner())。
 * 滚动回看冻结(scrollOffset+=delta / 改 offset 不变):行数不变 offset 不动 → 视图冻结,无须 repaint 风暴。
 * 仅当 scrollOffset === 0 时 repaintViewport 让新版 banner 立刻进 viewport 顶部。
 */
export function writeBanner(lines: string[]): void {
  if (state.bannerH === 0) {
    // 首次:buffer 通常空(启动最早时),用 setLines 灌入;若 buffer 非空(如 reseed)说明 banner
    // 已被前置写过,throw 阻止静默错位 — 调用方应先 reset banner 然后 writeBanner。
    if (state.mdActive) commitMd();
    const existed = content.totalRows();
    if (existed !== 0) {
      throw new Error(
        `writeBanner: 首次调用时 buffer 已有 ${existed} 行,需先 clearContent 再 writeBanner(否则会覆盖已有内容)`,
      );
    }
    content.setLines(lines);
    state.bannerH = lines.length;
    // 续写位推进到 banner 之后:clearContent 把 contentRow 归到 1,writeBanner 灌入 bannerH 行
    // 但不动 contentRow → 首次 contentWrite 会从屏行 1 写出(覆盖 banner)。这里同步修正,
    // 让首条用户消息从 banner 下方开始(与 buffer 尾部对齐)。仅首次走这条,后续 rewriteBanner 不动续写位。
    state.contentRow = Math.min(state.bannerH + 1, getGeo().contentBottom);
    state.contentCol = 1;
    if (state.scrollOffset === 0) repaintViewport();
    return;
  }
  // 后续:等价 rewriteBanner
  rewriteBanner(lines);
}

/**
 * 把 banner 顶部 bannerH 行**等长替换**为新行;banner 后的内容(对话历史)位置不动。
 * 行数与首次 writeBanner 不一致 → 抛错(避免 banner 区错位);如必须改,先清空 content 后再 writeBanner。
 * 滚动回看冻结:行数不变,offset 不动。等 scrollOffset 回到 0 时 viewport 自动显新版 banner。
 */
export function rewriteBanner(lines: string[]): void {
  if (state.bannerH === 0) {
    // 没建过 banner:等价首次 writeBanner(允许首次调用直接进 rewriteBanner 的别名入口)
    writeBanner(lines);
    return;
  }
  if (lines.length !== state.bannerH) {
    throw new Error(`rewriteBanner: 行数 ${lines.length} ≠ 已建 bannerH ${state.bannerH}(调用方需统一行数)`);
  }
  content.replaceHead(0, lines);
  if (state.scrollOffset === 0) repaintViewport();
}

/** 测试 / 调试用:当前 banner 占多少行;0 表示未启用。 */
export function bannerHeight(): number {
  return state.bannerH;
}

/** 本段已渲染进缓冲的 mdBuf 长度(节流的内容判定用;md 段外无意义故返回 0)。 */
function mdRenderedLen(): number {
  return state.mdActive ? state.mdRenderedLen : 0;
}

/**
 * 把当前 mdBuf 渲成自洽行并 replace 缓冲段 + 重画 viewport。
 *
 * 从 contentWriteMd 抽出的独立步骤:节流路径在「攒够间隔」和「收尾强制补渲」两条路上
 * 都要用到它。行为与原 contentWriteMd 渲染体逐行一致(滚动回看冻结、续写位推进、
 * running 态光标归位都在此),调用方只负责决定**何时**调。
 */
function renderMdSegment(): void {
  const g = getGeo();
  // 滚动回看冻结(同 contentWrite):scrollOffset>0 时 setLines 替换段会改缓冲行数,若 offset 不变,
  // 下次 scrollBy→repaintViewport 取漂移窗口、把流式正文画进历史视图。故 setLines 前后算 totalRows 差,
  // offset += delta(可负:setLines 重渲染可能缩行)冻住视图。md 段在尾,窗口在上方,冻结后不重叠。
  const scrolled = state.scrollOffset > 0;
  const totalBefore = scrolled ? content.totalRows() : 0;
  const { lines, codeBlocks } = renderMarkdownWithMeta(state.mdBuf, g.cols);
  content.setLines(lines, state.mdBuf, codeBlocks);
  state.mdRenderedLen = state.mdBuf.length;
  const segRows = lines.length;
  const available = g.contentBottom - state.segmentStartRow + 1;
  state.contentRow = segRows >= available ? g.contentBottom : state.segmentStartRow + segRows;
  state.contentCol = 1;
  if (scrolled) {
    const delta = content.totalRows() - totalBefore;
    if (delta !== 0) {
      const maxOff = Math.max(0, content.totalRows() - g.contentBottom);
      state.scrollOffset = Math.max(0, Math.min(state.scrollOffset + delta, maxOff));
    }
  }
  state.mdLastRenderAt = Date.now();
  if (state.scrollOffset === 0 && !state.overlayActive) {
    repaintViewport(); // 单次 write 结尾 cup 回 runningCaretPos(运行态),IME 锚输入框;打字中不再暂停
    if (state.mode === 'running') {
      const p = runningCaretPos();
      stdout.write(cup(p.row, p.col));
    }
  }
}

/**
 * 立即把mdBuf 渲进缓冲并重画,并撤销待补渲定时器。
 *
 * 所有「不能留待定时器补渲」的路径都必须走这里(收尾/ 换段 / resize / 清屏 / 退出):
 * 缓冲内容是后续一切布局计算(contentInsertAfter 的 segMark 平移、contentRow 续写位、
 * reflow 的 activeSegmentStart)的地基,留着未渲的 chunk 会让它们算错。
 *
 * 导出给 layout-internal/core 的 enterInputMode 用(轮末兜底补渲);core 只在 mdActive
 * 时调,其余调用方是本模块内的 commitMd / clearContent。
 */
export function flushMdSegment(): void {
  if (state.mdFlushTimer) {
    clearTimeout(state.mdFlushTimer);
    state.mdFlushTimer = null;
  }
  if (!state.mdActive) return;
  renderMdSegment();
}

/**
 * markdown 正文写(替代 contentWrite 用于 agent onText):累积 chunk 到 mdBuf,**按节流节奏**
 * 经 renderMarkdown 渲成自洽 ANSI 行,replace 缓冲段(content.setLines)+ repaintViewport 重画。
 * 非 TTY / 未激活:直接 stdout.write(与 contentWrite 一致,管道流式可见)。
 *
 * **节流(2026-10-05)**:每 chunk 重渲整个累积 mdBuf 是 O(n²)(实测 5879 字符回复 →
 * 1960 chunk → 累计扫描 5.5MB / ~900ms 纯 CPU),而 renderMarkdown 的 LRU memo 在流式下
 * 必然 miss。改为:距上次渲染不足 MD_RENDER_INTERVAL_MS 时只累积 chunk 并挂补渲定时器。
 *
 * 渲染时机由**时间**主导(唯一正常路径的触发条件),内容增益只在「时间未到但已攒了
 * 远超一帧正常量的字符」时放行:
 *  - elapsed ≥ MD_RENDER_INTERVAL_MS:正常节流(约 30fps)
 *  - 累积 ≥ MD_RENDER_BURST_CHARS:防单个超大 chunk 饿死。取 MD_RENDER_BURST_CHARS
 *    远大于「一个间隔内正常 chunk 的累积量」是重点 —— 否则它会退化成「每 N chunk 渲一次」,
 *    时间节流失效(实测取 64 时只降到 2x,因为高速流每 20ms 就攒够 64 字符)。
 *    高速后端(约 5ms/chunk)一个 32ms 间隔约累积 6~7 个 token(~25 字符),故取 512:
 *    既允许突发大段快速上屏,又不会在正常流里抢在时间节流前面触发。
 *
 * 续写位 = 段末下一行(段占 lines.length 行从 segmentStartRow 起);超可视区则滚动留 contentBottom。
 * 物理重画用 repaintViewport(全内容区,原子一次 write 无闪烁)— md 段是缓冲尾,viewport 显尾即显段。
 * 滚动回看(scrollOffset>0)只更新缓冲不物理写(回尾时显);打字中照常物理写——单次 write 结尾 cup 回输入框,IME 锚定不动。
 *
 * 收尾安全网:onToolCall / 轮末 / resize / 任何非 md 写都经 commitMd → flushMdSegment,
 * 补渲定时器到点也会渲染,故不存在「最后一段丢失」。见 beginMdSegment/commitMd 的定时器清理。
 */
export function contentWriteMd(s: string): void {
  if (!state.active || !ui.isTTY) {
    if (!isStdoutMuted()) stdout.write(s);
    return;
  }
  if (!state.mdActive) beginMdSegment();
  state.mdBuf += s;
  const now = Date.now();
  const elapsed = now - state.mdLastRenderAt;
  if (shouldRenderMdSegment(elapsed, state.mdBuf.length - mdRenderedLen())) {
    flushMdSegment();
    return;
  }
  // 尚未到渲染节奏:挂一个补渲定时器(若已有则不重复挂——同一段内始终只有一个)。
  // unref:该定时器不该让进程在退出时多留一帧;退出路径由 exitAltScreen 清理。
  if (!state.mdFlushTimer) {
    state.mdFlushTimer = setTimeout(() => {
      state.mdFlushTimer = null;
      if (state.active && state.mdActive) renderMdSegment();
    }, MD_RENDER_INTERVAL_MS - elapsed);
    state.mdFlushTimer.unref?.();
  }
}

/**
 * 把一段完整(非流式)assistant 文本渲染进独立 markdown 段(供 renderHistory /resume /
 * /rollback 回放)。与流式 contentWriteMd 的区别是一次完成 begin/set/commit，不累积 chunk；
 * 但同样保留原始 markdown source，因此窗口列宽变化后历史正文也能重新排版。
 */
export function contentWriteMdOnce(s: string): void {
  if (!state.active || !ui.isTTY) {
    if (!isStdoutMuted()) stdout.write(s);
    return;
  }
  if (state.mdActive) commitMd();
  const g = getGeo();
  content.beginSegment();
  const { lines, codeBlocks } = renderMarkdownWithMeta(s, g.cols);
  content.setLines(lines, s, codeBlocks);
  content.commitSegment();
  // setLines 直接提交了全部 markdown 物理行；补回一个未提交的空当前行，保证满屏时
  // 下一次 contentWrite 从正文下一行开始，而不是在 contentBottom 第 1 列覆盖正文末行。
  content.ensureCurrentRow();
  state.contentRow = Math.min(content.committedRows() + 1, g.contentBottom);
  state.contentCol = 1;
  if (state.scrollOffset === 0) repaintViewport();
}

/** 提交用户气泡并返回撤回时需要移除的行数，含此后追加的附件和分隔行。 */
export function contentWriteUserMessage(text: string, prompt: string, trailingBlank = true): () => number {
  if (!state.active || !ui.isTTY) {
    contentWrite(`${prompt}${text}${trailingBlank ? '\n\n' : '\n'}`);
    return () => 0;
  }
  if (state.mdActive) commitMd();
  const g = getGeo();
  const before = content.totalRows();
  const rowsToRewind = content.appendUserMessage(new UserMessageView(text, prompt), g.cols);
  if (trailingBlank) content.breakRow();
  const total = content.totalRows();
  if (state.scrollOffset > 0) {
    state.scrollOffset = Math.max(
      0,
      Math.min(state.scrollOffset + total - before, total - getEffectiveContentBottom()),
    );
  }
  syncContentCursor();
  if (state.scrollOffset === 0) repaintViewport();
  return rowsToRewind;
}

export function activateUserMessage(absLine: number): boolean {
  const activate = content.userMessageActionAt(absLine);
  if (!activate) return false;
  if (state.mdActive) flushMdSegment();
  const viewportStart = viewportAbsStart();
  const result = activate(getGeo().cols);
  if (!result) return false;
  const { change, paged } = result;
  shiftBatchesForReflow(change.start, change.oldCount, change.newCount);
  // 翻段时给顶部的历史消息横幅留一行，以免遮住新段的第一行。
  const start = paged ? Math.max(0, change.start - 1) : Math.min(viewportStart, change.start + change.newCount - 1);
  const height = getEffectiveContentBottom();
  const maxOffset = Math.max(0, content.totalRows() - height);
  state.scrollOffset = Math.max(0, maxOffset - start);
  state.selection = null;
  syncContentCursor();
  repaintViewport();
  return true;
}

/** 清空内容区(保留底栏):全屏清 + 重设区域 + 续写位归 (1,1) + 清缓冲 + 回尾。底栏由调用方随后重画。 */
export function clearContent(): void {
  if (!state.active) return;
  stdout.write('\x1B[1;1H\x1B[2J');
  setRegion(state.footerH);
  state.contentRow = 1;
  state.contentCol = 1;
  state.frameRow = 0;
  state.frameCol = 0;
  state.segmentStartRow = 1;
  state.scrollOffset = 0;
  state.scrollLockUntil = 0;
  state.mdActive = false;
  state.mdBuf = '';
  // 清 md 段状态必须同时撤掉待补渲定时器:否则它在 content.reset() 之后才到点触发,
  // 往已清空的 buffer 里 setLines(残留 mdBuf 的旧内容) —— /clear、/resume、/theme
  // 都会走到这里,表现为清屏后凭空冒出几行旧正文。
  if (state.mdFlushTimer) {
    clearTimeout(state.mdFlushTimer);
    state.mdFlushTimer = null;
  }
  state.mdLastRenderAt = 0;
  state.mdRenderedLen = 0;
  // 清内容缓冲时必须同步重置 banner 状态:否则后续 writeBanner() 会走 rewriteBanner 路径,
  // 在已空的 content 上调 replaceHead(0, lines) → startIdx(0) >= committed(0) → 抛错 → REPL 退出。
  // /theme、/clear、/resume 等命令 clearContent 后紧接 writeBanner 的场景均依赖此重置。
  state.bannerH = 0;
  // 欢迎引导块随 buffer 一起清掉(/clear / /resume 等路径),状态复位后可由 repl 重新写入。
  state.welcomeStart = -1;
  state.welcomeRows = 0;
  state.welcomeSource = [];
  // 清内容区必须同时作废旧菜单擦除坐标:picker(/resume /rollback /theme)把菜单画在内容区底部,
  // 菜单行号缓存在 lastMenuStartRow/lastMenuRows;若不清零,后续 paintInput 会按旧坐标“擦菜单”,
  // 把刚 renderHistory/contentWrite 写好的内容(如“已续接会话”提示)清掉,导致用户要滚动一下才刷新。
  state.lastMenuStartRow = 0;
  state.lastMenuRows = 0;
  content.reset();
  notifyContentReset(); // batch 渲染器同步重置(batch 摘要行索引全部失效)
  stdout.write(esc.home);
}

/**
 * 撤销(rewind)内容区末尾 n 物理行 —— 供 "刚 echoInput 写下用户气泡、用户撤回"
 * 把气泡从可视区与 buffer 一起拿掉。content.rewind 弹出 buffer 末 n 行;layout 这边
 * 同步上溯 contentRow(contentTop 钳位,防下溢)、scrollOffset 钳到新 totalRows、
 * 最后 repaintViewport 重画可视区(running 态回 runningCaretPos,input 态回续写位)。
 *
 * 与 clearContent 不同:只擦最近一段、保留更早内容与 buffer;光标归内容区底,
 * 不是 (1,1)。常发生在 RUNNING 态的 pending 窗口内 recall —— recall 后调用方
 * 通常再 enterInputMode 切回 INPUT 视觉,光标由后续 paintInput 重画。
 */
export function rewindContent(rowsToRewind: number): void {
  if (!state.active || rowsToRewind <= 0) return;
  content.rewind(rowsToRewind);
  const g = getGeo();
  syncContentCursor();
  // 钳 scrollOffset:不能让 viewport 视点超出新 totalRows
  const maxOff = Math.max(0, content.totalRows() - g.contentBottom);
  state.scrollOffset = Math.min(state.scrollOffset, maxOff);
  // 末段 frameRow/frameCol 是 spinner 的画位,撤回若跨过 frame 行也不必清——
  // repaintViewport 会按新 buffer 重画整片,旧 frame 自然被覆盖。
  repaintViewport();
}

// ── 欢迎引导块(新会话开场)──
// 开场写在内容区(banner 之下),教用户怎么开始;首次提交任何输入(消息或斜杠命令)前
// 由 dismissWelcomeBlock 整块从 buffer 撤掉——「一打开就能看见,开始干活就消失」。
//
// 居中在本层现算:调用方(runtime.welcomeLines)只产出**逻辑行**(带色、不带缩进),
// 这里按写入当时的列宽补左缩进,并把逻辑行源记入 state.welcomeSource——终端 resize 后
// reflowWelcomeBlockForResize 按新列宽重新居中/折行重排整块。否则块停留在旧宽度:
// 缩窄后被 viewport 截断成「…」、放宽后仍偏在旧位置(「提示不随窗口变化」bug)。

/** 欢迎块逻辑行 → 待写物理行:按可见宽度(剥 ANSI、CJK 计 2)整行居中,余数归右。
 *  空行原样;可见宽度 ≥ cols 的行不缩进,超宽部分由 contentWrite 状态机折行兜底。 */
export function renderWelcomeRows(lines: readonly string[], cols: number): string[] {
  return lines.map((line) => {
    const w = ansiDisplayWidth(line);
    if (w <= 0 || w >= cols) return line;
    return ' '.repeat(Math.floor((cols - w) / 2)) + line;
  });
}

/** 逻辑行折行后占的物理行数(可见宽度 ≥ cols 的行由 contentWrite 折行;空行占 1 行)。 */
function welcomePhysicalRows(lines: readonly string[], cols: number): number {
  let n = 0;
  for (const line of lines) n += Math.max(1, Math.ceil(ansiDisplayWidth(line) / Math.max(1, cols)));
  return n;
}

/**
 * 让欢迎块「banner + 块」放得进内容区,否则 viewport 取缓冲尾窗会把顶部 logo 挤出屏外
 * (矮窗口 / 折行多时 logo 不再置顶)。放不下时按段(空行分隔)舍弃:先从末段往前丢,
 * 首段(原生终端提示)优先级最低、其后丢,「快速上手」段最后丢;连一段都放不下则返回 [](不写块)。
 * 预留 1 行余量:块末换行不能把续写位推出内容区底而触发滚动。
 */
export function fitWelcomeLines(
  lines: readonly string[],
  cols: number,
  contentBottom: number,
  bannerH: number,
): string[] {
  const budget = contentBottom - bannerH - 1;
  if (welcomePhysicalRows(lines, cols) <= budget) return [...lines];
  // 按空行切段(段内不含空行),重组时用 '' 分隔并首尾各补一个 '',与 welcomeLines 的版式一致
  const groups: string[][] = [];
  let cur: string[] = [];
  for (const line of lines) {
    if (line === '') {
      if (cur.length > 0) groups.push(cur);
      cur = [];
    } else {
      cur.push(line);
    }
  }
  if (cur.length > 0) groups.push(cur);
  // 丢弃顺序:末段 → … → 第 3 段,然后首段,最后第 2 段
  const dropOrder: number[] = [];
  for (let i = groups.length - 1; i >= 2; i--) dropOrder.push(i);
  if (groups.length >= 1) dropOrder.push(0);
  if (groups.length >= 2) dropOrder.push(1);
  const alive = new Set(groups.map((_, i) => i));
  const build = (): string[] => {
    const out: string[] = [''];
    for (let i = 0; i < groups.length; i++) {
      if (!alive.has(i)) continue;
      out.push(...groups[i], '');
    }
    return out;
  };
  for (const idx of dropOrder) {
    alive.delete(idx);
    if (alive.size === 0) return [];
    const built = build();
    if (welcomePhysicalRows(built, cols) <= budget) return built;
  }
  return [];
}

/** 写欢迎引导块(逻辑行经 fit 裁剪 + renderWelcomeRows 居中后写入,contentWrite 兜底折行);已在屏上则跳过。 */
export function writeWelcomeBlock(lines: string[]): void {
  if (!state.active || !ui.isTTY || lines.length === 0) return;
  if (state.welcomeRows > 0) return; // 已在屏上,不重复写
  const g = getGeo();
  const fitted = fitWelcomeLines(lines, g.cols, g.contentBottom, state.bannerH);
  if (fitted.length === 0) return; // 窗口太矮:宁可不画,也别把顶部 logo 挤出屏
  state.welcomeSource = [...lines];
  state.welcomeStart = content.committedRows();
  contentWrite(renderWelcomeRows(fitted, g.cols).join('\n') + '\n');
  state.welcomeRows = content.committedRows() - state.welcomeStart;
}

/**
 * resize(列宽变化)后按新列宽重排欢迎引导块,返回 ReflowChange 供调用方统一迁移
 * 选区 / batch / viewport 锚点;不可安全重排时返回 null,保持旧行不动。
 *
 * 前提:块可见期间它恒为缓冲尾(写入后、首次输入撤块前没有任何内容写在它后面;
 * /clear 重写时同样在尾部)。据此用「删尾块 → 续写位回到块首 → 按新列宽重写」即可
 * 原地重排,行数变化由 committedRows 差值重新记账。guard 拒绝例外场景:
 *  - 滚动回看中 / md 流式段活跃:welcome 与二者不应共存(块在首次输入前就撤掉),
 *    真发生时不动块,退回旧行为;
 *  - 块后已有内容(不变式被破坏):重写会盖到后续内容,放弃。
 */
function reflowWelcomeBlockForResize(cols: number): content.ReflowChange | null {
  const start = state.welcomeStart;
  const n = state.welcomeRows;
  const source = state.welcomeSource;
  if (!source || source.length === 0 || n <= 0 || start < 0) return null;
  if (state.scrollOffset > 0 || state.mdActive) return null;
  if (start + n !== content.committedRows()) return null;
  const oldLines: string[] = [];
  for (let i = start; i < start + n; i++) oldLines.push(content.lineAt(i) ?? '');
  // 用 content 层原语(而非 layout 包装 contentDeleteFrom):batch 索引平移由调用方对返回的
  // ReflowChange 统一做 shiftBatchesForReflow,这里再 shiftBatchesAfter 会双重平移。
  // segmentStartRow / scrollOffset 已被 guard 排除(mdActive / scrolled 均返回 null),无需维护。
  content.deleteFrom(start, n);
  // 块是缓冲尾 → 删后续写位 = 块首。显式重锚(contentWrite 入口的归一化在块曾溢出屏、
  // contentRow 已被钳到 contentBottom 时算不准),contentWrite 入口会再归一化一次,两处一致。
  const g = getGeo();
  state.contentRow = Math.min(start + 1, g.contentBottom);
  state.contentCol = 1;
  // 与 writeWelcomeBlock 同口径先 fit:窗口变矮后按新高度裁剪,避免把顶部 logo 挤出屏。
  const fitted = fitWelcomeLines(source, cols, g.contentBottom, state.bannerH);
  if (fitted.length > 0) contentWrite(renderWelcomeRows(fitted, cols).join('\n') + '\n');
  state.welcomeRows = content.committedRows() - start;
  const newLines: string[] = [];
  for (let i = start; i < start + state.welcomeRows; i++) newLines.push(content.lineAt(i) ?? '');
  return { start, oldCount: n, newCount: state.welcomeRows, delta: state.welcomeRows - n, oldLines, newLines };
}

/** 撤掉欢迎引导块:删 buffer 区间(若已被外部清空/裁掉则只复位状态)+ 续写位前移 + 钳位重画。 */
export function dismissWelcomeBlock(): void {
  if (state.welcomeRows <= 0) return;
  const start = state.welcomeStart;
  const n = state.welcomeRows;
  state.welcomeRows = 0;
  state.welcomeStart = -1;
  state.welcomeSource = [];
  if (start < 0 || start >= content.committedRows()) return; // 块已被 clear/trim,无需删
  content.deleteFrom(start, n);
  const g = getGeo();
  state.contentRow = Math.max(g.contentTop, state.contentRow - n);
  state.contentCol = 1;
  const maxOff = Math.max(0, content.totalRows() - g.contentBottom);
  state.scrollOffset = Math.min(state.scrollOffset, maxOff);
  repaintViewport();
}

/**
 * 在绝对行索引 after 后插入自洽行(详情展开用)。
 * 滚动回看冻结:scrollOffset>0 时 offset += delta 把窗口冻在原绝对行,
 * 与 contentWrite/contentWriteMd 同模式。插入后 repaintViewport 重画 viewport。
 *
 * 续写位(contentRow):若原写头在插入点之后,前移 lines.length,保持相对位置;
 * 若原写头 ≤ after,不变(新行在写头之后)。非 TTY 直接调 content.insertAfter。
 *
 * keepViewport:鼠标点击展开时 true(视口锚定原位,详情在下方展开,屏幕不跳);
 * 子 agent 实时嵌套渲染时传 false —— 那是"新内容"而非"回看展开",必须跟随屏底,
 * 否则每插一行就把视口冻住 1 行,子 agent 跑起来后主内容区看着像卡住不动。
 */
export function contentInsertAfter(after: number, lines: string[], keepViewport = true): void {
  if (!state.active || lines.length === 0) return;
  // 节流后 mdBuf 可能仍有未渲 chunk:调用方给的 after 是按**当前 buffer** 算的绝对行索引,
  // 而待渲 chunk 还没进buffer。不先补渲就会插到错误位置(展开行插进正文中间)。
  // 故凡有活跃 md 段,插入前先把累积内容渲上屏,让 buffer 与 mdBuf 对齐。
  if (state.mdActive) flushMdSegment();
  const g = getGeo();
  const totalBefore = content.totalRows();
  const scrolled = state.scrollOffset > 0;
  content.insertAfter(after, lines);
  const delta = content.totalRows() - totalBefore;
  if (delta === 0) return;
  // 流式 md 段活跃期间:插入点在段起点之前 → segmentStartRow 平移,
  // 否则 contentWriteMd 的续写位算错,展开行被下一个 setLines 砍掉。
  if (state.mdActive && after + 1 < state.segmentStartRow) {
    state.segmentStartRow += delta;
  }
  // 续写位:原写头绝对行 = viewport 起点 + (contentRow-1) [offset=0];偏移后才一致
  if (state.scrollOffset === 0 && state.contentRow > after + 1) {
    state.contentRow = Math.min(state.contentRow + delta, g.contentBottom);
  }
  // 滚动回看冻结(同 contentWrite)
  if (scrolled) {
    state.scrollOffset = Math.max(
      0,
      Math.min(state.scrollOffset + delta, Math.max(0, content.totalRows() - g.contentBottom)),
    );
  }
  // 展开工具信息时保持视口位置:当 scrollOffset===0(未滚动)且插入点在视口内时,
  // 计算 scrollOffset 让视口锚定在插入前的绝对行位置,展开内容在下面自然展开,
  // 而不是自动跳到展开内容底部(用户体验:点击摘要行,视口不动,详情在下方展开)。
  // 关键:插入点绝对行 = after;插入前视口尾行绝对行 = totalBefore - 1;
  // 插入后要让原视口尾行仍在屏底 → scrollOffset = 插入后新增的、在原视口尾行之后的行数。
  if (keepViewport && !scrolled && after < totalBefore) {
    // 插入点在原缓冲内(非追加到末尾),计算需要滚动的偏移量
    const insertedAfterViewport = after >= totalBefore - g.contentBottom;
    if (insertedAfterViewport) {
      // 插入点在视口内:保持视口位置,scrollOffset = 插入行数(展开内容在视口下方)
      state.scrollOffset = Math.min(delta, Math.max(0, content.totalRows() - g.contentBottom));
    }
  }
  // 必须同步平移 batch 索引。若延迟到 dynamic import.then，下一条 mutation 可能已经
  // 按插入后的 buffer 创建；旧回调会再平移它一次，导致详情插到空行之后。
  shiftBatchesAfter(after, delta);
  repaintViewport();
}

/**
 * 从绝对行索引 startIdx 起删 n 行(折叠回退用)。
 * 滚动回看冻结同 insertAfter:offset -= delta,钳 ≥ 0。续写位若在删区后前移 delta。
 */
export function contentDeleteFrom(startIdx: number, n: number): void {
  if (!state.active || n <= 0) return;
  // 同 contentInsertAfter:startIdx 是按当前 buffer 算的,先补渲让两者对齐。
  if (state.mdActive) flushMdSegment();
  const totalBefore = content.totalRows();
  const scrolled = state.scrollOffset > 0;
  content.deleteFrom(startIdx, n);
  const delta = totalBefore - content.totalRows();
  if (delta === 0) return;
  // 流式 md 段活跃期间:删除区间全部在段起点之前 → segmentStartRow 回退,
  // 否则 contentWriteMd 的续写位算错,段内容错位。
  if (state.mdActive && startIdx + delta <= state.segmentStartRow) {
    state.segmentStartRow = Math.max(1, state.segmentStartRow - delta);
  }
  if (state.scrollOffset === 0 && state.contentRow > startIdx + 1) {
    state.contentRow = Math.max(1, state.contentRow - delta);
  }
  if (scrolled) {
    state.scrollOffset = Math.max(0, state.scrollOffset - delta);
  }
  // batch 摘要行索引平移(用 -delta 表示后段索引前移)，同插入路径必须同步。
  shiftBatchesAfter(startIdx, -delta);
  repaintViewport();
}

/** 当前内容物理行总数(含当前未提交行)。供 batch 渲染器在 endBatch 时定位摘要行索引。 */
export function totalRows(): number {
  return content.totalRows();
}

/** 缓冲尾部(已提交行)是否已经是空白行(去掉 ANSI 后无可见字符)。
 *  供 compact 等在 step 循环顶部写通知行前判断是否需要补空行分隔。 */
export function isLastContentRowBlank(): boolean {
  const committed = content.committedRows();
  if (committed === 0) return false;
  const line = content.lineAt(committed - 1);
  if (line === null) return false;
  return line.replace(/\x1b\[[0-9;]*m/g, '').trim().length === 0;
}

/** 正文→mutation 首摘要前，把尾部间距强制归一为一条视觉空行。 */
export function normalizeMutationBoundary(): void {
  if (!state.active || !ui.isTTY) return;
  // 空缓冲(turn 首工具且此前无任何内容)不归一:normalizeTrailingBlankRows 会凭空
  // push 一条空行,导致屏顶多一条空白(首条摘要前多一空行)。
  if (content.committedRows() === 0 && content.currentRowRaw() === null) return;
  if (state.mdActive) commitMd();
  const totalBefore = content.totalRows();
  content.normalizeTrailingBlankRows(1);
  const g = getGeo();
  const delta = content.totalRows() - totalBefore;
  if (state.scrollOffset > 0 && delta !== 0) {
    state.scrollOffset = Math.max(
      0,
      Math.min(state.scrollOffset + delta, Math.max(0, content.totalRows() - g.contentBottom)),
    );
  }
  state.contentRow = Math.min(content.committedRows() + 1, g.contentBottom);
  state.contentCol = 1;
  if (state.scrollOffset === 0) repaintViewport();
}

/** 命令/Agent 输出→下一条输入气泡前，统一保留恰好一条视觉空行。 */
export function normalizeInputBoundary(): void {
  normalizeMutationBoundary();
}

/** 原地刷新一条内容行（行数不变），用于运行中的工具 batch 更新计数。 */
export function contentReplaceLine(absIdx: number, line: string): void {
  if (!state.active) return;
  // 原地更新的 batch 摘要可能随追加工具而变长。缓冲区仍把它当作一行，但若直接
  // 交给终端超过 cols，终端会自动折行，造成视觉上多出空行且续写位与缓冲失步。
  // 在写回缓冲前按 ANSI 可见宽度截断，确保“一条逻辑行 = 一条物理行”。
  content.replaceLine(absIdx, truncateAnsi(line, getGeo().cols));
  repaintViewport();
}

/** 取一条已提交行的**纯文本**（剥 ANSI、去尾部空白）；越界返 null。
 *  供「回读当前行做匹配」的场景用（下一步候选块的点击命中与原地重写定位）：
 *  绝对行号会随追加内容与 resize 漂移，行文本才是稳定锚点。 */
export function lineTextAt(absIdx: number): string | null {
  const line = content.lineAt(absIdx);
  return line === null ? null : stripAnsi(line).trimEnd();
}

/** 清空内容区时通知 batch 渲染器重置(摘要行映射与展开态)。 */
export function notifyContentReset(): void {
  // 必须同步清理：clearContent() 后调用方会立即 renderHistory() 重建 batch。
  // 若异步 reset，旧清理会在回放完成后反过来抹掉新摘要的点击映射。
  resetBatches();
}

/** 把物理行索引映射到一次 reflow 之后的新索引。段内锚点按段内相对进度映射，
 * 段后的索引整体平移；用于 scroll viewport 锚点和选区在 resize 后保持语义位置。 */
function remapLineForReflow(line: number, change: content.ReflowChange): number {
  const oldEnd = change.start + change.oldCount;
  if (line < change.start) return line;
  if (line >= oldEnd) return Math.max(0, line + change.delta);
  if (change.newCount <= 0) return Math.max(0, change.start - 1);
  if (change.oldCount <= 1) return change.start;
  const relative = (line - change.start) / Math.max(1, change.oldCount - 1);
  return change.start + Math.round(relative * Math.max(0, change.newCount - 1));
}

/** 终端尺寸变化后更新正文布局。列宽变化时依次重排欢迎块、markdown 段和用户气泡。 */
export function reflowContentForResize(cols: number, colsChanged: boolean): void {
  // 节流后 mdBuf 可能仍有未渲的 chunk:reflowMarkdown 拿 segment.source(上次 setLines 时
  // 的 source)按新列宽重排,若 source 滞后于 mdBuf,重排的是旧文本,而紧接着的一次
  // 补渲又会把新文本按新列宽整段渲一遍 —— 中间这拍白做,更糟的是 oldLines/newLines 的
  // 选区映射基于旧文本,用户选中的位置会漂。先补渲,让 reflow 看到的 source 与 mdBuf 一致。
  if (state.mdActive) flushMdSegment();
  const oldTotal = content.totalRows();
  const oldViewportStart = viewportAbsStart();
  const oldViewportEnd = Math.max(oldViewportStart, oldTotal - state.scrollOffset - 1);
  let mappedViewportEnd = oldViewportEnd;
  const changes: content.ReflowChange[] = [];
  if (colsChanged) {
    // 欢迎块先于 markdown 段重排:它可见期间恒在缓冲头部区(banner 之后、任何 md 段之前),
    // 其行数变化会平移后续段;先重排它,reflowMarkdown 报告的 start 才与它在同一坐标系。
    const welcomeChange = reflowWelcomeBlockForResize(cols);
    if (welcomeChange) changes.push(welcomeChange);
    changes.push(...content.reflowMarkdown(cols, renderMarkdownWithMeta));
  }
  for (const change of changes) {
    shiftBatchesForReflow(change.start, change.oldCount, change.newCount);
    mappedViewportEnd = remapLineForReflow(mappedViewportEnd, change);
    if (state.selection) {
      const remapEndpoint = (line: number, col: number): { line: number; col: number } => {
        const oldEnd = change.start + change.oldCount;
        if (change.oldLines.length > 0 && line >= change.start && line < oldEnd) {
          const mapped = remapWrappedPoint(change.oldLines, change.newLines, { line: line - change.start, col });
          return { line: change.start + mapped.line, col: mapped.col };
        }
        return { line: remapLineForReflow(line, change), col };
      };
      const anchor = remapEndpoint(state.selection.anchorLine, state.selection.anchorCol);
      const end = remapEndpoint(state.selection.endLine, state.selection.endCol);
      state.selection.anchorLine = anchor.line;
      state.selection.anchorCol = anchor.col;
      state.selection.endLine = end.line;
      state.selection.endCol = end.col;
    }
  }
  const g = getGeo();
  const total = content.totalRows();
  if (state.scrollOffset > 0) {
    // 滚动回看时保持原窗口尾部的语义锚点，不因段行数变化跳到最新内容。
    state.scrollOffset = Math.max(0, Math.min(total - mappedViewportEnd - 1, Math.max(0, total - g.contentBottom)));
  }
  syncContentCursor();
}

function syncContentCursor(): void {
  const g = getGeo();
  state.contentRow = Math.min(content.committedRows() + 1, g.contentBottom);
  const currentRaw = content.currentRowRaw();
  state.contentCol = currentRaw === null ? 1 : ansiDisplayWidth(currentRaw) + 1;
  const activeStart = content.activeSegmentStart();
  if (activeStart !== null) {
    // segmentStartRow 始终描述“回尾视图”中的段起点；即便用户正在滚动回看，
    // 后续流式 chunk 也应继续按尾部坐标推进，不能把历史 viewport 的 offset 算进来。
    const tailViewportStart = Math.max(0, content.totalRows() - g.contentBottom);
    state.segmentStartRow = Math.max(1, Math.min(g.contentBottom, activeStart - tailViewportStart + 1));
  }
}
