/**
 * R19 回流:采纳裁决 → 封顶淘汰的次序。
 *
 * 钉的是「观测闭环的另一半」。R19 早就能回答「这条被送了多少次、模型判它有没有用」,
 * 但真实库里那些答案**没有任何消费者**:`work-app-path-menu-absolute-paths` 被投递 276 次、
 * 判「不适用」44 次、采纳 0 次,依然按「最近投递」活着,而 active 已占 MAX_ACTIVE 的 81%。
 *
 * 四条边界:
 *  1. 判据要**三个条件同时成立**(不适用≥3 ∧ 采纳=0 ∧ 投递≥3),任何一个不成立都不算低效
 *     —— 尤其是「只投过一次」不能算,样本量为 1 的结论会把新记忆直接按进淘汰队首;
 *  2. 账本缺失/损坏必须退化成空集合,GC 的排序退回原样,绝不抛;
 *  3. 缓存按 (mtime, size) 失效:GC 在启动/轮末/反思三处都会问,1.7 MB 账本不能每次重扫;
 *  4. 只在**封顶淘汰**时改变次序 —— 且 adopted>0 会自动翻案(下次统计自然出队)。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __resetAdoptionFeedbackCacheForTests, loadLowValueFeedback } from '../../src/memory/adoption-feedback.js';
import { gcMemories, loadAll, saveEntry, __resetPendingRecallForTests } from '../../src/memory/store.js';
import { buildMemoryHealth, formatMemoryHealth } from '../../src/memory/health.js';
import { MAX_ACTIVE } from '../../src/tools/constants.js';

function isolated(fn: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    // home / proj 必须分离:同目录会让 loadAll 把同一文件当 global 与 project 读两遍。
    const root = mkdtempSync(join(tmpdir(), 'mocode-adopt-feedback-'));
    const homeDir = join(root, 'home');
    const projDir = join(root, 'proj');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    const home = process.env.HOME;
    const up = process.env.USERPROFILE;
    const cwd = process.cwd();
    const memEnv = process.env.MEMORY_ENABLED;
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.MEMORY_ENABLED = 'true';
    process.chdir(projDir);
    __resetAdoptionFeedbackCacheForTests();
    try {
      await fn();
    } finally {
      __resetAdoptionFeedbackCacheForTests();
      __resetPendingRecallForTests();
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

const ledgerFile = (): string => join(process.cwd(), '.mocode', 'memory-adoption.jsonl');
const memoryFile = (): string => join(process.cwd(), '.mocode', 'memory.jsonl');

let seq = 0;

/** 造一条账本行。id 必须唯一(账本按行累计,重复 id 不影响,但便于断言)。 */
function ledgerRow(memoryId: string, kind: 'delivered' | 'evaluated', verdict?: 'adopted' | 'not_applicable'): object {
  seq += 1;
  const base = { id: `row-${seq}`, at: new Date().toISOString(), memoryId, channel: 'turn_recall', kind };
  return kind === 'evaluated' ? { ...base, deliveryId: `d-${seq}`, verdict } : base;
}

/** 直接写账本(测试要的是确定的历史,不是走一遍真实投递路径)。 */
function writeLedger(rows: object[]): void {
  mkdirSync(join(process.cwd(), '.mocode'), { recursive: true });
  writeFileSync(ledgerFile(), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function seedFact(name: string): string {
  const r = saveEntry({ name, summary: `${name} 摘要`, body: `${name} 正文` });
  assert.ok(r.ok, `前置:${name} 应写入成功`);
  return (r as { ok: true; id: string }).id;
}

/** 直接改 JSONL 里的字段(模拟「这条被主动检索过很多次」)。 */
function patchEntry(id: string, patch: Record<string, unknown>): void {
  const lines = readFileSync(memoryFile(), 'utf8')
    .split('\n')
    .filter((l) => l.trim());
  const out = lines.map((l) => {
    const e = JSON.parse(l) as Record<string, unknown>;
    return e.id === id ? JSON.stringify({ ...e, ...patch }) : l;
  });
  writeFileSync(memoryFile(), out.join('\n') + '\n', 'utf8');
}

// ── 判据 ──────────────────────────────────────────────────────────────────

test(
  'R19 回流:判据是「不适用≥3 ∧ 采纳=0 ∧ 投递≥3」三者同时成立',
  isolated(() => {
    writeLedger([
      // 低效:3 次不适用 + 3 次投递 + 0 采纳
      ledgerRow('low', 'delivered'),
      ledgerRow('low', 'delivered'),
      ledgerRow('low', 'delivered'),
      ledgerRow('low', 'evaluated', 'not_applicable'),
      ledgerRow('low', 'evaluated', 'not_applicable'),
      ledgerRow('low', 'evaluated', 'not_applicable'),
      // 有过一次采纳 → 自动翻案,不进集合
      ledgerRow('adopted-once', 'delivered'),
      ledgerRow('adopted-once', 'delivered'),
      ledgerRow('adopted-once', 'delivered'),
      ledgerRow('adopted-once', 'delivered'),
      ledgerRow('adopted-once', 'evaluated', 'not_applicable'),
      ledgerRow('adopted-once', 'evaluated', 'not_applicable'),
      ledgerRow('adopted-once', 'evaluated', 'not_applicable'),
      ledgerRow('adopted-once', 'evaluated', 'adopted'),
      // 只投递 1 次却判了 3 次不适用(账本被手工改过/历史遗留)→ 样本量不足,不进
      ledgerRow('thin', 'delivered'),
      ledgerRow('thin', 'evaluated', 'not_applicable'),
      ledgerRow('thin', 'evaluated', 'not_applicable'),
      ledgerRow('thin', 'evaluated', 'not_applicable'),
      // 只判 2 次不适用 → 掉在阈值下
      ledgerRow('almost', 'delivered'),
      ledgerRow('almost', 'delivered'),
      ledgerRow('almost', 'delivered'),
      ledgerRow('almost', 'evaluated', 'not_applicable'),
      ledgerRow('almost', 'evaluated', 'not_applicable'),
      // 全是 unclear:模型说不清 ≠ 判无关,不能算低效
      ledgerRow('unclear-only', 'delivered'),
      ledgerRow('unclear-only', 'delivered'),
      ledgerRow('unclear-only', 'delivered'),
      ledgerRow('unclear-only', 'evaluated', 'not_applicable'),
      ledgerRow('unclear-only', 'evaluated', 'not_applicable'),
      ledgerRow('unclear-only', 'evaluated', 'not_applicable'),
      ledgerRow('unclear-only', 'evaluated', 'adopted'),
    ]);

    const fb = loadLowValueFeedback();
    assert.deepEqual([...fb.ids], ['low'], '只有三个条件都满足的那条进集合');
    assert.equal(fb.stats.entries, 1);
    assert.equal(fb.stats.delivered, 3);
    assert.equal(fb.stats.notApplicable, 3);
    assert.equal(fb.stats.adopted, 0);
  }),
);

test(
  'R19 回流:账本缺失或整行损坏 → 空集合与全零,绝不抛',
  isolated(() => {
    assert.equal(existsSync(ledgerFile()), false);
    const missing = loadLowValueFeedback();
    assert.equal(missing.ids.size, 0);
    assert.equal(missing.stats.entries, 0);

    // .mocode 目录此刻还不存在(前面只读了缺失路径),写坏账本前要自己建。
    mkdirSync(join(process.cwd(), '.mocode'), { recursive: true });
    writeFileSync(ledgerFile(), '{not json}\n[1,2,3]\n"a string"\n', 'utf8');
    __resetAdoptionFeedbackCacheForTests();
    const broken = loadLowValueFeedback();
    assert.equal(broken.ids.size, 0, '坏行必须跳过,而不是让 GC 排序崩掉');
  }),
);

test(
  'R19 回流:缓存按 (mtime, size) 失效,账本没变时不重扫',
  isolated(() => {
    writeLedger([ledgerRow('m1', 'delivered'), ledgerRow('m1', 'delivered'), ledgerRow('m1', 'delivered')]);
    const first = loadLowValueFeedback();
    assert.equal(first.ids.size, 0, '没有 evaluated 行 → 无低效条目');

    // 同一文件未变:必须复用同一个对象(证明没重扫)。
    assert.equal(loadLowValueFeedback(), first);

    // 追加后 size 变了 → 必须重扫,而不是继续用旧结果。
    writeFileSync(
      ledgerFile(),
      readFileSync(ledgerFile(), 'utf8') +
        [
          ledgerRow('m1', 'evaluated', 'not_applicable'),
          ledgerRow('m1', 'evaluated', 'not_applicable'),
          ledgerRow('m1', 'evaluated', 'not_applicable'),
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') +
        '\n',
      'utf8',
    );
    const second = loadLowValueFeedback();
    assert.notEqual(second, first, 'size 变化必须让缓存失效');
    assert.deepEqual([...second.ids], ['m1']);
  }),
);

// ── GC 降位 ───────────────────────────────────────────────────────────────

/**
 * 造出「封顶溢出 1 条」的局面,并让其中一条拥有**最高的** recallCount。
 *
 * 这样断言才有意义:按原口径(recallCount 升序)它绝不会被淘汰,
 * 只有采纳回流把它排到队首时才会 —— 否则「低效条目恰好也被 recallCount 选中」
 * 会让测试变成永真。
 */
function seedOverflowWithHighRecallLowValue(): { lowValueId: string; normalId: string } {
  let lowValueId = '';
  let normalId = '';
  for (let i = 0; i < MAX_ACTIVE + 1; i++) {
    const id = seedFact(`fact-${i}`);
    if (i === 0) lowValueId = id;
    if (i === 1) normalId = id;
  }
  patchEntry(lowValueId, { recallCount: 9, lastRecalledAt: new Date().toISOString() });
  return { lowValueId, normalId };
}

test(
  'R19 回流:封顶淘汰时低效条目排在队首,即使它的 recallCount 最高',
  isolated(() => {
    const { lowValueId, normalId } = seedOverflowWithHighRecallLowValue();
    writeLedger([
      ledgerRow(lowValueId, 'delivered'),
      ledgerRow(lowValueId, 'delivered'),
      ledgerRow(lowValueId, 'delivered'),
      ledgerRow(lowValueId, 'evaluated', 'not_applicable'),
      ledgerRow(lowValueId, 'evaluated', 'not_applicable'),
      ledgerRow(lowValueId, 'evaluated', 'not_applicable'),
    ]);

    const gc = gcMemories();
    assert.equal(gc.capped, 1, '封顶只淘汰超出 MAX_ACTIVE 的那一条');
    assert.equal(gc.lowValueCapped, 1, '被淘汰的正是历史零采纳那条');
    const all = loadAll();
    assert.equal(all.find((e) => e.id === lowValueId)?.status, 'archived');
    assert.equal(all.find((e) => e.id === normalId)?.status, 'active', 'recallCount 为 0 的普通条目反而留下');
  }),
);

test(
  'R19 回流:没有低效条目时次序与旧口径一致(不引入行为变化)',
  isolated(() => {
    const { lowValueId, normalId } = seedOverflowWithHighRecallLowValue();

    const gc = gcMemories();
    assert.equal(gc.capped, 1);
    assert.equal(gc.lowValueCapped, 0, '账本里没有低效条目 → 回流不参与');
    const all = loadAll();
    assert.equal(all.find((e) => e.id === lowValueId)?.status, 'active', '高 recall 条目不应被淘汰');
    assert.notEqual(all.find((e) => e.id === normalId)?.status, 'active', '按原口径淘汰 recallCount 低的那条');
  }),
);

test(
  'R19 回流:出现过 adopted 后自动翻案,不再优先淘汰',
  isolated(() => {
    const { lowValueId, normalId } = seedOverflowWithHighRecallLowValue();
    writeLedger([
      ledgerRow(lowValueId, 'delivered'),
      ledgerRow(lowValueId, 'delivered'),
      ledgerRow(lowValueId, 'delivered'),
      ledgerRow(lowValueId, 'evaluated', 'not_applicable'),
      ledgerRow(lowValueId, 'evaluated', 'not_applicable'),
      ledgerRow(lowValueId, 'evaluated', 'not_applicable'),
      ledgerRow(lowValueId, 'evaluated', 'adopted'),
    ]);

    const gc = gcMemories();
    assert.equal(gc.lowValueCapped, 0, '采纳过一次即翻案');
    const all = loadAll();
    assert.equal(all.find((e) => e.id === lowValueId)?.status, 'active');
    assert.notEqual(all.find((e) => e.id === normalId)?.status, 'active');
  }),
);

// ── 可见性 ────────────────────────────────────────────────────────────────

test(
  'R19 回流:健康快照与渲染都要能看到(0 条也输出,避免又一条「装了但不亮」)',
  isolated(() => {
    seedFact('普通事实');
    let health = buildMemoryHealth();
    assert.equal(health.adoptionFeedback.lowValue, 0);
    const zeroLines = formatMemoryHealth(health).join('\n');
    assert.match(zeroLines, /采纳回流:低效 0 条/);
    assert.match(zeroLines, /无「判不适用≥3 且从未采纳」的条目/);

    writeLedger([
      ledgerRow('x', 'delivered'),
      ledgerRow('x', 'delivered'),
      ledgerRow('x', 'delivered'),
      ledgerRow('x', 'evaluated', 'not_applicable'),
      ledgerRow('x', 'evaluated', 'not_applicable'),
      ledgerRow('x', 'evaluated', 'not_applicable'),
    ]);
    health = buildMemoryHealth();
    assert.equal(health.adoptionFeedback.lowValue, 1);
    assert.equal(health.adoptionFeedback.delivered, 3);
    const lines = formatMemoryHealth(health).join('\n');
    assert.match(lines, /采纳回流:低效 1 条/);
    assert.match(lines, /合计投递 3 次 · 判不适用 3 次 · 采纳 0 次/);
  }),
);
