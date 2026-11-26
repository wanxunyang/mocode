/**
 * diff 详情页的「返回」必须真的退回文件列表。
 *
 * 进 diff 是直接写 innerHTML 的，仓库签名还停在进之前那一份；若「返回」不清掉签名，
 * 紧接着的刷新会被「没变化」闸门跳过 —— 面板就卡在 diff 上，点返回毫无反应。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { SourceControlDeps } from '../../packages/work-app/src/renderer/source-control.js';
import { FakeContainer, installGlobals } from './dom-stub.js';

const REPO_ROOT = 'F:/proj';

function makeDeps(projectId: string, panicDiff = false) {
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
            staged: [],
            changes: [{ path: 'a.ts', code: 'M' }],
            conflicted: false,
          },
        },
      ],
    }),
    diff: async () => {
      if (panicDiff) throw new Error('diff-boom');
      return { ok: true, content: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n' };
    },
    stage: async () => ({ ok: true }),
    unstage: async () => ({ ok: true }),
    discard: async () => ({ ok: true }),
    commit: async () => ({ ok: true, commit: 'fffffff' }),
    generate: async () => ({ type: 'event' }),
  };
  return deps;
}

for (const panicDiff of [false, true]) {
  test(`返回退回列表（diff ${panicDiff ? '抛错' : '正常'}）`, async () => {
    const stub = installGlobals();
    try {
      const scm = await import('../../packages/work-app/src/renderer/source-control.js');
      scm.initSourceControl(makeDeps(`proj-back-${panicDiff}`, panicDiff));
      const container = new FakeContainer();
      await scm.refreshSourceControl(container as unknown as HTMLElement);
      assert.ok(container.innerHTML.includes('data-scm-diff="a.ts"'), '列表里有文件行');

      container.click('[data-scm-diff]', 'a.ts');
      await container.settle();
      assert.ok(container.innerHTML.includes('data-scm-action="back"'), '进了 diff');

      container.click('[data-scm-action]', 'back');
      await container.settle();
      assert.equal(container.innerHTML.includes('data-scm-action="back"'), false, '返回后不该还停在 diff');
      assert.ok(container.innerHTML.includes('data-scm-diff="a.ts"'), '返回后回到列表');
      scm.closeSourceControl();
    } finally {
      stub.restore();
    }
  });
}
