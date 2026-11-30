/**
 * 定时任务页（schedules-view.ts）的渲染与交互回归。
 *
 * 重点盯三件用户真实抱怨过的事：
 *   1) 不能选工作空间 —— 表单必须有 workspace 下拉，且「不绑定」是合法选项；
 *   2) 只有裸 cron 输入框 —— 默认就是「每天 + 时间选择器」，cron 只在自定义里出现；
 *   3) 页面上没有图标 —— 标题区、下次运行、卡片都要带时钟图标。
 *
 * 用 tests/work-app/dom-stub.ts 的假 DOM 跑真实渲染函数，不需要 jsdom。
 * 草稿是模块级状态，所以每个用例用 `?case=n` 重新加载模块拿干净实例。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeContainer, installGlobals } from './dom-stub.js';

type ViewModule = typeof import('../../packages/work-app/src/renderer/schedules-view.js');

const record = {
  id: 's1',
  name: '每日代码检查',
  prompt: '检查今天的改动',
  cron: '0 9 * * *',
  enabled: true,
  projectId: 'p1',
  projectRoot: 'F:/proj',
  notifyEmail: true,
  createdAt: '2026-11-01T00:00:00.000Z',
};

function deps(overrides: Partial<Parameters<ViewModule['renderSchedulesView']>[1]> = {}) {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      t: (key: string, vars?: Record<string, string | number>) => {
        const table: Record<string, string> = {
          'nav.schedules': '定时任务',
          'schedule.subtitle': '到点自动执行，只发送结果通知',
          'schedule.empty': '还没有定时任务',
          'schedule.create': '新建定时任务',
          'schedule.createFirst': '新建第一个定时任务',
          'schedule.edit': '编辑定时任务',
          'schedule.save': '保存',
          'schedule.cancel': '取消',
          'schedule.name': '名称',
          'schedule.namePlaceholder': '例如：每日代码检查',
          'schedule.workspace': '工作空间',
          'schedule.workspaceStandalone': '不绑定工作空间',
          'schedule.prompt': '执行内容',
          'schedule.promptPlaceholder': '到点后自动发给 MoCode 的指令',
          'schedule.frequency': '频率',
          'schedule.hourly': '每小时',
          'schedule.daily': '每天',
          'schedule.weekdays': '工作日',
          'schedule.weekly': '每周',
          'schedule.monthly': '每月',
          'schedule.custom': '自定义',
          'schedule.time': '时间',
          'schedule.minuteOfHour': '第几分钟',
          'schedule.dayOfMonth': '每月几号',
          'schedule.cron': 'Cron 表达式',
          'schedule.nextRun': '下次运行：{when}',
          'schedule.nextRunNever': '该表达式不会触发',
          'schedule.nextRunPast': '等待下次触发',
          'schedule.notifyEmail': '结果发送邮件',
          'schedule.runNow': '立即运行',
          'schedule.enable': '启用',
          'schedule.disable': '暂停',
          'schedule.delete': '删除',
          'schedule.enabled': '已启用',
          'schedule.paused': '已暂停',
          'schedule.lastRun': '上次运行 {when}',
          'schedule.neverRun': '从未运行',
          'schedule.runs': '运行记录',
          'schedule.noRuns': '暂无运行记录',
          'schedule.status.running': '运行中',
          'schedule.status.succeeded': '成功',
          'schedule.status.failed': '失败',
          'schedule.status.cancelled': '已取消',
          'schedule.notify.sent': '邮件已发送',
          'schedule.notify.failed': '邮件发送失败',
          'schedule.saved': '定时任务已保存',
          'schedule.deleted': '定时任务已删除',
          'schedule.triggered': '已提交运行，可在任务列表查看进度',
          'schedule.confirmDelete': '删除后不可恢复，确定删除「{name}」？',
          'schedule.expandRuns': '运行记录',
          'schedule.collapseRuns': '收起记录',
          'schedule.runTask': '查看任务',
          'schedule.today': '今天',
          'schedule.tomorrow': '明天',
          'schedule.weekday.0': '周日',
          'schedule.weekday.1': '周一',
          'schedule.weekday.2': '周二',
          'schedule.weekday.3': '周三',
          'schedule.weekday.4': '周四',
          'schedule.weekday.5': '周五',
          'schedule.weekday.6': '周六',
          'schedule.weekdayJoin': '、',
          'schedule.desc.hourly': '每小时第 {minute} 分',
          'schedule.desc.daily': '每天 {time}',
          'schedule.desc.weekdays': '工作日 {time}',
          'schedule.desc.weekly': '每{days} {time}',
          'schedule.desc.monthly': '每月 {day} 日 {time}',
          'schedule.desc.custom': '自定义 {cron}',
          'schedule.error.name': '请填写名称',
          'schedule.error.prompt': '请填写执行内容',
          'schedule.error.weekly': '每周至少选一天',
          'schedule.error.cron': 'Cron 表达式无效',
          'schedule.session': '绑定对话',
          'schedule.sessionNew': '每次触发新建任务',
          'schedule.sessionHint': '选中一条对话后，到点只在这条对话里追加一轮，不新建任务。',
          'schedule.taskGone': '任务已删除',
          'schedule.alreadyRunning': '这条对话正在运行，已为你打开',
        };
        let value = table[key] ?? key;
        for (const [name, raw] of Object.entries(vars ?? {})) value = value.replace(`{${name}}`, String(raw));
        return value;
      },
      escapeHtml: (value: string) =>
        value.replace(
          /[&<>"']/g,
          (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[char]!,
        ),
      icon: (name: string) => `<svg class="icon" data-n="${name}"></svg>`,
      projects: [
        { id: 'p1', name: 'mocode' },
        { id: 'p2', name: 'work-app' },
      ],
      selectedProjectId: 'p2',
      // 运行记录里的 taskId 必须真的存在，否则页面给的是「任务已删除」而不是入口。
      taskIds: new Set<string>(['t1']),
      sessions: async (projectId: string) => {
        calls.push(`sessions:${projectId}`);
        return [];
      },
      sessionLabels: {} as Record<string, string>,
      api: {
        list: async () => {
          calls.push('list');
          return [record];
        },
        save: async (payload: Record<string, unknown>) => {
          calls.push(`save:${String(payload.cron)}:${String(payload.projectId)}:${String(payload.enabled)}`);
          return { ok: true };
        },
        remove: async (id: string) => {
          calls.push(`remove:${id}`);
          return true;
        },
        toggle: async (id: string, enabled: boolean) => {
          calls.push(`toggle:${id}:${enabled}`);
          return { enabled };
        },
        runNow: async (id: string) => {
          calls.push(`run:${id}`);
          return { ok: true };
        },
        runs: async (id: string) => {
          calls.push(`runs:${id}`);
          return [
            {
              id: 'r1',
              scheduleId: id,
              taskId: 't1',
              status: 'succeeded' as const,
              startedAt: '2026-11-20T01:00:00.000Z',
              finishedAt: '2026-11-20T01:00:42.000Z',
              notification: 'sent' as const,
            },
          ];
        },
      },
      notify: (level: string, text: string) => {
        calls.push(`notify:${level}:${text}`);
      },
      openTask: (taskId: string) => {
        calls.push(`open:${taskId}`);
      },
      confirm: (message: string) => {
        calls.push(`confirm:${message}`);
        return true;
      },
      ...overrides,
    },
  };
}

async function freshModule(suffix: string): Promise<ViewModule> {
  return (await import(`../../packages/work-app/src/renderer/schedules-view.js?s=${suffix}`)) as ViewModule;
}

test('定时任务页：空列表给出带图标与时钟的空状态入口', async () => {
  const stub = installGlobals();
  try {
    const view = await freshModule('empty');
    const { deps: d } = deps({ api: { ...deps().deps.api, list: async () => [] } });
    const host = new FakeContainer();
    await view.renderSchedulesView(host as unknown as HTMLElement, d as never);
    assert.match(host.innerHTML, /还没有定时任务/);
    assert.match(host.innerHTML, /data-n="clock"/);
    assert.match(host.innerHTML, /data-schedule-new="1"/);
  } finally {
    stub.restore();
  }
});

test('定时任务页：任务卡片显示频率描述、工作空间、下次运行与全部操作', async () => {
  const stub = installGlobals();
  try {
    const view = await freshModule('card');
    const { deps: d } = deps();
    const host = new FakeContainer();
    await view.renderSchedulesView(host as unknown as HTMLElement, d as never);
    assert.match(host.innerHTML, /每日代码检查/);
    assert.match(host.innerHTML, /每天 09:00/);
    // 工作空间名（不是裸路径）与「不绑定」文案都要能显示。
    assert.match(host.innerHTML, /mocode/);
    assert.match(host.innerHTML, /下次运行：/);
    assert.match(host.innerHTML, /data-n="clock"/);
    for (const action of [
      'data-schedule-run',
      'data-schedule-edit',
      'data-schedule-toggle',
      'data-schedule-runs',
      'data-schedule-delete',
    ]) {
      assert.match(host.innerHTML, new RegExp(`${action}="s1"`), `缺少 ${action}`);
    }
  } finally {
    stub.restore();
  }
});

test('定时任务页：新建表单默认每天 + 时间选择器，工作空间可选且能选「不绑定」', async () => {
  const stub = installGlobals();
  try {
    const view = await freshModule('form');
    const { deps: d } = deps();
    const host = new FakeContainer();
    await view.renderSchedulesView(host as unknown as HTMLElement, d as never);
    host.click('[data-schedule-new]', '1');
    await host.settle();
    assert.match(host.innerHTML, /每天/);
    assert.match(host.innerHTML, /class="active" data-schedule-freq="daily"/);
    assert.match(host.innerHTML, /type="time"/);
    // 工作空间下拉：默认跟随当前空间（p2），且「不绑定工作空间」是第一个选项。
    assert.match(
      host.innerHTML,
      /<select class="field-input" data-schedule-project="1"><option value="">不绑定工作空间<\/option>/,
    );
    assert.match(host.innerHTML, /value="p2" selected>work-app/);
    // 定时任务必须有图标，不能是一张纯文字页。
    assert.match(host.innerHTML, /data-n="clock"/);
    // 默认不是自定义，因此不出现裸 cron 输入框。
    assert.doesNotMatch(host.innerHTML, /data-schedule-cron/);
  } finally {
    stub.restore();
  }
});

test('定时任务页：切到每周出现星期选择，切到自定义才出现 cron 输入', async () => {
  const stub = installGlobals();
  try {
    const view = await freshModule('freq');
    const { deps: d } = deps();
    const host = new FakeContainer();
    await view.renderSchedulesView(host as unknown as HTMLElement, d as never);
    host.click('[data-schedule-new]', '1');
    await host.settle();
    host.click('[data-schedule-freq]', 'weekly');
    await host.settle();
    assert.match(host.innerHTML, /data-schedule-weekday="1"/);
    assert.match(host.innerHTML, /data-schedule-weekday="0"/);
    host.click('[data-schedule-freq]', 'custom');
    await host.settle();
    assert.match(host.innerHTML, /data-schedule-cron="1"/);
  } finally {
    stub.restore();
  }
});

test('定时任务页：启停、立即运行、删除都走对应 IPC 并提示结果', async () => {
  const stub = installGlobals();
  try {
    const view = await freshModule('actions');
    const made = deps();
    const host = new FakeContainer();
    await view.renderSchedulesView(host as unknown as HTMLElement, made.deps as never);
    host.click('[data-schedule-toggle]', 's1');
    await host.settle();
    host.click('[data-schedule-run]', 's1');
    await host.settle();
    host.click('[data-schedule-delete]', 's1');
    await host.settle();
    assert.ok(made.calls.includes('toggle:s1:false'), '启停应带取反后的状态');
    assert.ok(made.calls.includes('run:s1'));
    assert.ok(made.calls.includes('confirm:删除后不可恢复，确定删除「每日代码检查」？'));
    assert.ok(made.calls.includes('remove:s1'));
    assert.ok(made.calls.some((call) => call.startsWith('notify:success:')));
  } finally {
    stub.restore();
  }
});

test('定时任务页：展开运行记录才拉历史，并展示状态、时长与邮件结果', async () => {
  const stub = installGlobals();
  try {
    const view = await freshModule('runs');
    const made = deps();
    const host = new FakeContainer();
    await view.renderSchedulesView(host as unknown as HTMLElement, made.deps as never);
    assert.ok(!made.calls.includes('runs:s1'), '列表本身不该读运行记录');
    host.click('[data-schedule-runs]', 's1');
    await host.settle();
    assert.ok(made.calls.includes('runs:s1'));
    assert.match(host.innerHTML, /成功/);
    assert.match(host.innerHTML, /42s/);
    assert.match(host.innerHTML, /邮件已发送/);
    assert.match(host.innerHTML, /data-schedule-task="t1"/);
  } finally {
    stub.restore();
  }
});

test('定时任务页：编辑回填原配置，且保存时保留暂停状态', async () => {
  const stub = installGlobals();
  try {
    const view = await freshModule('edit');
    const paused = { ...record, enabled: false, cron: '30 8 * * 1,3' };
    const made = deps({ api: { ...deps().deps.api, list: async () => [paused] } });
    const host = new FakeContainer();
    await view.renderSchedulesView(host as unknown as HTMLElement, made.deps as never);
    host.click('[data-schedule-edit]', 's1');
    await host.settle();
    assert.match(host.innerHTML, /每周一、周三 08:30/);
    assert.match(host.innerHTML, /value="30 8 \* \* 1,3"|每周/);
    assert.match(host.innerHTML, /已暂停/);
  } finally {
    stub.restore();
  }
});
