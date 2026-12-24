import { renderUnifiedDiff } from './unified-diff.js';

type Scope = 'staged' | 'all';
export interface ReviewRequest {
  projectId: string;
  repo?: string;
  scope: Scope;
  action: 'preview' | 'start' | 'cancel';
  id: string;
  language?: string;
  fingerprint?: string;
}
interface Finding { side: 'old' | 'new'; path: string; line: number; priority: number; title: string; body: string }
export interface ReviewReply {
  ok: boolean;
  message?: string;
  files?: string[];
  diff?: string;
  fingerprint?: string;
  stale?: boolean;
  previewChanged?: boolean;
  findings?: Finding[];
}
interface Entry {
  date: Date;
  request: ReviewRequest;
  result: ReviewReply;
  ignored: Set<Finding>;
}
interface Tree {
  scope: Scope;
  running?: ReviewRequest;
  preview?: ReviewReply;
  sequence: number;
  error?: string;
  history: Entry[];
  selected?: Entry;
}
// Only the mounted Inspector subscribes. Jobs and their immutable diff survive tab/task switches.
const trees = new Map<string, Tree>();
const selectedRoots = new Map<string, string>();
let repaint: ((tree: Tree) => void) | undefined;

async function call(request: ReviewRequest): Promise<ReviewReply> {
  try { return await window.mocode.review(request); }
  catch (error) { return { ok: false, message: String(error) }; }
}

async function start(tree: Tree, request: ReviewRequest): Promise<void> {
  if (tree.running) return;
  tree.running = request;
  const snapshot = tree.preview;
  tree.error = undefined;
  repaint?.(tree);
  const result = await call({ ...request, fingerprint: snapshot?.fingerprint });
  if (tree.running !== request) return;
  tree.running = undefined;
  if (result.previewChanged) {
    tree.preview = { ok: true, files: result.files, fingerprint: result.fingerprint, diff: result.diff };
    tree.error = result.message;
  } else if (result.ok && result.findings) {
    if (snapshot?.fingerprint && snapshot.fingerprint === result.fingerprint) result.diff ??= snapshot.diff;
    tree.selected = { date: new Date(), request, result, ignored: new Set() };
    tree.history.unshift(tree.selected);
    tree.history.length = Math.min(tree.history.length, 10);
  } else tree.error = result.message || 'Review failed';
  repaint?.(tree);
}

function node<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, text = '') {
  const item = document.createElement(tag);
  item.textContent = text;
  parent.append(item);
  return item;
}
function button(parent: HTMLElement, label: string, click: () => void, disabled = false) {
  const item = node(parent, 'button', label);
  item.type = 'button';
  item.disabled = disabled;
  item.onclick = click;
  return item;
}

function locate(parent: HTMLElement, diff: string, finding: Finding, unavailable: string) {
  const part = diff.split(/^\s*(?=diff --git )/m).find(section => {
    const header = section.split(/^@@/m, 1)[0] ?? '';
    return header.split('\n').some(line => line.replace(/\t$/, '') === `+++ b/${finding.path}`
      || (line === `--- a/${finding.path}` && header.includes('+++ /dev/null')));
  });
  const html = part && renderUnifiedDiff(part, { hideFileHeaders: true, moreLines: n => `… +${n}` });
  if (!html) { parent.textContent = unavailable; return; }
  parent.innerHTML = html;
  const cells = parent.querySelectorAll(finding.side === 'old' ? '.old .ln' : '.new .ln');
  const row = Array.from(cells).find(cell => cell.textContent === String(finding.line))?.closest('tr');
  if (row) {
    row.classList.add('review-line');
    row.scrollIntoView({ block: 'nearest' });
  } else node(parent, 'small', unavailable);
}

export async function showReview(panel: HTMLElement, projectId: string, language: string, quote: (text: string) => void) {
  const tr = (zh: string, en: string) => language === 'en-US' ? en : zh;
  const scopeLabel = (scope: Scope) => scope === 'all' ? tr('全部变更', 'All changes') : tr('仅暂存区', 'Staged only');
  panel.className = 'review-panel';
  panel.textContent = tr('正在读取仓库…', 'Loading repositories…');
  repaint = undefined;
  const response = await window.mocode.reviewRepos(projectId).catch(error => ({ ok: false, repos: [], message: String(error) }));
  if (!panel.isConnected) return;
  if (!response.ok || !response.repos.length) {
    panel.textContent = response.message || tr('没有 Git 仓库', 'No Git repository');
    return;
  }
  panel.replaceChildren();
  const picker = node(panel, 'select');
  picker.setAttribute('aria-label', tr('仓库', 'Repository'));
  for (const repo of response.repos) node(picker, 'option', repo.relative || repo.name).value = repo.root;
  const last = selectedRoots.get(projectId);
  if (last && response.repos.some(repo => repo.root === last)) picker.value = last;
  const body = node(panel, 'section');
  function select() {
    const repo = picker.value;
    selectedRoots.set(projectId, repo);
    const tree: Tree = trees.get(repo) ?? { scope: 'staged', sequence: 0, history: [] };
    trees.set(repo, tree);
    const request = (action: ReviewRequest['action']): ReviewRequest => ({
      projectId, repo, language, action, scope: tree.scope, id: crypto.randomUUID(),
    });
    async function preview(scope: Scope) {
      if (tree.running) return;
      const seq = ++tree.sequence;
      tree.scope = scope;
      tree.preview = undefined;
      tree.error = undefined;
      repaint?.(tree);
      const result = await call(request('preview'));
      if (seq !== tree.sequence) return;
      tree.preview = result;
      repaint?.(tree);
    }
    repaint = changed => {
      if (changed !== tree || !panel.isConnected) return;
      body.replaceChildren();
      const tabs = node(body, 'div');
      const running = tree.running;
      for (const scope of ['all', 'staged'] as const) {
        const tab = button(tabs, scopeLabel(scope), () => { tree.selected = undefined; void preview(scope); }, !!running);
        tab.setAttribute('aria-pressed', String(tree.scope === scope));
      }
      button(tabs, tr('刷新', 'Refresh'), () => preview(tree.scope), !!running);
      const view = tree.preview;
      const files = view?.files ?? [];
      if (running) {
        node(body, 'strong', tr('正在只读审查…', 'Reviewing (read-only)…'));
        const stop = button(body, tr('停止审查', 'Stop review'), async () => {
          stop.disabled = true;
          const reply = await call({ ...running, action: 'cancel' });
          if (tree.running !== running) return;
          if (reply.ok) tree.running = undefined;
          tree.error = reply.message;
          repaint?.(tree);
        });
        return;
      }
      if (!view) node(body, 'small', tr('正在读取变更…', 'Loading changes…'));
      else if (!view.ok || !files.length) node(body, 'small', view.message || tr('没有可审查的变更', 'No changes to review'));
      else {
        const details = node(body, 'details');
        node(details, 'summary', `${files.length} ${tr('个文件', 'files')}`);
        for (const file of files) node(details, 'small', file);
      }
      button(body, tr('开始只读审查', 'Start read-only review'), () => start(tree, request('start')), !view?.ok || !files.length).className = 'review-start';
      if (tree.error) node(body, 'p', tree.error).className = 'review-warning';
      if (!tree.history.length) return;
      const history = node(body, 'select');
      history.setAttribute('aria-label', tr('审查历史', 'Review history'));
      node(history, 'option', tr('本次运行的审查记录', 'Review history this session')).value = '';
      for (const entry of tree.history) {
        const option = node(history, 'option', `${entry.date.toLocaleString(language)} · ${scopeLabel(entry.request.scope)} · ${entry.result.findings!.length}`);
        option.value = entry.request.id;
        option.selected = tree.selected === entry;
      }
      history.onchange = () => {
        tree.selected = tree.history.find(item => item.request.id === history.value);
        if (tree.selected && tree.selected.request.scope !== tree.scope) void preview(tree.selected.request.scope);
        else repaint?.(tree);
      };
      const entry = tree.selected;
      if (!entry) return;
      const { result, ignored } = entry;
      const stale = result.stale || !view?.fingerprint || view.fingerprint !== result.fingerprint;
      if (stale) node(body, 'p', tr('此记录可能已过期，请重新审查。', 'This review may be stale. Review again.')).className = 'review-warning';
      const findings = result.findings!;
      const open = findings.filter(finding => !ignored.has(finding));
      const formatQuote = (finding: Finding) =>
        `\n[Review · ${scopeLabel(entry.request.scope)} · ${picker.selectedOptions[0]?.textContent}]\n${JSON.stringify(finding, null, 2)}\n`;
      node(body, 'strong', findings.length ? `${open.length} ${tr('个待处理问题', 'open findings')}` : tr('未发现问题', 'No findings'));
      if (open.length) {
        button(body, tr('全部加入输入区', 'Quote all in chat'), () => quote(open.map(formatQuote).join('')), stale);
      }
      for (const finding of findings) {
        const card = node(body, 'article');
        const skip = ignored.has(finding);
        node(card, 'strong', `P${finding.priority} · ${finding.title}`);
        node(card, 'small', `${finding.path}:${finding.line}`);
        if (!skip) node(card, 'p', finding.body);
        const actions = node(card, 'div');
        if (!skip) {
          const diff = node(card, 'section');
          diff.hidden = true;
          button(actions, 'Diff', () => {
            diff.hidden = !diff.hidden;
            if (!diff.hidden) locate(diff, result.diff || '', finding, tr('无法定位对应差异行', 'Diff line unavailable'));
          });
          button(actions, tr('引用到输入框', 'Quote in chat'), () => quote(formatQuote(finding)), stale);
        }
        button(actions, skip ? tr('恢复', 'Restore') : tr('忽略', 'Ignore'), () => {
          if (skip) ignored.delete(finding); else ignored.add(finding);
          repaint?.(tree);
        });
      }
    };
    if (tree.running) repaint(tree);
    else void preview(tree.scope);
  }
  picker.onchange = select;
  select();
}
