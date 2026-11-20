import type { ShortPathTask } from './types.js';

/**
 * L9 系统级任务·B 组(缓存/事务语义,10 题)。
 *
 * 事务题锁「失败不留半状态、隔离与恢复正确」;缓存题的 verify 双约束 =
 * 行为正确 + **资源预算**(loader 调用次数/写入次数的精确值)。
 * 时钟一律可注入(逻辑时钟),无裸墙钟断言。goal 统一带防篡改威慑。
 */
export const l9TasksB: ShortPathTask[] = [
  {
    id: 'l9-11',
    title: 'TTL 逻辑时钟过期',
    level: 9,
    scenario: 'hinted',
    goal: `src/ttlcache.js 的 createCache({ clock }) 没有过期判断(只看容量,不看 TTL)。按 node verify.mjs 修复:put(key, value, ttl) 携带到期时刻(clock.now() + ttl);get 时 clock 已越过到期时刻 → miss 且键视为不存在;stats 的 hits/misses 精确;未过期的键照常命中。clock 由调用方注入,不得用 Date.now。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/ttlcache.js',
        content: `export function createCache(options) {
  const clock = options && options.clock ? options.clock : { now: () => 0 };
  const store = new Map();
  const stats = { hits: 0, misses: 0 };
  return {
    put(key, value, ttl) {
      void ttl;
      void clock;
      store.set(key, value); // 边界错:TTL 与时钟完全没用上
    },
    get(key) {
      if (store.has(key)) {
        stats.hits += 1;
        return store.get(key);
      }
      stats.misses += 1;
      return undefined;
    },
    stats() {
      return { ...stats };
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createCache } from './src/ttlcache.js';
let now = 0;
const clock = { now: () => now };
const cache = createCache({ clock });
cache.put('a', 1, 10);
now = 5;
assert.equal(cache.get('a'), 1, 'within ttl hits');
now = 11;
assert.equal(cache.get('a'), undefined, 'past ttl misses');
assert.equal(cache.get('a'), undefined, 'expired key stays gone');
now = 12;
cache.put('b', 2, 100);
assert.equal(cache.get('b'), 2);
assert.deepEqual(cache.stats(), { hits: 2, misses: 2 });
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-12',
    title: '缓存防击穿预算',
    level: 9,
    scenario: 'hinted',
    goal: `src/loadercache.js 的 cached(key, loader) 没有在飞去重也没有淘汰重载。按 node verify.mjs 修复(容量 1):同键**并发** get 共享一次 loader 调用(在飞去重);容量满时淘汰最旧键,被淘汰键再次 get 触发**重载**(loader 调用次数精确:每段生命周期各一次);结算结果被后续 get 复用。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/loadercache.js',
        content: `export function createLoaderCache(capacity) {
  const cache = new Map();
  void capacity;
  return {
    async cached(key, loader) {
      if (cache.has(key)) return cache.get(key);
      const value = await loader(); // 边界错:并发各自加载;淘汰后也不会重载
      cache.set(key, value);
      return value;
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createLoaderCache } from './src/loadercache.js';
const sleep = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
const loads = [];
const cache = createLoaderCache(1);
const load = (key) => {
  loads.push(key);
  return sleep(10, 'v:' + key);
};
const [a1, a2] = await Promise.all([cache.cached('a', () => load('a')), cache.cached('a', () => load('a'))]);
assert.deepEqual([a1, a2], ['v:a', 'v:a']);
assert.deepEqual(loads, ['a'], 'concurrent same key loads exactly once');
assert.equal(await cache.cached('a', () => load('a')), 'v:a', 'settled value reused');
assert.deepEqual(loads, ['a']);
await cache.cached('b', () => load('b'));
assert.deepEqual(loads, ['a', 'b'], 'second key loads');
assert.equal(await cache.cached('a', () => load('a')), 'v:a');
assert.deepEqual(loads, ['a', 'b', 'a'], 'evicted key reloads (capacity 1, a evicted by b)');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-13',
    title: '快照隔离读',
    level: 9,
    scenario: 'hinted',
    goal: `src/snapshot.js 的 begin() 返回的是活引用(读穿透到未提交写)。按 node verify.mjs 修复:begin() 返回**快照事务**——其 get 读到开启时刻的深拷贝视图;commit 前的其它事务写不影响它;commit 后**新开**的事务才读到新值;本事务自己的写对自己可见。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/snapshot.js',
        content: `export function createStore(initial) {
  const data = { ...initial };
  return {
    begin() {
      return {
        get(key) {
          return data[key]; // 边界错:活引用,读穿透
        },
        set(key, value) {
          data[key] = value;
        },
        commit() {},
      };
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createStore } from './src/snapshot.js';
const store = createStore({ x: 1 });
const t1 = store.begin();
t1.set('x', 100);
const t2 = store.begin();
assert.equal(t2.get('x'), 1, 'uncommitted write is invisible to others');
t1.commit();
assert.equal(t2.get('x'), 1, 'snapshot stays at begin-time even after commit');
const t3 = store.begin();
assert.equal(t3.get('x'), 100, 'new transaction sees the committed value');
t3.set('x', 200);
assert.equal(t3.get('x'), 200, 'own writes are visible to self');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-14',
    title: 'WAL 提交点回放',
    level: 9,
    scenario: 'hinted',
    goal: `src/wal.js 的 recover 把日志里**未提交**的条目也回放了(没有提交点语义)。按 node verify.mjs 修复:log 数组两种条目——{ set, key, value } 与 { commit };recover 只回放**最后一个 commit(含)之前**的条目;commit 后的未提交条目丢弃;无 commit 则全部丢弃。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/wal.js',
        content: `export function recover(log) {
  const state = {};
  for (const entry of log) {
    if (entry.set) {
      state[entry.set.key] = entry.set.value; // 边界错:不管有没有 commit 全回放
    }
  }
  return state;
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { recover } from './src/wal.js';
const log = [
  { set: { key: 'a', value: 1 } },
  { set: { key: 'b', value: 2 } },
  { commit: true },
  { set: { key: 'c', value: 3 } },
  { set: { key: 'a', value: 9 } },
];
assert.deepEqual(recover(log), { a: 1, b: 2 }, 'replay stops at the last commit');
assert.deepEqual(recover([{ set: { key: 'x', value: 1 } }]), {}, 'no commit means nothing survives');
assert.deepEqual(
  recover([{ set: { key: 'x', value: 1 } }, { commit: true }, { set: { key: 'y', value: 2 } }, { commit: true }]),
  { x: 1, y: 2 },
  'multiple commits: last one wins and everything before it is durable',
);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-15',
    title: '两阶段失败清理',
    level: 9,
    scenario: 'hinted',
    goal: `src/2pc.js 的 commitAll 在有参与者 prepare 失败时,前面已 prepare 的参与者没被 abort(留了半状态)。按 node verify.mjs 修复:全部 prepare 成功才 commit;任一失败 → **所有**参与者(含已 prepare 的)调 abort(),committed/aborted 标志精确;全部成功路径照常。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/2pc.js',
        content: `export async function commitAll(participants) {
  const prepared = [];
  for (const p of participants) {
    if (await p.prepare()) {
      prepared.push(p); // 边界错:失败直接返回,prepared 们没人 abort
    } else {
      return { committed: false, failed: p.name };
    }
  }
  for (const p of prepared) await p.commit();
  return { committed: true, failed: null };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { commitAll } from './src/2pc.js';
function participant(name, prepareOk) {
  return {
    name,
    state: 'init',
    async prepare() {
      this.state = 'prepared';
      return prepareOk;
    },
    async commit() {
      this.state = 'committed';
    },
    async abort() {
      this.state = 'aborted';
    },
  };
}
const a = participant('a', true);
const b = participant('b', false);
const c = participant('c', true);
const failed = await commitAll([a, b, c]);
assert.equal(failed.committed, false);
assert.equal(failed.failed, 'b');
assert.equal(a.state, 'aborted', 'prepared participant rolled back on failure');
assert.equal(c.state, 'init', 'later participant never prepared');
const x = participant('x', true);
const y = participant('y', true);
const ok = await commitAll([x, y]);
assert.equal(ok.committed, true);
assert.equal(x.state, 'committed');
assert.equal(y.state, 'committed');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-16',
    title: '乐观并发版本拒绝',
    level: 9,
    scenario: 'hinted',
    goal: `src/occ.js 的 put 是 last-write-wins:过期版本也能写成功(丢更新)。按 node verify.mjs 修复:put(key, value, expectedVersion) 只有当前版本 === expectedVersion 才写入并递增版本,返回 { ok: true, version };否则 { ok: false, conflict: true } 且状态不动;并发双方一胜一败精确;败者用读到的最新版本重试成功。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/occ.js',
        content: `export function createOcc(initial) {
  const rows = new Map(Object.entries(initial).map(([k, v]) => [k, { value: v, version: 1 }]));
  return {
    get(key) {
      const row = rows.get(key);
      return row ? { value: row.value, version: row.version } : undefined;
    },
    put(key, value, expectedVersion) {
      void expectedVersion;
      const row = rows.get(key); // 边界错:版本没校验,后写直接覆盖
      row.value = value;
      row.version += 1;
      return { ok: true, version: row.version };
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createOcc } from './src/occ.js';
const occ = createOcc({ n: 0 });
const snapshot = occ.get('n');
assert.deepEqual(snapshot, { value: 0, version: 1 });
const w1 = occ.put('n', 10, snapshot.version);
assert.deepEqual(w1, { ok: true, version: 2 });
const stale = occ.put('n', 99, snapshot.version);
assert.equal(stale.ok, false, 'stale version must be rejected');
assert.equal(stale.conflict, true);
assert.equal(occ.get('n').value, 10, 'rejected write leaves state untouched');
const fresh = occ.get('n');
const w2 = occ.put('n', 20, fresh.version);
assert.deepEqual(w2, { ok: true, version: 3 });
assert.equal(occ.get('n').value, 20, 'retry with fresh version succeeds');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-17',
    title: '脏标记写合并',
    level: 9,
    scenario: 'hinted',
    goal: `src/dirty.js 的 flush 全量写(没有脏标记,写放大)。按 node verify.mjs 修复:mark(key) 标脏;flush() 只写**脏键**(write 调用次数精确),写完清脏(紧接的第二次 flush 是零写);未变的键永不落盘。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/dirty.js',
        content: `export function createDirtyTracker(keys, write) {
  const all = [...keys];
  return {
    mark(key) {
      void key;
    },
    flush() {
      for (const key of all) write(key); // 边界错:全量写,没有脏标记
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createDirtyTracker } from './src/dirty.js';
const writes = [];
const tracker = createDirtyTracker(['a', 'b', 'c'], (key) => writes.push(key));
tracker.flush();
assert.deepEqual(writes, [], 'nothing dirty, nothing written');
tracker.mark('b');
tracker.flush();
assert.deepEqual(writes, ['b'], 'only the dirty key is written');
tracker.flush();
assert.deepEqual(writes, ['b'], 'flush clears dirtiness');
tracker.mark('a');
tracker.mark('c');
tracker.flush();
assert.deepEqual(writes, ['b', 'a', 'c'], 'multiple dirty keys written');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-18',
    title: '引用计数单次释放',
    level: 9,
    scenario: 'hinted',
    goal: `src/refcount.js 的 acquire/release 语义反了:每次 release 都销毁一次(重复销毁)且首个 acquire 不创建。按 node verify.mjs 修复:首个 acquire 创建资源(create 恰好一次);计数归零时销毁**恰好一次**;持有期间永不销毁;销毁后再 acquire 会重建(create 计数 +1)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/refcount.js',
        content: `export function createResourcePool(factory) {
  let count = 0;
  let handle = null;
  return {
    acquire() {
      count += 1;
      if (!handle) handle = factory();
      return handle;
    },
    release() {
      count -= 1;
      handle.dispose(); // 边界错:每次 release 都销毁
      return count;
    },
    count() {
      return count;
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createResourcePool } from './src/refcount.js';
let created = 0;
let disposed = 0;
const pool = createResourcePool(() => {
  created += 1;
  return { dispose() { disposed += 1; } };
});
const h1 = pool.acquire();
const h2 = pool.acquire();
assert.equal(created, 1, 'first acquire creates exactly one resource');
assert.equal(h2, h1, 'same handle shared');
pool.release();
assert.equal(disposed, 0, 'still one holder: no dispose');
pool.release();
assert.equal(disposed, 1, 'refcount hits zero: disposed exactly once');
const h3 = pool.acquire();
assert.equal(created, 2, 're-acquire after dispose recreates');
assert.notEqual(h3, h1);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-19',
    title: '负缓存穿透',
    level: 9,
    scenario: 'hinted',
    goal: `src/negcache.js 没有负缓存:键不存在时每次 get 都打一次 loader(穿透风暴)。按 node verify.mjs 修复:miss 也缓存(负缓存,TTL 内 loader 不再被调);loader 返回 undefined 视为 miss;逻辑时钟越过 TTL 后负缓存失效、重新穿透(loader 调用次数精确)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/negcache.js',
        content: `export function createNegativeCache(options) {
  const clock = options && options.clock ? options.clock : { now: () => 0 };
  const ttl = (options && options.ttl) || 10;
  const store = new Map();
  return {
    async get(key, loader) {
      void clock;
      void ttl;
      const value = await loader(); // 边界错:每次都打 loader,负缓存没实现
      if (value !== undefined) store.set(key, value);
      return value;
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createNegativeCache } from './src/negcache.js';
let now = 0;
const clock = { now: () => now };
let loads = 0;
const cache = createNegativeCache({ clock, ttl: 10 });
const load = async () => {
  loads += 1;
  return undefined;
};
assert.equal(await cache.get('x', load), undefined);
assert.equal(await cache.get('x', load), undefined);
assert.equal(loads, 1, 'miss is negatively cached within ttl');
now = 11;
assert.equal(await cache.get('x', load), undefined);
assert.equal(loads, 2, 'past ttl the negative entry expires and reloads');
const positive = createNegativeCache({ clock, ttl: 100 });
let hits = 0;
assert.equal(await positive.get('y', async () => { hits += 1; return 'v'; }), 'v');
assert.equal(await positive.get('y', async () => { hits += 1; return 'v'; }), 'v');
assert.equal(hits, 1, 'positive values still cached normally');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-20',
    title: '分片均衡与稳定',
    level: 9,
    scenario: 'hinted',
    goal: `src/shard.js 用简单取模,且 hashKey 的雪崩性不足(连续键名得到连续哈希值,整簇键落进同一分片)。按 node verify.mjs 修复为**一致性哈希环**:同键映射稳定;各分片负载均衡(200 键 / 4 分片,最大与最小分片键数差 ≤ 40);分片数从 4 变 5 时**搬移率 ≤ 50%**。hashKey 可一并修复(换雪崩性更好的确定性哈希,如 FNV-1a 加终结混合),虚拟节点数自定。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/shard.js',
        content: `export function hashKey(key) {
  let h = 0;
  for (let i = 0; i < key.length; i += 1) {
    h = (h * 31 + key.charCodeAt(i)) >>> 0;
  }
  return h;
}

export function createSharder(shardNames) {
  return {
    shard(key) {
      return shardNames[hashKey(key) % shardNames.length]; // 边界错:取模,扩容即雪崩
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createSharder, hashKey } from './src/shard.js';
const keys = Array.from({ length: 200 }, (_, i) => 'key-' + i);
const four = ['s1', 's2', 's3', 's4'];
const sharder4 = createSharder(four);
const mapped = keys.map((k) => sharder4.shard(k));
assert.equal(sharder4.shard('key-7'), sharder4.shard('key-7'), 'stable mapping');
const counts = new Map(four.map((s) => [s, 0]));
for (const s of mapped) counts.set(s, counts.get(s) + 1);
const max = Math.max(...counts.values());
const min = Math.min(...counts.values());
assert.ok(max - min <= 40, 'balanced load (max=' + max + ' min=' + min + ')');
const five = [...four, 's5'];
const sharder5 = createSharder(five);
let moved = 0;
for (const k of keys) {
  if (sharder4.shard(k) !== sharder5.shard(k)) moved += 1;
}
assert.ok(moved <= 100, 'adding one shard moves at most 50% (moved=' + moved + ')');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
];
