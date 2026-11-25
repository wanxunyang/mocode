import { stripVTControlCharacters } from 'node:util';
import { t } from '../i18n/index.js';
import { displayWidth, graphemeAt, padEndDisplay, truncateDisplay } from './render.js';
import { ui } from './theme.js';

const PREVIEW_ROWS = 5;
// 超长粘贴分段查看，避免展开一条消息就挤掉终端滚动缓冲里的其它内容。
const PAGE_ROWS = 200;

type Action = 'toggle' | 'previous' | 'next';

export class UserMessageView {
  private readonly text: string;
  private cols = 0;
  private wrapped: string[] = [];
  private page: number | null = null;
  private readonly actions = new Map<number, Action>();

  constructor(
    text: string,
    private readonly prompt: string,
  ) {
    this.text = stripVTControlCharacters(text)
      .replace(/\r\n?/g, '\n')
      .replace(/\t/g, '    ')
      .replace(/\p{Cc}/gu, (char) => (char === '\n' ? char : ''));
  }

  render(cols: number): string[] {
    const prompt = cols > 3 ? this.prompt : '';
    const indent = ' '.repeat(displayWidth(prompt));
    if (this.cols !== cols) {
      this.cols = cols;
      this.wrapped = wrapRows(this.text, Math.max(1, cols - indent.length));
    }
    const total = this.wrapped.length;
    const lastPage = Math.ceil(total / PAGE_ROWS) - 1;
    if (this.page !== null) this.page = Math.min(this.page, lastPage);
    const page = this.page ?? 0;
    const start = page * PAGE_ROWS;
    const end = this.page === null ? PREVIEW_ROWS : start + PAGE_ROWS;
    const lines: string[] = [];
    this.actions.clear();
    const addText = (from: number, to: number): void => {
      for (let i = from; i < Math.min(to, total); i++) {
        const prefix = lines.length === 0 ? prompt : indent;
        lines.push(`${ui.userBg}${padEndDisplay(truncateDisplay(prefix + this.wrapped[i], cols), cols)}${ui.reset}`);
      }
    };
    const addAction = (action: Action, label: string): void => {
      this.actions.set(lines.length, action);
      lines.push(`${ui.userBg}${ui.accent}${padEndDisplay(truncateDisplay(indent + label, cols), cols)}${ui.reset}`);
    };
    const previewEnd = Math.min(start + PREVIEW_ROWS, end);
    addText(start, previewEnd);
    if (total > PREVIEW_ROWS) {
      addAction('toggle', this.page === null ? t('repl.userMessageMore') : t('repl.userMessageLess'));
    }
    if (page > 0) addAction('previous', t('repl.userMessagePrevious'));
    addText(previewEnd, end);
    if (this.page !== null && page < lastPage) addAction('next', t('repl.userMessageNext'));
    return lines;
  }

  activate(row: number): Action | undefined {
    const action = this.actions.get(row);
    if (action === 'toggle') this.page = this.page === null ? 0 : null;
    if (action === 'previous' && this.page !== null) this.page--;
    if (action === 'next' && this.page !== null) this.page++;
    return action;
  }

  hasAction(row: number): boolean {
    return this.actions.has(row);
  }
}

function wrapRows(text: string, width: number): string[] {
  const rows: string[] = [];
  for (const line of text.split('\n')) {
    let start = 0;
    let used = 0;
    for (let i = 0; i < line.length; ) {
      const cluster = graphemeAt(line, i);
      if (i > start && used + cluster.width > width) {
        rows.push(line.slice(start, i));
        start = i;
        used = 0;
      }
      used += cluster.width;
      i = cluster.end;
    }
    rows.push(line.slice(start));
  }
  return rows;
}
