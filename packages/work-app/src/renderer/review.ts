import { renderUnifiedDiff } from './unified-diff.js';

type Scope = 'staged' | 'all';
export interface ReviewRequest {
  projectId: string;
  repo?: string;
  repos?: string[];
  scope: Scope;
  action: 'preview' | 'start' | 'cancel';
  id: string;
  language?: string;
  fingerprint?: string;
  followUp?: { previousId: string; ignored: number[] };
}
type Status = 'resolved' | 'unresolved' | 'uncertain' | 'ignored';
interface Finding {
  side: 'old' | 'new'; path: string; line: number; priority: number; title: string; body: string;
  status?: Exclude<Status, 'resolved'> | 'new'; evidence?: string; unlocated?: boolean;
}
export interface ReviewReply {
  ok: boolean;
  message?: string;
  files?: string[];
  diff?: string;
  fingerprint?: string;
  stale?: boolean;
  previewChanged?: boolean;
  findings?: Finding[];
  reviewId?: string;
  round?: 1 | 2 | 3;
  checks?: Array<{ index: number; status: Status; evidence: string }>;
}
interface Entry {
  date: Date;
  request: ReviewRequest;
  result: ReviewReply;
  ignored: Set<Finding>;
  priorTitles?: string[];
  selection: number;
}
interface Tree {
  scope: Scope;
  running?: ReviewRequest;
  preview?: ReviewReply;
  sequence: number;
  selection: number;
  error?: string;
  history: Entry[];
  selected?: Entry;
}
// Only the mounted Inspector subscribes. Jobs and their immutable diff survive tab/task switches.
const trees = new Map<string, Tree>();
const selections = new Map<string, { roots: string[]; scope: Scope }>();
let repaint: ((tree: Tree) => void) | undefined;

interface AgentReview {
  projectId: string; ownerId: string; title: string; taskId: string; status: string;
  round: number; scope: string; repos: string[]; summary: string; report?: ReviewReply;
}
const jobs = new Map<string, AgentReview>();
let paintJobs: ((projectId: string) => void) | undefined;
export function updateAgentReview(projectId: string, ownerId: string, title: string, payload: Record<string, unknown>) {
  const { taskId, status, summary, round, repos, scope, report } = payload;
  if (typeof taskId !== 'string' || typeof status !== 'string') return;
  const last = jobs.get(taskId);
  jobs.set(taskId, { projectId, ownerId, title, taskId, status, summary: String(summary ?? ''),
    round: typeof round === 'number' ? round : last?.round ?? 1,
    repos: Array.isArray(repos) ? repos.map(String) : last?.repos ?? [],
    scope: typeof scope === 'string' ? scope : last?.scope ?? '', report: report as ReviewReply | undefined });
  for (const [key, job] of jobs) {
    if (jobs.size <= 64) break;
    if (job.status !== 'running') jobs.delete(key);
  }
  paintJobs?.(projectId);
}

function mountAgentReviews(panel: HTMLElement, projectId: string, tr: (zh: string, en: string) => string) {
  const list = node(panel, 'section');
  const statuses: Record<string, string> = { running: tr('运行中', 'Running'), completed: tr('已完成', 'Completed'),
    cancelled: tr('已取消', 'Cancelled'), failed: tr('失败', 'Failed'), needs_confirmation: tr('需重新确认', 'Confirm again') };
  paintJobs = changed => {
    if (changed !== projectId || !list.isConnected) return;
    const expanded = new Set(Array.from(list.querySelectorAll('details[open]'), el => el.id));
    list.replaceChildren();
    const active = [...jobs.values()].filter(job => job.projectId === projectId).reverse();
    list.hidden = !active.length;
    if (active.length) node(list, 'strong', tr('Agent 后台审查', 'Agent reviews'));
    for (const job of active) {
      const card = node(list, 'article');
      node(card, 'strong', `${job.title} · ${tr(`第 ${job.round} 轮`, `Round ${job.round}`)} · ${statuses[job.status] ?? job.status}`);
      node(card, 'small', `${job.scope} · ${job.repos.join(', ')}`);
      if (job.status === 'running') {
        const cancel = button(card, tr('停止审查', 'Cancel review'), async () => {
          cancel.disabled = true;
          if (!await window.mocode.cancelCodeReview(job.ownerId, job.taskId).catch(() => false)) {
            cancel.disabled = false;
            node(card, 'small', tr('未能取消后台审查', 'Unable to cancel review'));
          }
        });
      } else node(card, 'p', job.summary);
      if (!job.report) continue;
      const report = node(card, 'details');
      report.id = `agent-review-${job.taskId}`;
      report.open = expanded.has(report.id);
      node(report, 'summary', tr('查看审查报告', 'View report'));
      if (job.report.stale) node(report, 'p', tr('快照已过期', 'Snapshot expired')).className = 'review-warning';
      if (job.report.message) node(report, 'small', job.report.message);
      for (const check of job.report.checks ?? []) node(report, 'p', `#${check.index + 1} · ${check.status} · ${check.evidence}`);
      for (const finding of job.report.findings ?? []) {
        const issue = node(report, 'article');
        node(issue, 'strong', `P${finding.priority} · ${finding.title}`);
        node(issue, 'small', finding.unlocated ? finding.path : `${finding.path}:${finding.line}`);
        node(issue, 'p', finding.body);
        if (finding.evidence) node(issue, 'small', finding.evidence);
      }
    }
  };
  paintJobs(projectId);
}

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
    const previous = request.followUp && tree.history.find(item => item.result.reviewId === request.followUp?.previousId);
    tree.selected = {
      date: new Date(), request, result, selection: tree.selection,
      ignored: new Set(result.findings.filter(f => f.status === 'ignored')),
      priorTitles: previous?.result.findings?.map(f => `P${f.priority} · ${f.title}`),
    };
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
  const statusLabel = {
    resolved: tr('已解决', 'Resolved'), unresolved: tr('未解决', 'Unresolved'), uncertain: tr('待确认', 'Uncertain'),
    ignored: tr('已忽略', 'Ignored'), new: tr('新增', 'New'),
  };
  const roundLabel = (round: number) => tr(`第 ${round} 轮`, `Round ${round}`);
  const scopeLabel = (scope: Scope) => scope === 'all' ? tr('全部变更', 'All changes') : tr('仅暂存区', 'Staged only');
  panel.className = 'review-panel';
  panel.textContent = tr('正在读取仓库…', 'Loading repositories…');
  repaint = undefined;
  const response = await window.mocode.reviewRepos(projectId).catch(error => ({ ok: false, repos: [], message: String(error) }));
  if (!panel.isConnected) return;
  panel.replaceChildren();
  mountAgentReviews(panel, projectId, tr);
  if (!response.ok || !response.repos.length) {
    node(panel, 'small', response.message || tr('没有 Git 仓库', 'No Git repository'));
    return;
  }
  const available = response.repos;
  const selection = selections.get(projectId) ?? { roots: [available[0].root], scope: 'staged' };
  selections.set(projectId, selection);
  const picker = node(panel, 'section');
  picker.className = 'review-repositories';
  const header = node(picker, 'div');
  const count = node(header, 'strong');
  const toggle = button(header, '', () => {
    const check = choices.some(item => !item.input.checked);
    for (const item of choices) item.input.checked = check;
    select();
  });
  const list = node(picker, 'section');
  const choices = available.map(repo => {
    const row = node(list, 'label');
    const input = node(row, 'input');
    input.type = 'checkbox';
    input.checked = selection.roots.includes(repo.root);
    input.onchange = select;
    const label = repo.relative || repo.name;
    node(row, 'span', label).title = repo.root;
    return { input, label, root: repo.root, total: node(row, 'small') };
  });
  const body = node(panel, 'section');
  function select() {
    const selected = choices.filter(item => item.input.checked);
    const repos = selected.map(item => item.root);
    const changed = JSON.stringify(selection.roots) !== JSON.stringify(repos);
    selection.roots = repos;
    count.textContent = `${tr('审查仓库', 'Repositories')} · ${repos.length}/${choices.length}`;
    toggle.textContent = repos.length === choices.length ? tr('取消全选', 'Clear all') : tr('全选', 'Select all');
    for (const item of choices) item.total.textContent = '';
    if (!repos.length) {
      repaint = undefined;
      body.replaceChildren();
      node(body, 'small', tr('请选择要审查的仓库。', 'Select repositories to review.'));
      button(body, tr('刷新', 'Refresh'), () => showReview(panel, projectId, language, quote));
      return;
    }
    const key = JSON.stringify([projectId, ...repos]);
    const tree: Tree = trees.get(key) ?? { scope: 'staged', sequence: 0, selection: 0, history: [] };
    trees.set(key, tree);
    if (changed) {
      tree.selection++;
      tree.selected = undefined;
    }
    tree.scope = selection.scope;
    const request = (action: ReviewRequest['action']): ReviewRequest => ({
      projectId, repo: repos[0], repos, language, action, scope: tree.scope, id: crypto.randomUUID(),
    });
    const latest = (scope: Scope) => tree.history.find(item => item.selection === tree.selection && item.request.scope === scope);
    const owner = (path: string) => repos.length === 1 ? 0 : Number(/^@(\d+)\//.exec(path)?.[1]) - 1;
    const localPath = (path: string) => repos.length === 1 ? path : path.replace(/^@\d+\//, '');
    async function preview(scope: Scope) {
      if (tree.running) return;
      const seq = ++tree.sequence;
      selection.scope = tree.scope = scope;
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
      toggle.disabled = !!running;
      for (const choice of choices) choice.input.disabled = !!running;
      for (const scope of ['all', 'staged'] as const) {
        const tab = button(tabs, scopeLabel(scope), () => { tree.selected = latest(scope); void preview(scope); }, !!running);
        tab.setAttribute('aria-pressed', String(tree.scope === scope));
      }
      button(tabs, tr('刷新', 'Refresh'), () => showReview(panel, projectId, language, quote), !!running);
      const view = tree.preview;
      const files = view?.files ?? [];
      const groups = selected.map((repo, index) => {
        const paths = files.filter(path => owner(path) === index);
        repo.total.textContent = view?.ok ? `${paths.length} ${tr('个文件', 'files')}` : '';
        return { repo, paths };
      });
      if (running) {
        node(body, 'strong', tr('正在只读审查…', 'Reviewing (read-only)…'));
        const stop = button(body, tr('停止审查', 'Stop review'), async () => {
          stop.disabled = true;
          const reply = await call({ ...request('cancel'), id: running.id });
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
        if (repos.length > 1) node(body, 'strong', tr(`已选 ${repos.length} 个仓库 · ${files.length} 个文件`, `${repos.length} repositories · ${files.length} files`));
        for (const { repo, paths } of groups) {
          if (!paths.length) continue;
          const details = node(body, 'details');
          node(details, 'summary', `${repo.label} · ${paths.length} ${tr('个文件', 'files')}`);
          for (const file of paths) node(details, 'small', localPath(file));
        }
      }
      const lastEntry = latest(tree.scope);
      const ready = !!view?.ok && !!view.fingerprint && files.length > 0;
      if (lastEntry && ready) {
        const { result, ignored } = lastEntry;
        const previousId = result.reviewId;
        const round = result.round ?? 1;
        const blockers = result.findings!.some(f => f.priority <= 1 && !ignored.has(f));
        const same = view.fingerprint === result.fingerprint;
        if (same) node(body, 'small', tr('快照未变，已有审查结果。修改后请刷新。', 'Snapshot unchanged. Refresh after edits.'));
        if (previousId && round < 3 && (round === 1 || blockers)) {
          const label = round === 1 ? tr('复核并查漏', 'Verify and rescan') : tr('仅复核 P0/P1', 'Verify P0/P1 only');
          if (tree.selected !== lastEntry) node(body, 'small', tr('复核基于此范围的最新记录。', 'Follow-up uses the latest review in this scope.'));
          button(body, `${roundLabel(round + 1)} · ${label}`, () => start(tree, {
            ...request('start'), followUp: {
              previousId,
              ignored: result.findings!.flatMap((f, index) => ignored.has(f) ? [index] : []),
            },
          }), same).className = 'review-start';
        }
      }
      const full = lastEntry ? tr('重新完整审查', 'Restart full review') : tr('开始只读审查', 'Start read-only review');
      const fullButton = button(body, full, () => start(tree, request('start')), !ready);
      if (!lastEntry) fullButton.className = 'review-start';
      if (tree.error) node(body, 'p', tree.error).className = 'review-warning';
      if (!tree.history.length) return;
      const history = node(body, 'select');
      history.setAttribute('aria-label', tr('审查历史', 'Review history'));
      node(history, 'option', tr('本次运行的审查记录', 'Review history this session')).value = '';
      for (const entry of tree.history) {
        const option = node(history, 'option', `${entry.date.toLocaleString(language)} · ${scopeLabel(entry.request.scope)} · ${roundLabel(entry.result.round ?? 1)}`);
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
      const quotable = open.filter(f => !f.unlocated);
      if (result.message) node(body, 'p', result.message).className = 'review-warning';
      if (quotable.length < open.length) node(body, 'p', tr('定位待确认的问题不参与引用，请人工核对。', 'Check unlocated findings manually. They are excluded from quotes.')).className = 'review-warning';
      if (!stale && entry === lastEntry && !result.message) {
        const round = result.round ?? 1;
        const blockers = open.some(f => f.priority <= 1);
        const advice = !open.length ? tr('建议结束审查', 'Ready to end review')
          : round === 3 ? tr('已达三轮，请人工确认剩余问题', 'Round limit reached. Check remaining issues manually')
          : blockers ? tr('请先处理 P0/P1，修改后刷新复核', 'Address P0/P1, then refresh to verify')
          : round === 2 ? tr('无待处理的 P0/P1，请确认剩余问题后结束审查', 'No open P0/P1. Decide on remaining issues before ending')
          : tr('修改后请刷新，复核修复并查漏', 'After edits, refresh to verify fixes and rescan');
        node(body, 'strong', `${roundLabel(round)} · ${advice}`);
      }
      if (result.checks?.length) {
        const checks = node(body, 'details');
        const resolved = result.checks.filter(check => check.status === 'resolved').length;
        node(checks, 'summary', tr(`上轮复核 · ${resolved}/${result.checks.length} 已解决`, `Prior findings · ${resolved}/${result.checks.length} resolved`));
        for (const check of result.checks) {
          const item = node(checks, 'article');
          node(item, 'strong', `${statusLabel[check.status]} · ${entry.priorTitles?.[check.index] ?? `#${check.index + 1}`}`);
          node(item, 'p', check.evidence);
        }
      }
      const formatQuote = (finding: Finding) => {
        const repo = selected[owner(finding.path)];
        const payload = { ...finding, repository: repo.root, path: localPath(finding.path) };
        return `\n[Review · ${scopeLabel(entry.request.scope)} · ${repo.label}]\n${JSON.stringify(payload, null, 2)}\n`;
      };
      if (findings.length || !result.message) node(body, 'strong', findings.length ? `${open.length} ${tr('个待处理问题', 'open findings')}` : tr('未发现问题', 'No findings'));
      if (quotable.length) {
        button(body, tr('全部加入输入区', 'Quote all in chat'), () => quote(quotable.map(formatQuote).join('')), stale);
      }
      const cards = new Map<number, HTMLElement>();
      for (const finding of findings) {
        const index = owner(finding.path);
        let group = cards.get(index);
        if (!group) {
          group = node(body, 'section');
          group.className = 'review-finding-group';
          cards.set(index, group);
          if (repos.length > 1) node(group, 'strong', selected[index].label);
        }
        const card = node(group, 'article');
        const skip = ignored.has(finding);
        const status = skip ? statusLabel.ignored : finding.status === 'ignored' ? statusLabel.uncertain : statusLabel[finding.status ?? 'new'];
        node(card, 'strong', `${status} · P${finding.priority} · ${finding.title}`);
        const path = localPath(finding.path);
        node(card, 'small', finding.unlocated ? `${path} · ${tr('定位待确认', 'Location unverified')}` : `${path}:${finding.line}`);
        if (!skip) {
          node(card, 'p', finding.body);
          if (finding.evidence && finding.status !== 'ignored') node(card, 'small', finding.evidence);
        }
        const actions = node(card, 'div');
        if (!skip && !finding.unlocated) {
          const diff = node(card, 'section');
          diff.hidden = true;
          button(actions, 'Diff', () => {
            diff.hidden = !diff.hidden;
            if (!diff.hidden) locate(diff, result.diff || '', finding, tr('无法定位对应差异行', 'Diff line unavailable'));
          });
        }
        if (!skip && !finding.unlocated) button(actions, tr('引用到输入框', 'Quote in chat'), () => quote(formatQuote(finding)), stale);
        button(actions, skip ? tr('恢复', 'Restore') : tr('忽略', 'Ignore'), () => {
          if (skip) ignored.delete(finding); else ignored.add(finding);
          repaint?.(tree);
        });
      }
    };
    if (tree.running) repaint(tree);
    else void preview(tree.scope);
  }
  select();
}
