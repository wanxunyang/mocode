/**
 * 设置页的会话归档：只读查看原对话，或把原会话恢复到侧栏。
 *
 * 这里只负责展示与操作状态；归档 gz 的读写、恢复任务都在主进程。查看不是接管，
 * 不会创建任务，也不会把归档从设置里移走。
 */

export type ArchiveSessionView = {
  id: string;
  projectId: string;
  projectName: string;
  createdAt: string;
  model: string;
  firstUser: string;
  archivedAt?: string;
};

export type ArchiveHistoryItem = {
  role: 'user' | 'assistant' | 'tool' | 'summary';
  text: string;
  name?: string;
  arguments?: string;
};

export interface ArchiveSettingsDeps {
  t: (key: string, vars?: Record<string, string | number>) => string;
  icon: (name: string) => string;
  escapeHtml: (value: string) => string;
  list: () => Promise<ArchiveSessionView[]>;
  read: (payload: { projectId: string; sessionId: string }) => Promise<{ ok: boolean; history?: ArchiveHistoryItem[]; message?: string }>;
  restore: (payload: { projectId: string; sessionId: string }) => Promise<{ ok: boolean; message?: string }>;
  onRestored: (result: unknown) => void | Promise<void>;
  toast: (tone: 'success' | 'error' | 'info', message: string) => void;
}

interface ArchiveViewState {
  sessions: ArchiveSessionView[];
  expandedId: string | null;
  history: ArchiveHistoryItem[] | null;
  pending: Set<string>;
}

let deps: ArchiveSettingsDeps | null = null;
const states = new WeakMap<HTMLElement, ArchiveViewState>();

export function initArchiveSettings(next: ArchiveSettingsDeps): void {
  deps = next;
}

function requiredDeps(): ArchiveSettingsDeps {
  if (!deps) throw new Error('archive settings not initialized');
  return deps;
}

function sessionKey(session: Pick<ArchiveSessionView, 'projectId' | 'id'>): string {
  return `${session.projectId}\n${session.id}`;
}

function displayTime(value: string | undefined): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function historyHtml(items: ArchiveHistoryItem[], api: ArchiveSettingsDeps): string {
  if (!items.length) return `<p class="archive-history-empty">${api.escapeHtml(api.t('archiveSettings.noHistory'))}</p>`;
  return items.map((item) => {
    const text = api.escapeHtml(item.text);
    if (item.role === 'tool') {
      const title = api.escapeHtml(item.name || api.t('archiveSettings.roleTool'));
      const args = item.arguments ? `<pre>${api.escapeHtml(item.arguments)}</pre>` : '';
      return `<details class="archive-history-tool"><summary>${title}</summary><div class="archive-history-content">${args}<pre>${text}</pre></div></details>`;
    }
    const roleKey = item.role === 'user'
      ? 'archiveSettings.roleUser'
      : item.role === 'assistant'
        ? 'archiveSettings.roleAssistant'
        : 'archiveSettings.roleSummary';
    return `<div class="archive-history-item archive-history-${item.role}"><span class="archive-history-role">${api.escapeHtml(api.t(roleKey))}</span><div class="archive-history-content">${text}</div></div>`;
  }).join('');
}

function sessionHtml(session: ArchiveSessionView, view: ArchiveViewState, api: ArchiveSettingsDeps): string {
  const key = sessionKey(session);
  const expanded = view.expandedId === key;
  const pending = view.pending.has(key);
  const title = session.firstUser.trim() || session.id;
  const at = displayTime(session.archivedAt || session.createdAt);
  return `<div class="archive-session">
    <div class="settings-row settings-readonly archive-session-row">
      <span class="settings-row-icon">${api.icon('history')}</span>
      <span class="settings-row-body">
        <span class="settings-row-title" title="${api.escapeHtml(title)}">${api.escapeHtml(title)}</span>
        <span class="settings-row-sub" title="${api.escapeHtml(session.projectName)}">${api.escapeHtml(session.projectName)} · ${api.escapeHtml(api.t('archiveSettings.archivedAt', { time: at }))}</span>
      </span>
      <span class="settings-row-actions">
        <button class="settings-action" data-archive-view="${api.escapeHtml(session.id)}" data-archive-project="${api.escapeHtml(session.projectId)}" data-archive-session="${api.escapeHtml(session.id)}" aria-expanded="${expanded}"${pending ? ' disabled' : ''}>${api.escapeHtml(api.t(expanded ? 'archiveSettings.hide' : 'archiveSettings.view'))}</button>
        <button class="settings-action primary" data-archive-restore="${api.escapeHtml(session.id)}" data-archive-project="${api.escapeHtml(session.projectId)}" data-archive-session="${api.escapeHtml(session.id)}"${pending ? ' disabled' : ''}>${api.escapeHtml(api.t('archiveSettings.restore'))}</button>
      </span>
    </div>
    ${expanded && view.history ? `<div class="archive-history" aria-label="${api.escapeHtml(title)}">${historyHtml(view.history, api)}</div>` : ''}
  </div>`;
}

function paint(container: HTMLElement): void {
  const api = requiredDeps();
  const view = states.get(container);
  if (!view) return;
  container.innerHTML = `<div class="settings-block">
    <div class="settings-block-head"><b>${api.escapeHtml(api.t('archiveSettings.title'))}</b><span>${view.sessions.length}</span></div>
    <p class="archive-settings-hint">${api.escapeHtml(api.t('archiveSettings.hint'))}</p>
    ${view.sessions.length
      ? `<div class="settings-list">${view.sessions.map((session) => sessionHtml(session, view, api)).join('')}</div>`
      : `<div class="settings-empty">${api.icon('history')}<div><b>${api.escapeHtml(api.t('archiveSettings.empty'))}</b></div></div>`}
  </div>`;
}

function findSession(view: ArchiveViewState, button: HTMLElement): ArchiveSessionView | undefined {
  const { archiveProject: projectId, archiveSession: sessionId } = button.dataset;
  return view.sessions.find((session) => session.projectId === projectId && session.id === sessionId);
}

function bindActions(container: HTMLElement): void {
  const api = requiredDeps();
  container.querySelectorAll<HTMLButtonElement>('[data-archive-view]').forEach((button) => {
    button.addEventListener('click', async () => {
      const view = states.get(container);
      const session = view && findSession(view, button);
      if (!view || !session) return;
      const key = sessionKey(session);
      if (view.pending.has(key)) return;
      if (view.expandedId === key) {
        view.expandedId = null;
        view.history = null;
        paint(container);
        bindActions(container);
        return;
      }
      view.pending.add(key);
      button.disabled = true;
      try {
        const result = await api.read({ projectId: session.projectId, sessionId: session.id });
        if (!result.ok) {
          api.toast('error', result.message || api.t('archiveSettings.noHistory'));
          return;
        }
        // 若读取期间另一项操作已经重绘，仍使用最新列表，但不再覆盖已删除的行。
        const current = states.get(container);
        if (!current?.sessions.some((item) => sessionKey(item) === key)) return;
        current.expandedId = key;
        current.history = result.history ?? [];
      } catch {
        api.toast('error', api.t('archiveSettings.noHistory'));
        return;
      } finally {
        states.get(container)?.pending.delete(key);
      }
      paint(container);
      bindActions(container);
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-archive-restore]').forEach((button) => {
    button.addEventListener('click', async () => {
      const view = states.get(container);
      const session = view && findSession(view, button);
      if (!view || !session) return;
      const key = sessionKey(session);
      if (view.pending.has(key)) return;
      view.pending.add(key);
      button.disabled = true;
      try {
        const result = await api.restore({ projectId: session.projectId, sessionId: session.id });
        if (!result.ok) {
          api.toast('error', result.message || api.t('archiveSettings.restoreFailed'));
          return;
        }
        const current = states.get(container);
        if (!current) return;
        current.sessions = current.sessions.filter((item) => sessionKey(item) !== key);
        if (current.expandedId === key) { current.expandedId = null; current.history = null; }
        paint(container);
        bindActions(container);
        api.toast('success', api.t('archiveSettings.restored'));
        await api.onRestored(result);
      } catch {
        api.toast('error', api.t('archiveSettings.restoreFailed'));
      } finally {
        const current = states.get(container);
        current?.pending.delete(key);
        if (current && current.pending.size === 0) {
          paint(container);
          bindActions(container);
        }
      }
    });
  });
}

/** 每次进入该分类都重新读索引：外部 retention 与刚刚的删除都会反映在这里。 */
export async function renderArchiveSettings(container: HTMLElement): Promise<void> {
  const api = requiredDeps();
  states.set(container, { sessions: [], expandedId: null, history: null, pending: new Set() });
  try {
    const sessions = await api.list();
    states.set(container, { sessions, expandedId: null, history: null, pending: new Set() });
  } catch {
    container.innerHTML = `<div class="settings-empty">${api.icon('warn')}<div><b>${api.escapeHtml(api.t('archiveSettings.loadFailed'))}</b></div></div>`;
    return;
  }
  paint(container);
  bindActions(container);
}
