/**
 * 侧栏「定时任务」页：列表 + 可视化频率/时间配置 + 运行记录。
 *
 * 时间配置走结构化表单（频率 / 时间 / 星期 / 每月几号），Cron 只在「自定义」里出现，
 * 与 Codex Automations、WorkBuddy 自动化的做法一致：绝大多数用户只需要「每天 9:00」。
 * 表单每次结构变化都整页重绘，草稿状态存在模块里，所以已输入内容不会丢。
 */
import { cronFromTiming, nextRunAt, timingFromCron, type ScheduleTiming } from '../schedule-cron.js';
import { getLang, type LocaleKey } from '../i18n/index.js';

export interface ScheduleRecordView {
  id: string;
  name: string;
  prompt: string;
  cron: string;
  enabled: boolean;
  projectId: string;
  projectRoot: string;
  notifyEmail: boolean;
  createdAt: string;
  lastRunAt?: string;
  /** 绑定的对话（会话 id）：触发时在这条对话里追加一轮，不新建任务。 */
  sessionId?: string;
}

/** 可绑定的对话（来自该空间的历史会话列表）。 */
export interface ScheduleSessionView {
  id: string;
  firstUser: string;
  createdAt: string;
  lastActiveAt?: string;
}

export interface ScheduleRunView {
  id: string;
  scheduleId: string;
  taskId: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  startedAt: string;
  finishedAt?: string;
  error?: string;
  notification?: 'sent' | 'skipped' | 'failed';
}

export interface SchedulesViewApi {
  list(): Promise<unknown[]>;
  save(payload: Record<string, unknown>): Promise<unknown>;
  remove(id: string): Promise<boolean>;
  toggle(id: string, enabled: boolean): Promise<unknown>;
  runNow(id: string): Promise<unknown>;
  runs(id: string): Promise<unknown[]>;
}

export interface SchedulesViewDeps {
  t(key: LocaleKey, vars?: Record<string, string | number>): string;
  escapeHtml(value: string): string;
  icon(name: string): string;
  projects: Array<{ id: string; name: string }>;
  selectedProjectId?: string;
  /** 当前仍然存在的任务 id：运行记录里指向一个已删任务时不能给「查看任务」入口。 */
  taskIds: Set<string>;
  /** 某个空间里可绑定的对话。按需取：表单里换空间时要能立刻拿到新空间的列表。 */
  sessions(projectId: string): Promise<ScheduleSessionView[]>;
  /** 已绑定对话的显示名（sessionId → 首条用户消息）。列表卡片用它说明「绑在哪条对话上」。 */
  sessionLabels: Record<string, string>;
  api: SchedulesViewApi;
  notify(level: 'info' | 'success' | 'warn' | 'error', text: string): void;
  openTask(taskId: string): void;
  confirm(message: string): boolean;
}

interface Draft {
  id?: string;
  name: string;
  prompt: string;
  projectId: string;
  /** 绑定的对话（会话 id）；空串 = 每次触发新建任务。 */
  sessionId: string;
  notifyEmail: boolean;
  /** 编辑时沿用原状态：改内容不该顺手把暂停的任务重新启用。 */
  enabled: boolean;
  timing: ScheduleTiming;
}

const DEFAULT_TIMING: ScheduleTiming = { frequency: 'daily', hour: 9, minute: 0, weekdays: [1], dayOfMonth: 1, cron: '0 9 * * *' };

let draft: Draft | null = null;
let expandedRunsId: string | null = null;
let formError: string | null = null;

const pad = (value: number): string => String(value).padStart(2, '0');

function formatClock(hour: number, minute: number): string {
  return `${pad(hour)}:${pad(minute)}`;
}

/** 「今天 09:00」「明天 09:00」「3月5日 09:00」。跨年带上年份。 */
function formatMoment(date: Date, t: SchedulesViewDeps['t'], now = new Date()): string {
  const clock = formatClock(date.getHours(), date.getMinutes());
  const sameDay = (a: Date, b: Date): boolean =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(date, now)) return `${t('schedule.today')} ${clock}`;
  const tomorrow = new Date(now.getTime());
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (sameDay(date, tomorrow)) return `${t('schedule.tomorrow')} ${clock}`;
  const month = date.getMonth() + 1;
  const day = date.getDate();
  if (date.getFullYear() !== now.getFullYear()) return `${date.getFullYear()}/${month}/${day} ${clock}`;
  return getLang() === 'en-US' ? `${month}/${day} ${clock}` : `${month}月${day}日 ${clock}`;
}

/** 频率描述（每周的星期名走 i18n，其它走 desc.* 模板）。 */
function describe(record: ScheduleTiming, t: SchedulesViewDeps['t']): string {
  const time = formatClock(record.hour, record.minute);
  switch (record.frequency) {
    case 'hourly':
      return t('schedule.desc.hourly', { minute: record.minute });
    case 'daily':
      return t('schedule.desc.daily', { time });
    case 'weekdays':
      return t('schedule.desc.weekdays', { time });
    case 'weekly': {
      const days = [...new Set(record.weekdays)].sort((a, b) => a - b)
        .map((day) => t(`schedule.weekday.${day}` as LocaleKey)).join(t('schedule.weekdayJoin'));
      return t('schedule.desc.weekly', { days, time });
    }
    case 'monthly':
      return t('schedule.desc.monthly', { day: record.dayOfMonth, time });
    case 'custom':
      return t('schedule.desc.custom', { cron: record.cron });
  }
}

/** 已有任务卡片的副标题：频率描述 + 工作空间。 */
function describeRecord(record: ScheduleRecordView, deps: SchedulesViewDeps): string {
  return describe(timingFromCron(record.cron), deps.t);
}

function workspaceName(record: ScheduleRecordView, deps: SchedulesViewDeps): string {
  if (!record.projectId) return deps.t('schedule.workspaceStandalone');
  return deps.projects.find((project) => project.id === record.projectId)?.name ?? record.projectRoot;
}

function statusPill(record: ScheduleRecordView, deps: SchedulesViewDeps): string {
  return record.enabled
    ? `<span class="schedule-pill on">${deps.t('schedule.enabled')}</span>`
    : `<span class="schedule-pill off">${deps.t('schedule.paused')}</span>`;
}

function nextRunLine(record: ScheduleRecordView, deps: SchedulesViewDeps): string {
  const next = record.enabled ? nextRunAt(record.cron) : null;
  if (!next) return record.enabled ? deps.t('schedule.nextRunNever') : deps.t('schedule.nextRunPast');
  return deps.t('schedule.nextRun', { when: formatMoment(next, deps.t) });
}

function runStatusLabel(status: ScheduleRunView['status'], deps: SchedulesViewDeps): string {
  return deps.t(`schedule.status.${status}` as LocaleKey);
}

function runStatusClass(status: ScheduleRunView['status']): string {
  return status === 'succeeded' ? 'ok' : status === 'failed' ? 'fail' : status === 'running' ? 'running' : 'muted';
}

function runDuration(run: ScheduleRunView): string {
  if (!run.finishedAt) return '';
  const ms = new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

function runsHtml(runs: ScheduleRunView[], deps: SchedulesViewDeps): string {
  if (!runs.length) return `<div class="schedule-runs-empty">${deps.t('schedule.noRuns')}</div>`;
  return `<div class="schedule-runs">${runs.slice(0, 10).map((run) => `
    <div class="schedule-run">
      <span class="schedule-run-status ${runStatusClass(run.status)}"></span>
      <span class="schedule-run-body">
        <b>${runStatusLabel(run.status, deps)}</b>
        <span class="schedule-run-meta">${deps.escapeHtml(formatMoment(new Date(run.startedAt), deps.t))}${runDuration(run) ? ` · ${runDuration(run)}` : ''}${run.notification === 'sent' ? ` · ${deps.t('schedule.notify.sent')}` : run.notification === 'failed' ? ` · ${deps.t('schedule.notify.failed')}` : ''}</span>
        ${run.error ? `<span class="schedule-run-error">${deps.escapeHtml(run.error)}</span>` : ''}
      </span>
      ${deps.taskIds.has(run.taskId)
        // 任务已经不在了（被删 / 被当成空草稿收走）：按钮点了只会打开一个空白会话，
        // 所以直接说明「任务已删除」，而不是给一个跳不过去的入口。
        ? `<button class="schedule-link" data-schedule-task="${deps.escapeHtml(run.taskId)}">${deps.t('schedule.runTask')}</button>`
        : `<span class="schedule-run-gone">${deps.t('schedule.taskGone')}</span>`}
    </div>`).join('')}</div>`;
}

function cardHtml(record: ScheduleRecordView, runs: ScheduleRunView[] | null, deps: SchedulesViewDeps): string {
  const expanded = expandedRunsId === record.id;
  return `<article class="schedule-card${record.enabled ? '' : ' is-paused'}">
    <div class="schedule-card-main">
      <div class="schedule-card-title">${deps.escapeHtml(record.name)}${statusPill(record, deps)}</div>
      <div class="schedule-card-meta">${deps.escapeHtml(describeRecord(record, deps))}</div>
      <div class="schedule-card-meta">${record.projectId ? deps.icon('folder') : deps.icon('home')}<span>${deps.escapeHtml(workspaceName(record, deps))}</span></div>
      <div class="schedule-card-next">${deps.icon('clock')}<span>${deps.escapeHtml(nextRunLine(record, deps))}</span></div>
      ${record.sessionId ? `<div class="schedule-card-next muted">${deps.icon('branch')}<span>${deps.escapeHtml(deps.sessionLabels[record.sessionId] ?? record.sessionId.slice(0, 8))}</span></div>` : ''}
      ${record.lastRunAt ? `<div class="schedule-card-next muted">${deps.t('schedule.lastRun', { when: formatMoment(new Date(record.lastRunAt), deps.t) })}</div>` : `<div class="schedule-card-next muted">${deps.t('schedule.neverRun')}</div>`}
    </div>
    <div class="schedule-card-actions">
      <button class="settings-action primary" data-schedule-run="${deps.escapeHtml(record.id)}">${deps.icon('bolt')}${deps.t('schedule.runNow')}</button>
      <button class="settings-action" data-schedule-edit="${deps.escapeHtml(record.id)}">${deps.icon('edit')}${deps.t('schedule.edit')}</button>
      <button class="settings-action" data-schedule-toggle="${deps.escapeHtml(record.id)}">${record.enabled ? deps.t('schedule.disable') : deps.t('schedule.enable')}</button>
      <button class="settings-action" data-schedule-runs="${deps.escapeHtml(record.id)}">${expanded ? deps.t('schedule.collapseRuns') : deps.t('schedule.expandRuns')}</button>
      <button class="settings-action danger" data-schedule-delete="${deps.escapeHtml(record.id)}">${deps.t('schedule.delete')}</button>
    </div>
    ${expanded ? runsHtml(runs ?? [], deps) : ''}
  </article>`;
}

function segmented(timing: ScheduleTiming, deps: SchedulesViewDeps): string {
  const options: Array<[ScheduleTiming['frequency'], LocaleKey]> = [
    ['hourly', 'schedule.hourly'],
    ['daily', 'schedule.daily'],
    ['weekdays', 'schedule.weekdays'],
    ['weekly', 'schedule.weekly'],
    ['monthly', 'schedule.monthly'],
    ['custom', 'schedule.custom'],
  ];
  return `<div class="schedule-seg" role="radiogroup">${options.map(([value, key]) =>
    `<button type="button" role="radio" aria-checked="${timing.frequency === value}" class="${timing.frequency === value ? 'active' : ''}" data-schedule-freq="${value}">${deps.t(key)}</button>`).join('')}</div>`;
}

function timeField(timing: ScheduleTiming, deps: SchedulesViewDeps): string {
  if (timing.frequency === 'hourly') {
    return `<label class="schedule-field"><span>${deps.t('schedule.minuteOfHour')}</span><input class="field-input" type="number" min="0" max="59" step="1" value="${timing.minute}" data-schedule-minute="1" /></label>`;
  }
  if (timing.frequency === 'custom') return '';
  const controls: string[] = [`<label class="schedule-field"><span>${deps.t('schedule.time')}</span><input class="field-input" type="time" value="${formatClock(timing.hour, timing.minute)}" data-schedule-time="1" /></label>`];
  if (timing.frequency === 'weekly') {
    const days = [1, 2, 3, 4, 5, 6, 0];
    controls.push(`<div class="schedule-weekdays">${days.map((day) =>
      `<button type="button" class="schedule-weekday${timing.weekdays.includes(day) ? ' active' : ''}" data-schedule-weekday="${day}">${deps.t(`schedule.weekday.${day}` as LocaleKey)}</button>`).join('')}</div>`);
  }
  if (timing.frequency === 'monthly') {
    controls.push(`<label class="schedule-field"><span>${deps.t('schedule.dayOfMonth')}</span><input class="field-input" type="number" min="1" max="31" step="1" value="${timing.dayOfMonth}" data-schedule-dom="1" /></label>`);
  }
  return controls.join('');
}

function previewHtml(timing: ScheduleTiming, deps: SchedulesViewDeps): string {
  let cron: string;
  try {
    cron = cronFromTiming(timing);
  } catch {
    return `<div class="schedule-preview error">${deps.t('schedule.error.cron')}</div>`;
  }
  const next = nextRunAt(cron);
  if (!next) return `<div class="schedule-preview error">${deps.t('schedule.nextRunNever')}</div>`;
  return `<div class="schedule-preview">${deps.icon('clock')}<span>${deps.escapeHtml(deps.t('schedule.nextRun', { when: formatMoment(next, deps.t) }))}</span><code>${deps.escapeHtml(cron)}</code></div>`;
}

function formHtml(deps: SchedulesViewDeps, sessions: ScheduleSessionView[]): string {
  if (!draft) return '';
  const editing = Boolean(draft.id);
  const workspaceOptions = [`<option value="">${deps.t('schedule.workspaceStandalone')}</option>`, ...deps.projects.map((project) =>
    `<option value="${deps.escapeHtml(project.id)}"${project.id === draft!.projectId ? ' selected' : ''}>${deps.escapeHtml(project.name)}</option>`)].join('');
  // 只在选中了空间时才谈「绑定哪条对话」：不绑定空间的任务跑在 scratch 里，没有会话可绑。
  const sessionOptions = [`<option value="">${deps.t('schedule.sessionNew')}</option>`, ...sessions.map((session) => {
    const label = (session.firstUser || '').replace(/\s+/g, ' ').trim().slice(0, 60) || session.id;
    const when = session.lastActiveAt ?? session.createdAt;
    return `<option value="${deps.escapeHtml(session.id)}"${session.id === draft!.sessionId ? ' selected' : ''}>${deps.escapeHtml(when ? `${label} · ${formatMoment(new Date(when), deps.t)}` : label)}</option>`;
  })].join('');
  return `<form class="schedule-form" id="schedule-form">
    <div class="schedule-form-head">${deps.icon('clock')}<b>${editing ? deps.t('schedule.edit') : deps.t('schedule.create')}</b></div>
    <label class="schedule-field"><span>${deps.t('schedule.name')}</span><input class="field-input" name="name" maxlength="80" placeholder="${deps.t('schedule.namePlaceholder')}" value="${deps.escapeHtml(draft.name)}" data-schedule-name="1" /></label>
    <label class="schedule-field"><span>${deps.t('schedule.workspace')}</span><select class="field-input" data-schedule-project="1">${workspaceOptions}</select></label>
    ${draft.projectId
      ? `<label class="schedule-field"><span>${deps.t('schedule.session')}</span><select class="field-input" data-schedule-session="1">${sessionOptions}</select>
        <span class="schedule-hint">${deps.escapeHtml(deps.t('schedule.sessionHint'))}</span></label>`
      : ''}
    <div class="schedule-field"><span>${deps.t('schedule.frequency')}</span>${segmented(draft.timing, deps)}</div>
    ${draft.timing.frequency === 'custom'
      ? `<label class="schedule-field"><span>${deps.t('schedule.cron')}</span><input class="field-input" value="${deps.escapeHtml(draft.timing.cron)}" placeholder="${deps.t('schedule.cronPlaceholder')}" data-schedule-cron="1" /></label>`
      : ''}
    <div class="schedule-field-row">${timeField(draft.timing, deps)}</div>
    ${previewHtml(draft.timing, deps)}
    <label class="schedule-field"><span>${deps.t('schedule.prompt')}</span><textarea class="field-input" rows="4" placeholder="${deps.t('schedule.promptPlaceholder')}" data-schedule-prompt="1">${deps.escapeHtml(draft.prompt)}</textarea></label>
    <label class="schedule-check"><input type="checkbox" data-schedule-notify="1"${draft.notifyEmail ? ' checked' : ''} /><span>${deps.t('schedule.notifyEmail')}</span></label>
    ${formError ? `<div class="schedule-error">${deps.escapeHtml(formError)}</div>` : ''}
    <div class="schedule-form-actions">
      <button class="btn-primary" type="submit">${deps.t('schedule.save')}</button>
      <button class="btn-ghost" type="button" data-schedule-cancel="1">${deps.t('schedule.cancel')}</button>
    </div>
  </form>`;
}
function emptyStateHtml(deps: SchedulesViewDeps): string {
  return `<div class="schedule-empty">${deps.icon('clock')}<b>${deps.t('schedule.empty')}</b><span>${deps.t('schedule.subtitle')}</span><button class="btn-primary" type="button" data-schedule-new="1">${deps.t('schedule.createFirst')}</button></div>`;
}

function syncDraftFromInput(target: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement): void {
  if (!draft) return;
  const el = target;
  if (el.dataset.scheduleName) draft.name = el.value;
  else if (el.dataset.scheduleProject !== undefined) {
    // 换了空间，绑定的对话必然跟着失效（会话属于空间）：清空，让用户重新选。
    if (draft.projectId !== el.value) draft.sessionId = '';
    draft.projectId = el.value;
  }
  else if (el.dataset.scheduleSession !== undefined) draft.sessionId = el.value;
  else if (el.dataset.schedulePrompt) draft.prompt = el.value;
  else if (el.dataset.scheduleCron) draft.timing.cron = el.value;
  else if (el.dataset.scheduleMinute) draft.timing.minute = Number(el.value);
  else if (el.dataset.scheduleDom) draft.timing.dayOfMonth = Number(el.value);
  else if (el.dataset.scheduleTime) {
    const [hour, minute] = el.value.split(':').map(Number);
    if (Number.isInteger(hour)) draft.timing.hour = hour;
    if (Number.isInteger(minute)) draft.timing.minute = minute;
  }
}

export async function renderSchedulesView(host: HTMLElement, deps: SchedulesViewDeps): Promise<void> {
  const raw = await deps.api.list() as ScheduleRecordView[];
  const records = raw.filter((item) => item && typeof item.id === 'string');
  // 「运行记录」展开时才拉，列表本身不为此多读磁盘。
  const expandedRecord = expandedRunsId ? records.find((item) => item.id === expandedRunsId) : undefined;
  const runs = expandedRecord ? await deps.api.runs(expandedRecord.id) as ScheduleRunView[] : null;
  // 表单里那个「对话」下拉的候选：跟着当前选中的空间走，换空间就要重新取。
  const formSessions = draft?.projectId ? await deps.sessions(draft.projectId) : [];

  host.innerHTML = `<div class="schedule-page">
    <div class="schedule-hero">
      <div class="schedule-hero-mark">${deps.icon('clock')}</div>
      <div class="schedule-hero-text"><b>${deps.t('nav.schedules')}</b><span>${deps.t('schedule.subtitle')}</span></div>
      ${draft ? '' : `<button class="btn-primary" type="button" data-schedule-new="1">${deps.t('schedule.create')}</button>`}
    </div>
    ${draft ? formHtml(deps, formSessions) : ''}
    ${records.length ? `<div class="schedule-list">${records.map((record) => cardHtml(record, expandedRecord?.id === record.id ? runs : null, deps)).join('')}</div>` : draft ? '' : emptyStateHtml(deps)}
  </div>`;

  const rerender = (): Promise<void> => renderSchedulesView(host, deps);

  host.querySelectorAll<HTMLButtonElement>('[data-schedule-new]').forEach((button) => button.addEventListener('click', () => {
    draft = { name: '', prompt: '', projectId: deps.selectedProjectId && deps.projects.some((p) => p.id === deps.selectedProjectId) ? deps.selectedProjectId : '', sessionId: '', notifyEmail: true, enabled: true, timing: { ...DEFAULT_TIMING, weekdays: [...DEFAULT_TIMING.weekdays] } };
    formError = null;
    void rerender();
  }));

  host.querySelectorAll<HTMLButtonElement>('[data-schedule-edit]').forEach((button) => button.addEventListener('click', () => {
    const record = records.find((item) => item.id === button.dataset.scheduleEdit);
    if (!record) return;
    draft = { id: record.id, name: record.name, prompt: record.prompt, projectId: record.projectId, sessionId: record.sessionId ?? '', notifyEmail: record.notifyEmail, enabled: record.enabled, timing: timingFromCron(record.cron) };
    formError = null;
    void rerender();
  }));

  host.querySelector<HTMLButtonElement>('[data-schedule-cancel]')?.addEventListener('click', () => { draft = null; formError = null; void rerender(); });

  host.querySelectorAll<HTMLButtonElement>('[data-schedule-toggle]').forEach((button) => button.addEventListener('click', async () => {
    const record = records.find((item) => item.id === button.dataset.scheduleToggle);
    if (record) await deps.api.toggle(record.id, !record.enabled);
    void rerender();
  }));

  host.querySelectorAll<HTMLButtonElement>('[data-schedule-run]').forEach((button) => button.addEventListener('click', async () => {
    const result = await deps.api.runNow(button.dataset.scheduleRun!) as { ok?: boolean; message?: string; task?: { id: string }; busy?: boolean };
    if (result?.ok === false) { deps.notify('error', result.message ?? 'failed'); return; }
    if (result?.task?.id) {
      // 立刻把用户带到那条会话前：点了「立即运行」却什么也没发生，用户只会以为没跑起来
      // （此前主进程其实已经建好任务并开跑，只是界面停在定时任务页）。
      deps.openTask(result.task.id);
      deps.notify('info', deps.t(result.busy ? 'schedule.alreadyRunning' : 'schedule.triggered'));
      return;
    }
    deps.notify('success', deps.t('schedule.triggered'));
  }));

  host.querySelectorAll<HTMLButtonElement>('[data-schedule-runs]').forEach((button) => button.addEventListener('click', () => {
    expandedRunsId = expandedRunsId === button.dataset.scheduleRuns ? null : button.dataset.scheduleRuns!;
    void rerender();
  }));

  host.querySelectorAll<HTMLButtonElement>('[data-schedule-delete]').forEach((button) => button.addEventListener('click', async () => {
    const record = records.find((item) => item.id === button.dataset.scheduleDelete);
    if (!record) return;
    if (!deps.confirm(deps.t('schedule.confirmDelete', { name: record.name }))) return;
    await deps.api.remove(record.id);
    if (expandedRunsId === record.id) expandedRunsId = null;
    if (draft?.id === record.id) draft = null;
    deps.notify('success', deps.t('schedule.deleted'));
    void rerender();
  }));

  host.querySelectorAll<HTMLButtonElement>('[data-schedule-task]').forEach((button) => button.addEventListener('click', () => deps.openTask(button.dataset.scheduleTask!)));

  // 频率与星期是结构变化：改完重绘，让「时间 / 星期 / 每月几号 / Cron」跟着换。
  host.querySelectorAll<HTMLButtonElement>('[data-schedule-freq]').forEach((button) => button.addEventListener('click', () => {
    if (!draft) return;
    draft.timing.frequency = button.dataset.scheduleFreq as ScheduleTiming['frequency'];
    if (draft.timing.frequency === 'custom' && !draft.timing.cron.trim()) draft.timing.cron = cronFromTiming({ ...draft.timing, frequency: 'daily' });
    formError = null;
    void rerender();
  }));

  host.querySelectorAll<HTMLButtonElement>('[data-schedule-weekday]').forEach((button) => button.addEventListener('click', () => {
    if (!draft) return;
    const day = Number(button.dataset.scheduleWeekday);
    const set = new Set(draft.timing.weekdays);
    if (set.has(day)) set.delete(day); else set.add(day);
    draft.timing.weekdays = [...set];
    void rerender();
  }));

  host.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('[data-schedule-name], [data-schedule-project], [data-schedule-session], [data-schedule-prompt], [data-schedule-cron], [data-schedule-minute], [data-schedule-dom], [data-schedule-time]')
    .forEach((input) => input.addEventListener('input', () => syncDraftFromInput(input)));

  // 换空间 = 换「可绑定的对话」候选集：必须重绘表单拿新列表（会话 id 属于空间，不能沿用）。
  host.querySelector<HTMLSelectElement>('[data-schedule-project]')?.addEventListener('change', (event) => {
    syncDraftFromInput(event.currentTarget as HTMLSelectElement);
    void rerender();
  });

  host.querySelector<HTMLInputElement>('[data-schedule-notify]')?.addEventListener('change', (event) => {
    if (draft) draft.notifyEmail = (event.currentTarget as HTMLInputElement).checked;
  });

  // 时间类改动要刷新「下次运行」预览，但不重绘整个表单（否则正在输入的内容会闪）。
  host.querySelectorAll<HTMLInputElement>('[data-schedule-time], [data-schedule-minute], [data-schedule-dom], [data-schedule-cron]').forEach((input) => {
    input.addEventListener('change', () => {
      if (!draft) return;
      const preview = host.querySelector('.schedule-preview');
      if (preview) preview.outerHTML = previewHtml(draft.timing, deps);
    });
  });

  host.querySelector<HTMLFormElement>('#schedule-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!draft) return;
    if (!draft.name.trim()) { formError = deps.t('schedule.error.name'); void rerender(); return; }
    if (!draft.prompt.trim()) { formError = deps.t('schedule.error.prompt'); void rerender(); return; }
if (draft.timing.frequency === 'weekly' && !draft.timing.weekdays.length) { formError = deps.t('schedule.error.weekly'); void rerender(); return; }
    let cron: string;
    try {
      cron = cronFromTiming(draft.timing);
    } catch {
      formError = deps.t('schedule.error.cron');
      void rerender();
      return;
    }
    const result = await deps.api.save({
      id: draft.id,
      name: draft.name.trim(),
      prompt: draft.prompt,
      cron,
      enabled: draft.enabled,
      projectId: draft.projectId,
      notifyEmail: draft.notifyEmail,
    }) as { ok?: boolean; message?: string };
    if (result?.ok === false) {
      formError = result.message ?? deps.t('schedule.error.cron');
      void rerender();
      return;
    }
    draft = null;
    formError = null;
    deps.notify('success', deps.t('schedule.saved'));
    void rerender();
  });
}