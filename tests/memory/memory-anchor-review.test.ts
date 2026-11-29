/**
 * R2.8 锚点复核(`/memory anchor review`)。
 *
 * 复核执行面(`anchor-review.ts`)原本只服务 Electron 的 host command,终端没有入口,
 * 于是真实库里 20 条 STALE-CODE 永远亮着——文档明确警告过,那个标记一旦长期无人处理,
 * 模型就会学会无视它。这组用例钉的是**终端侧编排层**的三件事:
 *
 *  1. 列表与详情必须与实际判定一致(序号连续、计数等于 `evaluateAnchors`);
 *  2. 刷新之后锚点立刻回归 fresh(否则「核对」只是把 stale 换了个位置);
 *  3. **令牌必须跨越「看」与「确认」两次读取**:两次之间文件被改过时,
 *     确认要拒绝并说清原因,而不是拿旧判断认可新内容。这是 contentHash 令牌
 *     存在的全部理由,也是本文件最容易被实现成「形同虚设」的一条。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyReviewPick, inspectReviewItem, listReviewQueue } from '../../src/memory/anchor-review.js';
import { evaluateAnchor, evaluateAnchors, __resetAnchorCacheForTests } from '../../src/memory/anchor.js';
import { loadAll, saveEntry, __resetPendingRecallForTests } from '../../src/memory/store.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';

/**
 * 三个都要改:cwd 决定记忆库落哪,sandboxRoot 决定锚点怎么解析,HOME 防全局库
 * 写进真实用户目录。只 setSandboxRoot 不 chdir 会把 fixture 写进仓库的真实
 * `.mocode/memory.jsonl`(见记忆 mocode-memory-tests-sandbox-and-dedup)。
 */
function isolated(fn: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'mocode-anchor-review-'));
    const homeDir = join(root, 'home');
    const projDir = join(root, 'proj');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    const home = process.env.HOME;
    const up = process.env.USERPROFILE;
    const memEnv = process.env.MEMORY_ENABLED;
    const cwd = process.cwd();
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.MEMORY_ENABLED = 'true';
    process.chdir(projDir);
    const prevRoot = setSandboxRoot(projDir);
    __resetAnchorCacheForTests();
    try {
      await fn();
    } finally {
      __resetPendingRecallForTests();
      __resetAnchorCacheForTests();
      setSandboxRoot(prevRoot);
      process.chdir(cwd);
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      if (up === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = up;
      if (memEnv === undefined) delete process.env.MEMORY_ENABLED;
      else process.env.MEMORY_ENABLED = memEnv;
      rmSync(root, { recursive: true, force: true });
    }
  };
}

const abs = (rel: string): string => join(process.cwd(), rel);

function write(rel: string, text = 'export const x = 1;\n'): void {
  mkdirSync(join(abs(rel), '..'), { recursive: true });
  writeFileSync(abs(rel), text, 'utf8');
  __resetAnchorCacheForTests(); // mtime 粒度可能不够细,写后必须让缓存失效
}

function remove(rel: string): void {
  rmSync(abs(rel), { force: true });
  __resetAnchorCacheForTests();
}

/** fixture 的 summary/body 必须各条唯一:`saveEntry` 按 summary+body 去重,雷同会被静默合并。 */
let serial = 0;
function save(name: string, anchors: Array<{ path: string; symbol?: string }>): string {
  serial += 1;
  const r = saveEntry({
    name,
    summary: `${name} 的结论 #${serial}`,
    body: `body #${serial}`,
    type: 'reference',
    scope: 'project',
    anchors,
  });
  assert.equal(r.ok, true, `前置:条目 ${name} 应写入成功`);
  const id = r.ok ? r.id : '';
  // 前置断言:锚点真的存下来了,否则整条用例在测空气。
  const saved = loadAll().find((e) => e.id === id)!;
  assert.equal(saved.anchors?.length ?? 0, anchors.length, `前置:${name} 的锚点都应写入`);
  return id;
}

const entryOf = (id: string) => loadAll().find((e) => e.id === id)!;

/** 记忆库文件字节:用来断言「没写库」。 */
function memBytes(): string[] {
  const all = loadAll();
  return all.map((e) => `${e.id}:${JSON.stringify(e.anchors ?? [])}:${e.updatedAt}`);
}

// ── 1. 队列 ───────────────────────────────────────────────────────────────

test(
  'listReviewQueue:只列失效锚点的 active 条目,序号 1-based 连续,计数与 evaluateAnchors 一致',
  isolated(() => {
    write('src/fresh.ts', 'export const f = 1;\n');
    write('src/dirty.ts', 'export const d = 1;\n');
    write('src/gone.ts', 'export const g = 1;\n');

    const freshId = save('健康锚点', [{ path: 'src/fresh.ts' }]);
    const dirtyId = save('内容变了', [{ path: 'src/dirty.ts' }]);
    const goneId = save('文件没了', [{ path: 'src/gone.ts' }]);

    // 让两条失效:一条内容变更、一条文件删除。
    write('src/dirty.ts', 'export const d = 2;\n');
    remove('src/gone.ts');

    const queue = listReviewQueue();
    const ids = queue.map((q) => q.id);
    assert.ok(!ids.includes(freshId), 'fresh 的条目不该进复核队列');
    assert.ok(ids.includes(dirtyId), '内容变更的条目必须进队列');
    assert.ok(ids.includes(goneId), '文件丢失的条目必须进队列');
    assert.deepEqual(
      queue.map((q) => q.index),
      queue.map((_q, i) => i + 1),
      '序号必须从 1 连续,用户照着敲数字',
    );

    for (const q of queue) {
      const state = evaluateAnchors(entryOf(q.id).anchors);
      assert.equal(q.changed, state.changed.length, `${q.id} 的 changed 计数要与判定一致`);
      assert.equal(q.missing, state.missing.length, `${q.id} 的 missing 计数要与判定一致`);
    }
  }),
);

// ── 2. 内容变更 → 详情 → 刷新 → 出队 ───────────────────────────────────────

test(
  'applyReviewPick:内容已变的锚点确认后立刻 fresh,条目随即从队列消失',
  isolated(() => {
    write('src/a.ts', 'export const a = 1;\n');
    const id = save('内容变更复核', [{ path: 'src/a.ts' }]);
    write('src/a.ts', 'export const a = 2;\n');

    const detail = inspectReviewItem(id, 'project');
    assert.ok(detail, '详情应存在');
    const anchor = detail!.anchors[0];
    assert.equal(anchor.status, 'stale');
    assert.equal(anchor.refreshable, true, '有 replacement 的 stale 锚点可刷新');
    assert.equal(anchor.tokenShort, anchor.token.slice(0, 8), 'tokenShort 必须是令牌前 8 位');
    assert.equal(anchor.movedTo, undefined, '内容变更不是搬家');

    // 传展示时的令牌:模拟「看完立刻确认」。
    const r = applyReviewPick(id, 'project', 0, anchor.token);
    assert.equal(r.ok, true, `刷新应成功(实际:${JSON.stringify(r)})`);
    assert.equal(evaluateAnchor(entryOf(id).anchors![0]).status, 'fresh', '刷新后必须立刻 fresh');
    assert.ok(!listReviewQueue().some((q) => q.id === id), '刷新后该条不得再出现在队列');
  }),
);

// ── 3. 文件搬家 → movedTo → 刷新后路径改变且 kind 保持 ──────────────────────

test(
  'applyReviewPick:缺失锚点带 movedTo,刷新后路径换成新位置且 kind 不变',
  isolated(() => {
    write('tests/agent-core.test.ts', 'export const a = 1;\n');
    const id = save('文件搬家复核', [{ path: 'tests/agent-core.test.ts' }]);
    // 模拟搬家:tests/agent-core.test.ts → tests/agent/agent-core.test.ts
    remove('tests/agent-core.test.ts');
    write('tests/agent/agent-core.test.ts', 'export const a = 1;\n');

    const detail = inspectReviewItem(id, 'project');
    assert.ok(detail);
    const anchor = detail!.anchors[0];
    assert.equal(anchor.status, 'missing');
    assert.equal(anchor.movedTo, 'tests/agent/agent-core.test.ts', '必须给出唯一同名 + 父目录命中的新位置');
    assert.equal(anchor.refreshable, true);

    const r = applyReviewPick(id, 'project', 0, anchor.token);
    assert.equal(r.ok, true, `重定位应成功(实际:${JSON.stringify(r)})`);
    assert.equal(r.ok && r.movedTo, 'tests/agent/agent-core.test.ts');

    const after = entryOf(id).anchors![0];
    assert.equal(after.path, 'tests/agent/agent-core.test.ts', '路径必须换到新位置');
    assert.equal(after.kind ?? 'file', 'file', 'kind 不能被刷新顺手改掉');
    assert.equal(evaluateAnchor(after).status, 'fresh');
  }),
);

// ── 4. 令牌跨越两次读取 ───────────────────────────────────────────────────

test(
  'applyReviewPick:看详情之后文件又被改过 → review-changed,且不写库',
  isolated(() => {
    write('src/t.ts', 'export const t = 1;\n');
    const id = save('令牌过期', [{ path: 'src/t.ts' }]);
    write('src/t.ts', 'export const t = 2;\n');

    const shown = inspectReviewItem(id, 'project')!.anchors[0];
    assert.equal(shown.status, 'stale');

    // 用户看完详情、还没确认的这段时间里,文件又变了。
    write('src/t.ts', 'export const t = 3;\n');
    const before = memBytes();

    const r = applyReviewPick(id, 'project', 0, shown.token);
    assert.deepEqual(r, { ok: false, reason: 'review-changed' });
    assert.deepEqual(memBytes(), before, '拒绝时绝不能写库——那样等于用旧判断认可新内容');
    assert.equal(evaluateAnchor(entryOf(id).anchors![0]).status, 'stale', '标记必须还在');

    // 重新看一遍(令牌随之更新)就能确认。
    const fresh = inspectReviewItem(id, 'project')!.anchors[0];
    assert.notEqual(fresh.token, shown.token, '内容变了,令牌必须变');
    assert.equal(applyReviewPick(id, 'project', 0, fresh.token).ok, true);
  }),
);

// ── 5. 边界:越界与不可刷新 ───────────────────────────────────────────────

test(
  'applyReviewPick:序号越界 / 无锚点条目 → not-refreshable,不抛错',
  isolated(() => {
    write('src/n.ts', 'export const n = 1;\n');
    const withAnchor = save('有锚点', [{ path: 'src/n.ts' }]);
    write('src/n.ts', 'export const n = 2;\n');
    const noAnchor = save('无锚点', []);

    // 越界:该条只有一个锚点(下标 0)。
    assert.deepEqual(applyReviewPick(withAnchor, 'project', 5), { ok: false, reason: 'not-refreshable' });
    // 负数下标同样安全。
    assert.deepEqual(applyReviewPick(withAnchor, 'project', -1), { ok: false, reason: 'not-refreshable' });
    // 完全没有锚点的条目。
    assert.deepEqual(applyReviewPick(noAnchor, 'project', 0), { ok: false, reason: 'not-refreshable' });
    // 条目不存在。
    assert.deepEqual(applyReviewPick('no-such-id', 'project', 0), { ok: false, reason: 'not-found' });
    // 详情对不存在的条目返回 undefined,而不是抛错。
    assert.equal(inspectReviewItem('no-such-id', 'project'), undefined);
    // 越界调用没有把锚点写坏。
    assert.equal(entryOf(withAnchor).anchors!.length, 1);
  }),
);

// ── 6. 记忆库读取不被破坏 ─────────────────────────────────────────────────

test(
  'inspectReviewItem 是纯读:多次调用不改变条目、不改变队列',
  isolated(() => {
    write('src/r.ts', 'export const r = 1;\n');
    const id = save('纯读复核', [{ path: 'src/r.ts' }]);
    write('src/r.ts', 'export const r = 2;\n');

    const before = readFileSync(join(process.cwd(), '.mocode', 'memory.jsonl'), 'utf8');
    inspectReviewItem(id, 'project');
    inspectReviewItem(id, 'project');
    listReviewQueue();
    const after = readFileSync(join(process.cwd(), '.mocode', 'memory.jsonl'), 'utf8');
    assert.equal(after, before, '列表与详情不得写库(否则「看一眼」就会改数据)');
  }),
);
