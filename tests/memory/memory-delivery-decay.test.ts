/**
 * R20 记忆留存漏斗:送达参与衰减 + 反思来源标注。
 *
 * 修的是一个实测出来的结构性问题:真实库 112 条里 67 条已归档(60% churn),其中 36 条
 * `recallCount=0` —— 它们每天被 R18 投递进上下文,却在 30 天整点被当成「没人用」清掉。
 * 根因是 `gcMemories` 的衰减只认 `lastRecalledAt`(只有主动 memory_search 会写),
 * 而 R18/前摄/锚点回注**刻意**不 bump recallCount(否则静默投递会把条目永久钉在索引顶部)。
 * 于是「投递」既没资格进索引、也没资格留在库里。
 *
 * 修法是**加一个只喂 GC 的时刻**:`lastDeliveredAt`,由所有投递通道的唯一汇聚点
 * `recordMemoryDelivery` 统一记。这里钉住四条边界:
 *  1. 投递不 bump recallCount(索引信号不被污染);
 *  2. 投递时刻会落盘(否则进程退出即丢,等于没修);
 *  3. 31 天未召回但有近期投递 → 不衰减;两者都旧 → 照常衰减;
 *  4. 反思写入的条目带 `source.session`(此前完全没传,产物被打成 `[tool]`)。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  saveEntry,
  loadAll,
  gcMemories,
  touchEntryDelivery,
  flushRecallStats,
  __resetPendingRecallForTests,
} from '../../src/memory/store.js';
import { recordMemoryDelivery, __resetAdoptionForTests } from '../../src/memory/adoption.js';
import { runReflection } from '../../src/memory/reflect.js';
import { __setChatCreateImpl } from '../../src/llm/index.js';
import { setCurrentSessionId } from '../../src/session/state.js';

function isolated(fn: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'mocode-delivery-'));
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
    try {
      await fn();
    } finally {
      __setChatCreateImpl(null);
      __resetPendingRecallForTests();
      __resetAdoptionForTests();
      setCurrentSessionId(undefined, projDir);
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

function sse(content: string | null): AsyncIterable<unknown> {
  return {
    async *[Symbol.asyncIterator]() {
      yield { choices: [{ delta: { content } }] };
      yield { choices: [{ delta: {} }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    },
  };
}

/** 回拨条目时间,模拟「创建很久了」。 */
function ageEntry(id: string, days: number): void {
  const file = join(process.cwd(), '.mocode', 'memory.jsonl');
  const entry = JSON.parse(readFileSync(file, 'utf8').split('\n').filter(Boolean)[0]!) as {
    id: string;
    createdAt: string;
    updatedAt: string;
    lastRecalledAt: string | null;
  };
  assert.equal(entry.id, id, 'fixture 应只有一个条目');
  const old = new Date(Date.now() - days * 86400000).toISOString();
  entry.createdAt = old;
  entry.updatedAt = old;
  entry.lastRecalledAt = null;
  writeFileSync(file, JSON.stringify(entry), 'utf8');
}

test(
  'touchEntryDelivery: 只记送达时刻,不 bump recallCount(索引信号不被污染)',
  isolated(() => {
    const r = saveEntry({ name: '投递不涨召回', summary: 's', body: 'b' });
    assert.ok(r.ok);
    const id = (r as { ok: true; id: string }).id;

    recordMemoryDelivery(id, 'turn_recall');
    const e = loadAll().find((x) => x.id === id)!;
    assert.equal(e.recallCount, 0, '静默投递不能被算成「模型主动检索过」');
    assert.equal(e.lastRecalledAt, null);
    assert.ok(e.lastDeliveredAt, '送达时刻必须可见(内存脏集已生效)');
  }),
);

test(
  'flushRecallStats: 送达时刻落盘 —— 不落盘的话进程一退就白修了',
  isolated(() => {
    const r = saveEntry({ name: '送达要落盘', summary: 's', body: 'b' });
    assert.ok(r.ok);
    const id = (r as { ok: true; id: string }).id;
    touchEntryDelivery(id, new Date().toISOString());
    assert.equal(flushRecallStats(), 1);

    const onDisk = JSON.parse(readFileSync(join(process.cwd(), '.mocode', 'memory.jsonl'), 'utf8')) as {
      lastDeliveredAt?: string;
    };
    assert.ok(onDisk.lastDeliveredAt, 'flush 后必须写进 JSONL');
    // 落盘后再读不应丢掉(脏集已清,值在文件里)。
    assert.ok(loadAll().find((x) => x.id === id)?.lastDeliveredAt);
  }),
);

test(
  'gcMemories: 31 天未召回但有近期投递 → 不衰减(这正是 60% churn 的解)',
  isolated(() => {
    const r = saveEntry({ name: '天天被投递的旧条目', summary: 's', body: 'b' });
    assert.ok(r.ok);
    const id = (r as { ok: true; id: string }).id;
    ageEntry(id, 31);
    // 昨天刚被 R18 投递过。
    touchEntryDelivery(id, new Date(Date.now() - 86400000).toISOString());
    flushRecallStats();

    const gc = gcMemories();
    assert.equal(gc.decayed, 0, '仍在役的条目不该被当成陈旧清掉');
    assert.equal(loadAll().find((e) => e.id === id)?.status, 'active');
  }),
);

test(
  'gcMemories: 投递和召回都超过 30 天 → 照常衰减(修的是漏网,不是取消衰减)',
  isolated(() => {
    const r = saveEntry({ name: '真的没人用的旧条目', summary: 's', body: 'b' });
    assert.ok(r.ok);
    const id = (r as { ok: true; id: string }).id;
    ageEntry(id, 40);
    touchEntryDelivery(id, new Date(Date.now() - 35 * 86400000).toISOString());
    flushRecallStats();

    const gc = gcMemories();
    assert.equal(gc.decayed, 1);
    assert.equal(loadAll().find((e) => e.id === id)?.status, 'archived');
  }),
);

test(
  'gcMemories: 主动检索(recallCount>0)仍按 lastRecalledAt 计 —— 三路取最晚,任何一路新都能活',
  isolated(() => {
    const r = saveEntry({ name: '刚被主动检索过的旧条目', summary: 's', body: 'b' });
    assert.ok(r.ok);
    const id = (r as { ok: true; id: string }).id;
    ageEntry(id, 45);
    const file = join(process.cwd(), '.mocode', 'memory.jsonl');
    const e = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    e.recallCount = 2;
    e.lastRecalledAt = new Date(Date.now() - 2 * 86400000).toISOString();
    writeFileSync(file, JSON.stringify(e), 'utf8');

    assert.equal(gcMemories().decayed, 0);
    assert.equal(loadAll().find((x) => x.id === id)?.status, 'active');
  }),
);

test(
  'runReflection: 反思产出的条目带 source.session(此前被打成 [tool])',
  isolated(async () => {
    setCurrentSessionId('sess-abc123', process.cwd());
    __setChatCreateImpl(async () =>
      sse(
        JSON.stringify({
          saves: [
            {
              type: 'fact',
              name: 'reflection-source-check',
              summary: '反思产出的条目应当带来源会话',
              body: 'b',
            },
          ],
          updates: [],
          forgets: [],
          triples: [],
        }),
      ),
    );
    const r = await runReflection('user: 记一下这条');
    assert.equal(r.error, undefined);
    assert.equal(r.saves, 1);
    const saved = loadAll().find((e) => e.id === 'reflection-source-check');
    assert.ok(saved, '条目应写入');
    assert.equal(saved!.source?.session, 'sess-abc123', '来源会话必须落库');
  }),
);
