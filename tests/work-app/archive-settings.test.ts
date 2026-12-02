import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initArchiveSettings,
  renderArchiveSettings,
  type ArchiveHistoryItem,
  type ArchiveSessionView,
} from '../../packages/work-app/src/renderer/archive-settings.js';
import { FakeContainer } from './dom-stub.js';

const sessions: ArchiveSessionView[] = [
  {
    id: '20261202-080000-000-abcdef12',
    projectId: 'p1',
    projectName: 'mocode',
    createdAt: '2026-12-01T08:00:00.000Z',
    model: 'test',
    firstUser: '修复 <登录>',
    archivedAt: '2026-12-02T08:00:00.000Z',
  },
  {
    id: '20261201-080000-000-abcdef12',
    projectId: 'p2',
    projectName: 'other',
    createdAt: '2026-12-01T08:00:00.000Z',
    model: 'test',
    firstUser: '另一条',
  },
];

function setup(overrides: Partial<Parameters<typeof initArchiveSettings>[0]> = {}) {
  const toasts: string[] = [];
  const restored: unknown[] = [];
  let current = sessions.map((session) => ({ ...session }));
  initArchiveSettings({
    t: (key) => key,
    icon: (name) => `<svg data-name="${name}"></svg>`,
    escapeHtml: (value) =>
      value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;'),
    list: async () => current,
    read: async () => ({ ok: true, history: [{ role: 'user', text: 'hello' }] }),
    restore: async () => {
      current = current.filter((session) => session.id !== sessions[0]!.id);
      return { ok: true };
    },
    onRestored: (result) => {
      restored.push(result);
    },
    toast: (_tone, message) => {
      toasts.push(message);
    },
    ...overrides,
  });
  return { toasts, restored, getSessions: () => current };
}

test('归档列表展示空间、标题与时间，空态有明确提示', async () => {
  setup();
  const container = new FakeContainer();
  await renderArchiveSettings(container as unknown as HTMLElement);
  assert.match(container.innerHTML, /mocode/);
  assert.match(container.innerHTML, /修复 &lt;登录&gt;/);
  assert.match(container.innerHTML, /archiveSettings\.archivedAt/);
  assert.equal(container.querySelectorAll('[data-archive-view]').length, 2);

  setup({ list: async () => [] });
  const empty = new FakeContainer();
  await renderArchiveSettings(empty as unknown as HTMLElement);
  assert.match(empty.innerHTML, /archiveSettings\.empty/);
  assert.equal(empty.querySelectorAll('[data-archive-view]').length, 0);
});

test('列表读取失败留在设置区显示错误', async () => {
  setup({
    list: async () => {
      throw new Error('disk offline');
    },
  });
  const container = new FakeContainer();
  await renderArchiveSettings(container as unknown as HTMLElement);
  assert.match(container.innerHTML, /archiveSettings\.loadFailed/);
});

test('查看展开只读原对话并转义，重复点击收起', async () => {
  const history: ArchiveHistoryItem[] = [
    { role: 'user', text: '问题 <script>' },
    { role: 'assistant', text: '回答 **保留原文**' },
    { role: 'tool', text: '工具结果', name: 'read_file', arguments: '{"path":"a.ts"}' },
    { role: 'summary', text: '此前摘要' },
  ];
  let reads = 0;
  setup({
    read: async () => {
      reads++;
      return { ok: true, history };
    },
  });
  const container = new FakeContainer();
  await renderArchiveSettings(container as unknown as HTMLElement);
  const view = container.querySelector('[data-archive-view]')!;
  view.click();
  await container.settle();
  assert.match(container.innerHTML, /问题 &lt;script&gt;/);
  assert.match(container.innerHTML, /回答 \*\*保留原文\*\*/);
  assert.match(container.innerHTML, /<details/);
  assert.match(container.innerHTML, /read_file/);
  assert.match(container.innerHTML, /archiveSettings\.roleUser/);
  assert.equal(container.innerHTML.includes('问题 <script>'), false);
  assert.equal(reads, 1);

  assert.match(container.innerHTML, /archiveSettings\.hide/);
  container.querySelector('[data-archive-view]')!.click();
  await container.settle();
  assert.equal(container.innerHTML.includes('问题 &lt;script&gt;'), false);
  assert.equal(reads, 1, '收起不应重新读取归档');
});

test('读取失败不展开，恢复成功后移除该行并通知主界面', async () => {
  const { toasts, restored, getSessions } = setup({
    read: async () => ({ ok: false, message: '无法解压' }),
  });
  const container = new FakeContainer();
  await renderArchiveSettings(container as unknown as HTMLElement);
  container.querySelector('[data-archive-view]')!.click();
  await container.settle();
  assert.equal(container.innerHTML.includes('archive-history'), false);
  assert.deepEqual(toasts, ['无法解压']);

  container.querySelector('[data-archive-restore]')!.click();
  await container.settle();
  assert.equal(getSessions().length, 1);
  assert.equal(restored.length, 1);
  assert.match(container.innerHTML, /另一条/);
  assert.equal(container.innerHTML.includes('修复 &lt;登录&gt;'), false);
  assert.ok(toasts.includes('archiveSettings.restored'));
});

test('恢复请求进行中禁止同一按钮重复提交，失败不丢本地行', async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let restores = 0;
  const { toasts } = setup({
    restore: async () => {
      restores++;
      await pending;
      return { ok: false };
    },
  });
  const container = new FakeContainer();
  await renderArchiveSettings(container as unknown as HTMLElement);
  const button = container.querySelector('[data-archive-restore]')!;
  button.click();
  button.click();
  assert.equal(restores, 1);
  finish();
  await container.settle();
  assert.equal(container.querySelectorAll('[data-archive-restore]').length, 2);
  assert.deepEqual(toasts, ['archiveSettings.restoreFailed']);
});
