/**
 * AI 生成提交信息那条路径的收尾契约。
 *
 * 两个必须钉住的行为：
 *   1) 生成结束（成功 / 失败 / 取消）后，DOM 必须重绘回可点状态。
 *      曾经只按 git status 签名决定要不要重绘 —— 生成前后暂存区一个文件都没变，
 *      签名相同就跳过重绘，于是「按钮全禁用 + 生成中…」一直挂着，提交按钮点不了；
 *   2) 生成期间那颗 AI 按钮要变成「取消生成」并能真的中止请求：回包最长等 120 秒，
 *      整块面板都被禁用的话用户没有任何出口。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { PanelEnvelope } from '../../packages/work-app/src/renderer/panels.js';
import type { SourceControlDeps } from '../../packages/work-app/src/renderer/source-control.js';
import { FakeContainer, installGlobals } from './dom-stub.js';

const REPO_ROOT = 'F:/proj';

interface Harness {
  deps: SourceControlDeps;
  /** 手动结算的生成回执：模拟「模型还在跑」。 */
  resolveGenerate: (envelope: PanelEnvelope) => void;
  started: () => boolean;
  aborted: () => boolean;
}

function makeDeps(projectId: string, staged: boolean): Harness {
  let started = false;
  let aborted = false;
  let resolveGenerate: (envelope: PanelEnvelope) => void = () => {};
  const deps: SourceControlDeps = {
    t: (key: string) => key,
    icon: (name: string) => `<svg class="icon" data-n="${name}"></svg>`,
    escapeHtml: (value: string) => value,
    toast: () => {},
    currentTaskId: () => 'task-1',
    currentProjectId: () => projectId,
    repos: async () => ({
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
            staged: staged ? [{ path: 'a.ts', code: 'M' }] : [],
            changes: [],
            conflicted: false,
          },
        },
      ],
    }),
    diff: async () => ({ ok: true }),
    stage: async () => ({ ok: true }),
    unstage: async () => ({ ok: true }),
    discard: async () => ({ ok: true }),
    commit: async () => ({ ok: true, commit: 'fffffff' }),
    generate: (_command, options) =>
      new Promise<PanelEnvelope>((resolve) => {
        started = true;
        resolveGenerate = resolve;
        // 与真实链路一致：取消走 abort 信号，回执是 cancelled。
        options?.signal?.addEventListener(
          'abort',
          () => {
            aborted = true;
            resolve({ type: 'cancelled' });
          },
          { once: true },
        );
      }),
  };
  return {
    deps,
    resolveGenerate: (envelope) => resolveGenerate(envelope),
    started: () => started,
    aborted: () => aborted,
  };
}

test('生成结束后必然重绘：暂存区没变也不能停在「禁用 + 生成中」', async () => {
  const stub = installGlobals();
  try {
    const harness = makeDeps('proj-generate', true);
    const scm = await import('../../packages/work-app/src/renderer/source-control.js');
    scm.initSourceControl(harness.deps);
    const container = new FakeContainer();
    await scm.refreshSourceControl(container as unknown as HTMLElement);
    const beforeClick = container.writes;

    container.click('[data-scm-action]', 'generate');
    await container.settle();
    assert.equal(harness.started(), true, '点击后请求要真的发出去');
    // 生成中的这一帧：AI 按钮就地改成「取消生成」，且它是可点的（其余按钮都禁用了）。
    // 桩按 innerHTML 查元素，而这里只改了元素的 dataset 与文案，所以仍用原选择器取回同一个元素。
    const pending = container.querySelectorAll('[data-scm-action="generate"]')[0]!;
    assert.equal(pending.dataset.scmAction, 'cancel-generate', '生成期间要把生成按钮换成取消');
    assert.equal(pending.disabled, false, '取消按钮必须可点');
    assert.match(pending.innerHTML, /scm\.cancelGenerate/);

    harness.resolveGenerate({
      type: 'event',
      event: 'commit_message_report',
      requestId: 'r',
      payload: { message: 'fix: thing' },
    });
    await container.settle();

    // 关键断言：git status 一点没变，但画布必须重绘一次 —— 否则转圈永远不散。
    assert.ok(container.writes > beforeClick + 1, `生成结束后必须重绘（写入次数 ${container.writes}）`);
    const generate = container.querySelectorAll('[data-scm-action="generate"]');
    assert.equal(generate.length, 1, '按钮要回到「AI 生成」');
    assert.equal(generate[0]!.disabled, false, '提交按钮不能一直是灰的');
    assert.equal(container.innerHTML.includes('data-n="loader"'), false, '生成结束后不能还挂着转圈图标');
    scm.closeSourceControl();
  } finally {
    stub.restore();
  }
});

test('生成期间点「取消生成」会中止请求，并把面板收回可点状态', async () => {
  const stub = installGlobals();
  try {
    const harness = makeDeps('proj-cancel-generate', true);
    const scm = await import('../../packages/work-app/src/renderer/source-control.js');
    scm.initSourceControl(harness.deps);
    const container = new FakeContainer();
    await scm.refreshSourceControl(container as unknown as HTMLElement);

    container.click('[data-scm-action]', 'generate');
    await container.settle();
    const cancel = container.querySelectorAll('[data-scm-action="generate"]')[0]!;
    assert.equal(cancel.dataset.scmAction, 'cancel-generate');
    // 监听读的是点击那一刻的 dataset：同一个实例已经改成 cancel-generate。
    cancel.click();
    await container.settle();

    assert.equal(harness.aborted(), true, '点取消必须 abort 掉在飞的请求');
    assert.equal(container.querySelectorAll('[data-scm-action="generate"]').length, 1, '取消后按钮回到生成');
    assert.equal(container.innerHTML.includes('data-n="loader"'), false, '取消后不能还挂着转圈');
    scm.closeSourceControl();
  } finally {
    stub.restore();
  }
});

test('仓库状态变了（例如不再是仓库）也触发重绘：签名不能只看文件列表', async () => {
  const stub = installGlobals();
  try {
    const harness = makeDeps('proj-signature', true);
    const scm = await import('../../packages/work-app/src/renderer/source-control.js');
    scm.initSourceControl(harness.deps);
    const container = new FakeContainer();
    await scm.refreshSourceControl(container as unknown as HTMLElement);
    assert.equal(container.innerHTML.includes('scm-repo-branch'), true);

    // 仓库目录被删（只剩 .git 没了）：文件列表同样为空，但这一份状态必须画出来。
    harness.deps.repos = async () => ({
      ok: true,
      repos: [
        {
          root: REPO_ROOT,
          name: 'proj',
          relative: '',
          kind: 'workspace' as const,
          status: {
            ok: false,
            isRepo: false,
            root: REPO_ROOT,
            branch: '',
            hasHead: false,
            staged: [],
            changes: [],
            conflicted: false,
            message: 'fatal: not a git repository',
          },
        },
      ],
    });
    await scm.refreshSourceControl(container as unknown as HTMLElement);

    assert.equal(container.innerHTML.includes('fatal: not a git repository'), true, '新的失败原因要显示出来');
    assert.equal(container.innerHTML.includes('scm-repo-branch'), false, '不能再画成上一份还能用的仓库');
    scm.closeSourceControl();
  } finally {
    stub.restore();
  }
});
