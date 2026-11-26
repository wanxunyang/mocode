/**
 * 源代码管理面板（更改页）的渲染契约。
 *
 * 三条要钉住的行为：
 *   1) 面板里**没有**提交历史：历史只属于「历史」页（那边有分页、泳道、文件级 diff）。
 *      本面板再摆一份残缺的最近提交，等于把同一份信息读两遍 —— 这条用渲染结果双向下钉；
 *   2) 打开面板与 5 秒轮询都只读 status，不额外拉 git log；
 *   3) 渲染抛异常时说「渲染失败」，绝不说成「当前空间不是 Git 仓库」
 *      —— 二者曾共用一个 catch，把渲染 bug 伪装成环境问题，排查时只能靠猜。
 *
 * DOM 桩统一来自 ./dom-stub.ts（字段一次给全）：三份手写桩曾经因为各缺几个字段
 * 而反复让面板渲染在测试里挂掉。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { SourceControlDeps } from '../../packages/work-app/src/renderer/source-control.js';
import { FakeContainer, installGlobals } from './dom-stub.js';

const REPO_ROOT = 'F:/proj';

/** 一套最小依赖；repoCalls 用来断言「打开/轮询到底读了几次 status」。 */
function makeDeps(projectId: string) {
  let repoCalls = 0;
  // 显式标类型：测试要就地替换 repos/discard/confirm 来观察路径与确认文案。
  const deps: SourceControlDeps = {
    t: (key: string) => key,
    icon: (name: string) => `<svg class="icon" data-n="${name}"></svg>`,
    escapeHtml: (value: string) => value,
    toast: () => {},
    currentTaskId: () => 'task-1',
    currentProjectId: () => projectId,
    repos: async () => {
      repoCalls += 1;
      return {
        ok: true,
        repos: [
          {
            root: REPO_ROOT,
            name: 'proj',
            relative: '',
            kind: 'workspace' as const,
            status: {
              ok: true,
              isRepo: true,
              root: REPO_ROOT,
              branch: 'main',
              hasHead: true,
              staged: [] as Array<{ path: string; code: string }>,
              changes: [] as Array<{ path: string; code: string }>,
              conflicted: false,
            },
          },
        ],
      };
    },
    diff: async () => ({ ok: true }),
    stage: async () => ({ ok: true }),
    unstage: async () => ({ ok: true }),
    discard: async () => ({ ok: true }),
    commit: async () => ({ ok: true, commit: 'fffffff' }),
    generate: async () => ({ type: 'event' }),
  };
  return { deps, repoCalls: () => repoCalls };
}

test('更改页不含提交历史：只渲染仓库/分支/暂存区/更改/提交框', async () => {
  const stub = installGlobals();
  try {
    const { deps } = makeDeps('proj-scope');
    const scm = await import('../../packages/work-app/src/renderer/source-control.js');
    scm.initSourceControl(deps);
    const container = new FakeContainer();
    await scm.refreshSourceControl(container as unknown as HTMLElement);

    const html = container.innerHTML;
    // 仓库头 + 分支 + 两个分组 + 提交框都在。
    assert.ok(html.includes('data-scm-repo-group="F:/proj"'));
    assert.ok(html.includes('scm-repo-branch'));
    assert.equal((html.match(/data-scm-toggle="(staged|changes)"/g) ?? []).length, 2);
    assert.ok(html.includes('data-scm-message'));
    // 历史相关的 DOM 一个都不该有 —— 同一份信息只在「历史」页出现一次。
    assert.equal(html.includes('scm-recent'), false, '更改页不再渲染最近提交');
    assert.equal(html.includes('data-scm-commit'), false, '没有可点的提交行');
    assert.equal(html.includes('scm.recentCommits'), false);
    scm.closeSourceControl();
  } finally {
    stub.restore();
  }
});

test('打开面板与轮询都只读 status，不额外拉历史', async () => {
  const stub = installGlobals();
  try {
    const { deps, repoCalls } = makeDeps('proj-poll');
    const scm = await import('../../packages/work-app/src/renderer/source-control.js');
    scm.initSourceControl(deps);
    const container = new FakeContainer();
    await scm.refreshSourceControl(container as unknown as HTMLElement);
    assert.equal(repoCalls(), 1);

    // 三次轮询重绘：每次重新读 status（工作区会变），没有第二个数据源。
    for (let i = 0; i < 3; i += 1) await scm.refreshSourceControl(container as unknown as HTMLElement);
    assert.equal(repoCalls(), 4, '轮询只重读 status');

    // 点刷新 = 用户主动要最新状态。
    container.click('[data-scm-action]', 'refresh');
    await container.settle();
    assert.equal(repoCalls(), 5);
    scm.closeSourceControl();
  } finally {
    stub.restore();
  }
});

test('撤回按钮：只给已跟踪文件，未跟踪新文件不渲染；确认取消则不撤回', async () => {
  const stub = installGlobals();
  try {
    const { deps } = makeDeps('proj-discard');
    const calls: Array<string[] | undefined> = [];
    const asks: string[] = [];
    let allow = false;
    const base = deps.repos;
    deps.repos = async (target) => {
      const result = await base(target);
      result.repos[0].status.staged = [{ path: 'a.ts', code: 'M' }];
      result.repos[0].status.changes = [
        { path: 'b.ts', code: 'M' },
        { path: 'new-file.ts', code: '?' },
      ];
      return result;
    };
    deps.discard = async (_target, paths) => {
      calls.push(paths);
      return { ok: true };
    };
    deps.confirm = (text: string) => {
      asks.push(text);
      return allow;
    };

    const scm = await import('../../packages/work-app/src/renderer/source-control.js');
    scm.initSourceControl(deps);
    const container = new FakeContainer();
    await scm.refreshSourceControl(container as unknown as HTMLElement);

    const html = container.innerHTML;
    // 只有「更改」组的已跟踪文件有撤回按钮：暂存区那份的动作是取消暂存，未跟踪的新文件没有可还原的版本。
    assert.equal((html.match(/data-scm-action="discard"/g) ?? []).length, 1);
    const stagedRow = html.slice(html.indexOf('a.ts'));
    assert.equal(
      stagedRow.slice(0, stagedRow.indexOf('</div>')).includes('data-scm-action="discard"'),
      false,
      '暂存区行不该有撤回',
    );
    const untrackedRow = html.slice(html.indexOf('new-file.ts'));
    assert.equal(untrackedRow.slice(0, untrackedRow.indexOf('</div>')).includes('data-scm-action="discard"'), false);
    // 「全部撤回」只在「更改」组头，且排在「全部」左边（判据：整份 HTML 里只有一个，
    // 位置在暂存组的「全部取消」之后、更改组的「全部暂存」之前）。
    assert.equal((html.match(/data-scm-action="discard-all"/g) ?? []).length, 1, '只在更改组头出现一次');
    assert.ok(html.indexOf('data-scm-action="unstage-all"') < html.indexOf('data-scm-action="discard-all"'));
    assert.ok(
      html.indexOf('data-scm-action="discard-all"') < html.indexOf('data-scm-action="stage-all"'),
      '排在「全部」左边',
    );

    // 用户点「取消」：一次 git 都不动。
    container.click('[data-scm-action]', 'discard-all');
    await container.settle();
    assert.equal(asks.length, 1);
    assert.deepEqual(calls, []);

    // 确认后才真正撤回（全部撤回不带 paths，由服务层过滤未跟踪文件）。
    allow = true;
    container.click('[data-scm-action]', 'discard-all');
    await container.settle();
    assert.equal(asks.length, 2);
    assert.deepEqual(calls, [undefined]);
    scm.closeSourceControl();
  } finally {
    stub.restore();
  }
});

test('渲染抛异常时报「渲染失败」，绝不说成「不是 Git 仓库」', async () => {
  const stub = installGlobals();
  try {
    const { deps } = makeDeps('proj-render-crash');
    const base = deps.repos;
    deps.repos = async (target) => {
      const result = await base(target);
      // 只在渲染路径上炸：读 staged 里的 file.path 时抛 —— 正是当年那次事故的真实形态。
      result.repos[0].status.staged = [
        {
          get path(): string {
            throw new Error('boom-in-render');
          },
          code: 'M',
        },
      ];
      return result;
    };
    const scm = await import('../../packages/work-app/src/renderer/source-control.js');
    scm.initSourceControl(deps);
    const container = new FakeContainer();
    await scm.refreshSourceControl(container as unknown as HTMLElement);

    const html = container.innerHTML;
    assert.ok(html.includes('scm.paintFailed'), '必须明确说是渲染失败');
    assert.equal(html.includes('scm.notRepo'), false, '不能把渲染 bug 伪装成「不是 Git 仓库」');
    assert.ok(html.includes('boom-in-render'), '真实原因要露在界面上，不能只有一行笼统文案');
    // 栈要留在控制台，供排查（界面给可行动的提示，细节归日志）。
    assert.equal(stub.errors.length, 1, 'console.error 必须收到原始异常');
    scm.closeSourceControl();
  } finally {
    stub.restore();
  }
});

test('提交回执直接更新暂存区，无需再次读取工作空间', async () => {
  const stub = installGlobals();
  const scm = await import('../../packages/work-app/src/renderer/source-control.js');
  try {
    const { deps, repoCalls } = makeDeps('commit-fast');
    const base = deps.repos;
    deps.repos = async (target) => {
      const result = await base(target);
      result.repos[0].status.staged = [{ path: 'example.ts', code: 'M' }];
      return result;
    };
    const empty = (await base({})).repos[0].status;
    deps.commit = async () => ({ ok: true, status: empty });
    scm.initSourceControl(deps);
    const container = new FakeContainer();
    await scm.refreshSourceControl(container as unknown as HTMLElement);
    const before = repoCalls();
    container.querySelector('textarea[data-scm-message]')!.value = 'fix: example';
    container.click('[data-scm-action]', 'commit');
    await container.settle();
    assert.equal(repoCalls(), before);
    assert.doesNotMatch(container.innerHTML, /example\.ts/);
  } finally {
    scm.closeSourceControl();
    stub.restore();
  }
});
