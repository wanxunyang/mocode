/**
 * 手机共享渲染入口 —— 与桌面 renderer.ts 共用 tool-render / tool-view / markdown / diff-view。
 *
 * esbuild 打成 IIFE（globalName: MoCodeRender）给 packages/mobile-app/web 使用：
 * 手机端不再自写 markdown / 工具卡，消息流与工具折叠和桌面是同一份实现、同一套类名。
 * 宿主（web/app.js）只负责连接、侧栏、审批与输入条；会话区 DOM 全权交给这里。
 */
import { renderMarkdown, enhanceCodeBlocks, setMarkdownLabels } from './markdown.js';
import { buildToolView, type ToolViewLabels } from './tool-view.js';
import { hasSubAgentProgressLine, isSubAgentProgressLine } from '../sub-agent-progress.js';
import { mountIcons } from './icons.js';
import {
  STANDALONE_TOOLS, toolText, toolTargetText,
  toolOutcomeInfo, toolFailed,
  paintToolGroup, fileChangeDetail, toolSummaryHtml, toolFallbackHtml,
  unfoldProcess, foldRunProcess, escapeHtml,
  type ToolRenderLabels,
} from './tool-render.js';

/** 默认中文文案：手机页当前只有中文；桌面若复用可注入自己的译文。 */
const ZH_TOOL_LABELS: Record<string, string> = {
  read_file: '读取文件', write_file: '写入文件', edit_file: '编辑文件', run_command: '运行命令',
  grep: '搜索内容', glob: '查找文件', web_search: '联网搜索', web_fetch: '读取网页',
  browser: '浏览器', computer: '电脑操作', screenshot: '截图', view_image: '查看图片',
  'sub-agent': '子任务', use_skill: '使用技能', run_skill: '运行技能',
  plan_update: '更新计划', note_append: '记录笔记', ask_human: '向你提问', dev_server: '开发服务',
  render_ui: '界面预览',
};

function defaultToolRenderLabels(): ToolRenderLabels {
  return {
    toolLabel: (name) => ZH_TOOL_LABELS[name] ?? name,
    memory: '记忆',
    phaseExplore: ['好奇嗅嗅~', '翻翻看~', '东张西望~', '寻宝中~'],
    phaseWork: ['小爪忙忙~', '吭哧吭哧~', '爪爪生风~', '认真搬砖~'],
    ranTools: (n) => `执行了 ${n} 个工具调用`,
    groupItems: (n) => `${n} 项`,
    toolGeneric: '工具',
    running: '执行中',
    done: '完成',
    failed: '失败',
    args: '参数',
    result: '结果',
    truncated: '…已截断',
    lines: (n) => `${n} 行`,
    changedFiles: (n) => `改动 ${n} 个文件`,
    diff: {
      unchanged: (n) => `${n} 行未变`,
      noChanges: '无改动',
      tooLarge: '改动过大，未展示 diff',
      truncated: (n) => `还有 ${n} 行未显示`,
    },
  };
}

function defaultToolViewLabels(): ToolViewLabels {
  return {
    failed: '失败',
    denied: '已拒绝',
    aborted: '已中止',
    noOutput: '（无输出）',
    truncated: '…已截断',
    lines: (n) => `${n} 行`,
    matches: (n) => `${n} 处匹配`,
    files: (n) => `${n} 个文件`,
    results: (n) => `${n} 条结果`,
    changedFiles: (n) => `改动 ${n} 个文件`,
    steps: (done, total) => `${done}/${total} 步`,
    moreLines: (n) => `还有 ${n} 行未显示`,
    askOptions: (n) => `${n} 个选项`,
    askAnswered: '已回答',
    askCancelled: '已取消',
    askAnswer: '回答',
    stepArgs: '入参',
    stepResult: '结果',
    stepRunning: '执行中',
    uiPreview: '界面预览',
  };
}

export interface ConversationOptions {
  /** 收口时折叠运行过程（与桌面默认一致）。 */
  foldProcess?: boolean;
  /** 文件编辑独立成行（false = 干净会话，编辑并进集合）。默认 true 与桌面默认一致。 */
  standaloneEdits?: boolean;
  toolLabels?: ToolRenderLabels;
  viewLabels?: ToolViewLabels;
  /** 头像 URL（可选；缺省用首字母圆标）。 */
  avatarUrl?: string;
}

interface ToolRecord { id: string; entry: HTMLDetailsElement; startedAt: number }

/** 用户消息附件（与桌面 WorkAttachment 同形；图片 dataUrl / 文档 text 二选一）。 */
export interface MobileAttachment { name: string; dataUrl?: string; text?: string }

/** 一个会话的渲染器。root 是滚动容器；本类只往里追加消息节点。 */
export class Conversation {
  private readonly root: HTMLElement;
  private readonly opts: Required<Pick<ConversationOptions, 'foldProcess' | 'standaloneEdits'>> & ConversationOptions;
  private readonly labels: ToolRenderLabels;
  private readonly viewLabels: ToolViewLabels;
  private activeAssistant: HTMLElement | null = null;
  private activeTextBlock: HTMLElement | null = null;
  private activeToolGroup: HTMLElement | null = null;
  private readonly textRaw = new WeakMap<HTMLElement, string>();
  private readonly tools = new Map<string, ToolRecord>();
  private readonly detailBuilders = new WeakMap<HTMLDetailsElement, () => string>();
  private mdTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pendingMd = new Set<HTMLElement>();

  constructor(root: HTMLElement, options: ConversationOptions = {}) {
    this.root = root;
    this.opts = { foldProcess: options.foldProcess !== false, standaloneEdits: options.standaloneEdits !== false, ...options };
    this.labels = options.toolLabels ?? defaultToolRenderLabels();
    this.viewLabels = options.viewLabels ?? defaultToolViewLabels();
    setMarkdownLabels({ copy: '复制', copied: '已复制', copyFailed: '复制失败' });
    // <details> 的 toggle 不冒泡，容器上捕获（与桌面同一套惰性 detail 做法）。
    root.addEventListener('toggle', (event) => {
      const entry = event.target;
      if (!(entry instanceof HTMLDetailsElement)) return;
      if (!entry.classList.contains('tool-entry') || !entry.open) return;
      this.revealDetail(entry);
    }, true);
  }

  clear(): void {
    this.root.innerHTML = '';
    this.activeAssistant = null;
    this.activeTextBlock = null;
    this.activeToolGroup = null;
    this.tools.clear();
  }

  /** 用户气泡（发消息 / 回放历史 / 跨端回声）；附件：图片网格 + 文档 chip。 */
  addUser(text: string, attachments: MobileAttachment[] = []): void {
    this.finalize();
    const message = document.createElement('article');
    message.className = 'message user';
    const wrapper = document.createElement('div');
    wrapper.className = 'message-content';
    const images = attachments.filter((item) => typeof item.dataUrl === 'string' && item.dataUrl.startsWith('data:image/'));
    const docs = attachments.filter((item) => !images.includes(item));
    if (images.length) {
      const gallery = document.createElement('div');
      gallery.className = 'image-gallery message-image';
      for (const item of images) {
        const img = document.createElement('img');
        img.className = 'message-image-item';
        img.src = item.dataUrl!;
        img.alt = item.name;
        img.loading = 'lazy';
        gallery.append(img);
      }
      wrapper.append(gallery);
    }
    for (const item of docs) {
      const chip = document.createElement('div');
      chip.className = 'message-doc-chip';
      chip.textContent = `📄 ${item.name}`;
      wrapper.append(chip);
    }
    if (text) {
      const body = document.createElement('div');
      body.className = 'message-body';
      body.textContent = text;
      wrapper.append(body);
    }
    message.append(wrapper);
    this.root.append(message);
    this.scrollBottom(true);
  }

  /** 系统提示行（上下文压缩 / 本轮改动等）。 */
  addNotice(text: string): void {
    const turn = this.ensureAssistant();
    const content = turn.querySelector('.message-content') as HTMLElement;
    const line = document.createElement('div');
    line.className = 'thread-notice';
    line.textContent = text;
    content.append(line);
    this.activeTextBlock = null;
    this.scrollBottom();
  }

  addError(message: string): void {
    const turn = this.ensureAssistant();
    const content = turn.querySelector('.message-content') as HTMLElement;
    const line = document.createElement('div');
    line.className = 'message-error';
    line.textContent = message;
    content.append(line);
    this.activeTextBlock = null;
    this.scrollBottom();
  }

  /** 桌面历史（HistoryItem[]）回放：user 一条、assistant 正文一段、tool 一行。 */
  loadHistory(history: Array<{ role: string; text?: string; name?: string; arguments?: string }>): void {
    for (const item of history) {
      if (item.role === 'summary') { this.addNotice('上下文已压缩（历史摘要）'); continue; }
      if (item.role === 'user') {
        const attachments = (item as { attachments?: unknown }).attachments;
        this.addUser(item.text ?? '', Array.isArray(attachments) ? attachments as MobileAttachment[] : []);
        continue;
      }
      if (item.role === 'assistant') {
        this.ensureAssistant();
        const block = this.ensureTextBlock();
        this.textRaw.set(block, item.text ?? '');
        this.renderBody(block, item.text ?? '');
        this.activeTextBlock = null;
        continue;
      }
      if (item.role === 'tool') {
        this.addTool({ name: item.name ?? 'tool', arguments: item.arguments ?? '', output: item.text ?? '' }, true);
      }
    }
    this.finalize();
  }

  /** 恢复日志（RecoveryStreamItem[]）回放：本应用内的完整轮次。 */
  loadRecovery(items: Array<Record<string, unknown>>): void {
    for (const raw of items) {
      const kind = String(raw.kind ?? '');
      if (kind === 'user') { this.addUser(String(raw.text ?? ''), Array.isArray(raw.attachments) ? raw.attachments as MobileAttachment[] : []); continue; }
      if (kind === 'text') {
        this.ensureAssistant();
        const block = this.ensureTextBlock();
        this.textRaw.set(block, String(raw.text ?? ''));
        this.renderBody(block, String(raw.text ?? ''));
        this.activeTextBlock = null;
        continue;
      }
      if (kind === 'tool') {
        this.addTool({
          id: raw.id, name: raw.name, arguments: raw.args, output: raw.output,
          ...(raw.payload && typeof raw.payload === 'object' ? raw.payload as Record<string, unknown> : {}),
        }, raw.done !== false);
        continue;
      }
      if (kind === 'error') { this.addError(String(raw.message ?? '运行失败')); continue; }
      if (kind === 'notice') { this.addNotice('上下文已压缩'); continue; }
      if (kind === 'changes' || Array.isArray(raw.files)) {
        const files = Array.isArray(raw.files) ? raw.files.length : 0;
        this.addNotice(`本轮改动 ${files} 个文件`);
      }
    }
    this.finalize();
  }

  /**
   * 实时事件（与桌面 work:agent-event 同一份 envelope）。
   * 返回 'approval' 时宿主应弹审批卡（payload 在 envelope.payload）。
   */
  applyEvent(envelope: { type?: string; event?: string; payload?: Record<string, unknown>; error?: string }): 'approval' | 'error' | 'done' | null {
    if (envelope.type === 'error') { this.addError(envelope.error ?? '出错了'); return 'error'; }
    const payload = envelope.payload ?? {};
    switch (envelope.event) {
      case 'user_prompt':
        // 跨端回声：发送端自己已画过，宿主（app.js）负责按 clientId 过滤后再调 addUser。
        this.addUser(String(payload.text ?? ''), Array.isArray(payload.attachments) ? payload.attachments as MobileAttachment[] : []);
        return null;
      case 'run_started':
        this.ensureAssistant();
        return null;
      case 'text_delta': {
        const block = this.ensureTextBlock();
        this.textRaw.set(block, (this.textRaw.get(block) ?? '') + String(payload.text ?? ''));
        this.scheduleMd(block);
        return null;
      }
      case 'tool_started':
      case 'tool_completed':
        this.addTool(payload, envelope.event === 'tool_completed');
        return null;
      case 'tool_output': {
        const id = payload.id == null ? '' : String(payload.id);
        const record = id ? this.tools.get(id) : undefined;
        if (record) {
          const output = (record.entry.dataset.toolOutput ?? '') + String(payload.chunk ?? '');
          record.entry.dataset.toolOutput = output;
          // 已展开的块实时刷新展开区；收起的只存数据，展开时再建。
          if (record.entry.open) {
            this.addTool({ id, name: record.entry.dataset.toolName, arguments: record.entry.dataset.toolArguments, output }, false);
          }
        } else {
          this.addTool({ id, name: payload.name, output: String(payload.chunk ?? '') }, false);
        }
        return null;
      }
      case 'approval_requested':
        return 'approval';
      case 'run_completed':
      case 'run_aborted':
        this.finalize();
        return 'done';
      case 'run_failed':
        this.addError(String(payload.message ?? '运行失败'));
        this.finalize();
        return 'error';
      case 'no_reply':
        this.addError('模型没有返回内容');
        return null;
      case 'max_steps':
        this.addError('达到步数上限，本轮已停止');
        return null;
      case 'context_compacted':
        this.addNotice('上下文已压缩');
        return null;
      default:
        return null;
    }
  }

  /** 一轮收口：逐段 markdown 终渲染、丢空段、折叠过程（与桌面 finalizeTurn 同口径）。 */
  finalize(): void {
    const message = this.activeAssistant;
    if (!message) return;
    message.classList.remove('is-streaming');
    if (this.mdTimer !== null) { clearTimeout(this.mdTimer); this.mdTimer = null; this.pendingMd.clear(); }
    let hasText = false;
    for (const block of Array.from(message.querySelectorAll<HTMLElement>('.message-body'))) {
      const text = this.textRaw.get(block) ?? block.textContent ?? '';
      if (!text.trim()) { block.remove(); continue; }
      hasText = true;
      this.renderBody(block, text);
    }
    if (!hasText && !message.querySelector('.tool-entry, .message-error, .thread-notice')) {
      message.remove();
    } else {
      foldRunProcess(message, {
        enabled: this.opts.foldProcess,
        process: '运行过程',
        ranTools: (n) => `执行了 ${n} 个工具调用`,
        narration: (n) => `${n} 段说明`,
      });
    }
    this.activeAssistant = null;
    this.activeTextBlock = null;
    this.activeToolGroup = null;
    this.scrollBottom();
  }

  /* ── 内部 ── */

  private ensureAssistant(): HTMLElement {
    if (this.activeAssistant?.isConnected) {
      unfoldProcess(this.activeAssistant);
      return this.activeAssistant;
    }
    const message = document.createElement('article');
    message.className = 'message assistant is-streaming';
    const avatar = this.opts.avatarUrl
      ? `<img class="app-avatar" src="${escapeHtml(this.opts.avatarUrl)}" alt="">`
      : '<span class="app-avatar app-avatar-fallback">M</span>';
    message.innerHTML = `<div class="message-content"><div class="message-label">${avatar}<span>MoCode</span></div><div class="message-body text-block"></div></div><div class="message-actions"></div>`;
    this.root.append(message);
    this.activeAssistant = message;
    this.activeTextBlock = message.querySelector('.message-body');
    this.activeToolGroup = null;
    this.scrollBottom();
    return message;
  }

  private ensureTextBlock(): HTMLElement {
    const turn = this.ensureAssistant();
    const content = turn.querySelector('.message-content') as HTMLElement;
    if (this.activeTextBlock?.isConnected && content.lastElementChild === this.activeTextBlock) return this.activeTextBlock;
    const block = document.createElement('div');
    block.className = 'message-body text-block';
    content.append(block);
    this.activeTextBlock = block;
    // 文字打断工具集合：之后的工具另起新集合（与桌面一致）。
    this.activeToolGroup = null;
    return block;
  }

  private ensureToolGroup(content: HTMLElement): HTMLElement {
    if (this.activeToolGroup?.isConnected && content.lastElementChild === this.activeToolGroup) return this.activeToolGroup;
    const group = document.createElement('details');
    group.className = 'tool-group';
    group.innerHTML = '<summary></summary><div class="tool-group-body"></div>';
    content.append(group);
    this.activeToolGroup = group;
    return group;
  }

  private addTool(payload: Record<string, unknown>, completed: boolean): void {
    const turn = this.ensureAssistant();
    const content = turn.querySelector('.message-content') as HTMLElement;
    const id = payload.id == null ? '' : String(payload.id);
    const record = id ? this.tools.get(id) : undefined;
    const entry = record?.entry.isConnected ? record.entry : document.createElement('details') as HTMLDetailsElement;
    const isNew = !entry.isConnected;
    const name = String(payload.name ?? entry.dataset.toolName ?? 'tool');
    const args = toolText(payload.arguments ?? entry.dataset.toolArguments).trim();
    let output = toolText(payload.output).trim();
    if (!completed && args) entry.dataset.toolArguments = args;
    // 子 agent 进度行不能被结论覆盖（与桌面同口径）。
    const previous = entry.dataset.toolOutput ?? '';
    if (output && previous) {
      const progress = previous.split('\n').filter(isSubAgentProgressLine).join('\n');
      if (progress && !hasSubAgentProgressLine(output)) output = `${output}\n${progress}`;
    }
    if (output || !previous) entry.dataset.toolOutput = output;
    else output = previous;
    entry.dataset.toolName = name;
    const info = toolOutcomeInfo(payload);
    const startedAt = record?.startedAt ?? Date.now();
    const elapsed = completed ? Date.now() - startedAt : null;
    const timing = elapsed !== null && elapsed >= 1000 ? `${(elapsed / 1000).toFixed(1)}s · ` : '';
    const diff = fileChangeDetail(name, args, output, info, this.labels);
    const view = diff ? null : buildToolView(name, args, output, info, this.viewLabels);
    const failed = completed && toolFailed(info, output);
    const detailBuilder: (() => string) | null = diff
      ? diff.build
      : view
        ? view.html
        : args || output ? () => toolFallbackHtml(args, output, this.labels) : null;
    const changedCount = info.changedFiles?.length ?? 0;
    const status = !completed
      ? this.labels.running
      : view?.summary
        ?? (changedCount > 0 ? this.labels.changedFiles(changedCount) : diff ? this.labels.done : output ? this.labels.lines(output.split('\n').length) : this.labels.done);
    const changeStat = diff
      ? `<span class="tool-changes">${diff.added > 0 ? `<span class="diff-add">+${diff.added}</span>` : ''}${diff.removed > 0 ? `<span class="diff-del">-${diff.removed}</span>` : ''}</span>`
      : '';
    const target = toolTargetText(name, args);
    entry.className = `tool-entry ${completed ? 'tool-done' : 'tool-running'}${detailBuilder ? '' : ' tool-empty'}${failed ? ' tool-failed' : ''}`;
    entry.innerHTML = toolSummaryHtml({
      name, args, output, completed, info, labels: this.labels,
      status, changeStat, timing, failed, hasDetail: detailBuilder !== null,
      targetHtml: target ? `<span class="tool-target" title="${escapeHtml(target)}">${escapeHtml(target)}</span>` : '',
    });
    mountIcons(entry);
    // 折叠优先；唯一例外是文件编辑带 diff（与桌面默认档一致）。
    if (completed) entry.open = Boolean(diff) && this.opts.standaloneEdits;
    this.setDetail(entry, detailBuilder);
    if (id) {
      if (completed) this.tools.delete(id);
      else if (isNew) this.tools.set(id, { id, entry, startedAt });
    }
    if (isNew) {
      if (this.opts.standaloneEdits && STANDALONE_TOOLS.has(name)) {
        content.append(entry);
        this.activeToolGroup = null;
      } else {
        const group = this.ensureToolGroup(content);
        (group.querySelector('.tool-group-body') as HTMLElement).append(entry);
        paintToolGroup(group, this.labels);
      }
      this.activeTextBlock = null;
    } else {
      const group = entry.closest<HTMLElement>('.tool-group');
      if (group && !group.classList.contains('message-process')) paintToolGroup(group, this.labels);
    }
    this.scrollBottom();
  }

  private setDetail(entry: HTMLDetailsElement, build: (() => string) | null): void {
    if (!build) {
      this.detailBuilders.delete(entry);
      entry.querySelector(':scope > .tool-detail')?.remove();
      return;
    }
    this.detailBuilders.set(entry, build);
    if (entry.open) this.revealDetail(entry, true);
  }

  private revealDetail(entry: HTMLDetailsElement, force = false): void {
    const build = this.detailBuilders.get(entry);
    if (!build) return;
    const existing = entry.querySelector<HTMLElement>(':scope > .tool-detail');
    if (existing && !force) return;
    const html = build();
    if (existing) { existing.innerHTML = html; mountIcons(existing); return; }
    entry.insertAdjacentHTML('beforeend', `<div class="tool-detail">${html}</div>`);
    mountIcons(entry);
  }

  private renderBody(block: HTMLElement, text: string): void {
    block.classList.add('md-rendered');
    // 补齐未闭合围栏（流式截断），与桌面 closeOpenFence 同口径。
    const fences = text.match(/^[ \t]{0,3}(```|~~~)/gm) ?? [];
    const closed = fences.length % 2 === 1 ? `${text}\n\`\`\`` : text;
    block.innerHTML = renderMarkdown(closed);
    enhanceCodeBlocks(block);
  }

  private scheduleMd(block: HTMLElement): void {
    this.pendingMd.add(block);
    if (this.mdTimer !== null) return;
    this.mdTimer = setTimeout(() => {
      this.mdTimer = null;
      for (const pending of this.pendingMd) {
        if (pending.isConnected) this.renderBody(pending, this.textRaw.get(pending) ?? '');
      }
      this.pendingMd.clear();
      this.scrollBottom();
    }, 120);
  }

  private scrollBottom(force = false): void {
    const nearBottom = this.root.scrollHeight - this.root.scrollTop - this.root.clientHeight < 120;
    if (force || nearBottom) this.root.scrollTop = this.root.scrollHeight;
  }
}

export { renderMarkdown, enhanceCodeBlocks, mountIcons };