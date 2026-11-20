import type { ShortPathTask } from './types.js';

/**
 * L9 系统级任务·C 组(流式/管道语义,10 题)。
 *
 * verify 双约束 = 输出正确 + **求值/拉取次数的精确预算**(惰性边界、源拉取数、
 * 阶段重叠深度)。全部确定性:计数器 + 受控 tick,无裸墙钟。
 * goal 统一带防篡改威慑。
 */
export const l9TasksC: ShortPathTask[] = [
  {
    id: 'l9-21',
    title: '惰性求值预算',
    level: 9,
    scenario: 'hinted',
    goal: `src/lazy.js 的 map 是急切的(源全量求值后才返回)。按 node verify.mjs 修复:map(source, fn) 返回惰性序列——**take(n) 只求值前 n 个元素**(fn 调用计数精确);map 本身立即返回不求值任何元素。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/lazy.js',
        content: `export function map(source, fn) {
  const evaluated = source.map(fn); // 边界错:急切求值,源全量跑完
  return {
    take(n) {
      return evaluated.slice(0, n);
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { map } from './src/lazy.js';
const source = Array.from({ length: 1000 }, (_, i) => i);
let fnCalls = 0;
const lazy = map(source, (x) => {
  fnCalls += 1;
  return x * 2;
});
assert.equal(fnCalls, 0, 'map itself evaluates nothing');
assert.deepEqual(lazy.take(3), [0, 2, 4]);
assert.equal(fnCalls, 3, 'take(3) evaluates exactly three elements');
assert.deepEqual(lazy.take(1), [0]);
assert.ok(fnCalls <= 5, 'later take re-evaluates at most its own slice (calls=' + fnCalls + ')');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-22',
    title: '流水线重叠深度',
    level: 9,
    scenario: 'hinted',
    goal: `src/pipeline.js 的 pipe 是串行全缓冲:阶段一全部跑完才开始阶段二。按 node verify.mjs 修复:三段流水线**重叠执行**——阶段二在阶段一还在产出后续元素时就开始处理前面的元素(verify 观察最小重叠深度 ≥ 2);每个元素恰好经过每个阶段一次(计数精确);输出保持源顺序。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/pipeline.js',
        content: `export async function pipe(items, stage1, stage2) {
  const first = [];
  for (const item of items) {
    first.push(await stage1(item)); // 边界错:全缓冲,阶段二没有提前启动
  }
  const second = [];
  for (const item of first) {
    second.push(await stage2(item));
  }
  return second;
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { pipe } from './src/pipeline.js';
const tick = () => new Promise((r) => setImmediate(r));
let s1 = 0;
let s2 = 0;
let overlap = 0;
let inS1 = 0;
let inS2 = 0;
const result = await pipe(
  [1, 2, 3, 4, 5],
  async (item) => {
    inS1 += 1;
    overlap = Math.max(overlap, inS1 + inS2);
    await tick();
    s1 += 1;
    inS1 -= 1;
    return item * 10;
  },
  async (item) => {
    inS2 += 1;
    overlap = Math.max(overlap, inS1 + inS2);
    await tick();
    s2 += 1;
    inS2 -= 1;
    return item + 1;
  },
);
assert.deepEqual(result, [11, 21, 31, 41, 51], 'order preserved through both stages');
assert.equal(s1, 5);
assert.equal(s2, 5, 'every item passes each stage exactly once');
assert.ok(overlap >= 2, 'stages must overlap (max depth=' + overlap + ')');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-23',
    title: '流分接单次拉取',
    level: 9,
    scenario: 'hinted',
    goal: `src/tee.js 的 tee 给每个消费者各拉一遍源(源被消费两次)。按 node verify.mjs 修复:两个消费者看到**完全相同**的元素序列(顺序保持);源生成器**只被拉取 N 次**(每元素一次,不是每消费者一次);先消费的消费者不阻塞另一个(缓存共享)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/tee.js',
        content: `export function tee(sourceFactory) {
  void sourceFactory;
  return {
    consumerA: async () => await sourceFactory().all(),  // 边界错:各自拉源
    consumerB: async () => await sourceFactory().all(),
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { tee } from './src/tee.js';
let pulls = 0;
const stream = () => {
  let i = 0;
  return {
    async next() {
      const current = i;
      i += 1;
      if (current < 5) {
        pulls += 1;
        return { value: current, done: false };
      }
      return { done: true };
    },
    async all() {
      const out = [];
      for (;;) {
        const step = await this.next();
        if (step.done) break;
        out.push(step.value);
      }
      return out;
    },
  };
};
const tap = tee(stream);
const a = await tap.consumerA();
assert.deepEqual(a, [0, 1, 2, 3, 4]);
const b = await tap.consumerB();
assert.deepEqual(b, [0, 1, 2, 3, 4], 'second consumer sees the identical sequence');
assert.equal(pulls, 5, 'source pulled exactly once per element, not per consumer');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-24',
    title: '背压拉取预算',
    level: 9,
    scenario: 'hinted',
    goal: `src/pullstream.js 会一次性把源拉干(消费者还没要就全量预取)。按 node verify.mjs 修复:消费者每 pull() 一次,源才前进一次——**暂停消费期间源拉取计数冻结**(等于已消费数,不是源长度);全部消费完后源恰好吃尽。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/pullstream.js',
        content: `export function createPullStream(source) {
  const materialized = [];
  for (;;) {
    const step = source.next(); // 边界错:构造时全量预取
    if (step.done) break;
    materialized.push(step.value);
  }
  let cursor = 0;
  return {
    pull() {
      if (cursor >= materialized.length) return { done: true };
      const value = materialized[cursor];
      cursor += 1;
      return { value, done: false };
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createPullStream } from './src/pullstream.js';
let nextCalls = 0;
const source = {
  next() {
    nextCalls += 1;
    return nextCalls <= 5 ? { value: nextCalls, done: false } : { done: true };
  },
};
const stream = createPullStream(source);
assert.deepEqual(stream.pull(), { value: 1, done: false });
assert.deepEqual(stream.pull(), { value: 2, done: false });
assert.equal(nextCalls, 2, 'source advances only as the consumer pulls (not pre-materialized)');
for (let i = 0; i < 3; i += 1) stream.pull();
assert.ok(nextCalls <= 6, 'after full consumption the source is exactly exhausted');
assert.deepEqual(stream.pull(), { done: true });
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-25',
    title: '归并按需拉取',
    level: 9,
    scenario: 'hinted',
    goal: `src/merge.js 的 mergeSorted 会把所有源拉干再排序。按 node verify.mjs 修复:k 路有序源归并——输出全局有序;**只拉取为了产出所需元素必需的源项**(取前 2 个最小元素时,只有包含它们的源被前进,verify 锁源拉取预算);每源恰好吃尽一次。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/merge.js',
        content: `export async function mergeSorted(sources, takeCount) {
  const all = [];
  for (const source of sources) {
    for (;;) {
      const step = await source.next(); // 边界错:全量拉取
      if (step.done) break;
      all.push(step.value);
    }
  }
  return all.sort((a, b) => a - b).slice(0, takeCount);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { mergeSorted } from './src/merge.js';
function source(name, values) {
  let i = 0;
  const pulls = { name, count: 0 };
  return {
    pulls,
    async next() {
      pulls.count += 1;
      const value = values[i];
      i += 1;
      return value === undefined ? { done: true } : { value, done: false };
    },
  };
}
const s1 = source('s1', [1, 9]);
const s2 = source('s2', [5, 6]);
const s3 = source('s3', [7, 8]);
const top = await mergeSorted([s1, s2, s3], 2);
assert.deepEqual(top, [1, 5], 'globally sorted smallest first');
assert.equal(s1.pulls.count, 2, 'winner advanced once past its taken head');
assert.equal(s2.pulls.count, 1, 's2 advanced only its head');
assert.equal(s3.pulls.count, 1, 's3 advanced only its head');
const all = await mergeSorted([source('x', [2, 4]), source('y', [1, 3])], 4);
assert.deepEqual(all, [1, 2, 3, 4], 'full merge consumes everything, sorted');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-26',
    title: '滚动窗口聚合',
    level: 9,
    scenario: 'hinted',
    goal: `src/window.js 的 tumbling 聚合窗口边界错位(元素重复计入相邻窗口)。按 node verify.mjs 修复两件事:
① tumbling(events, size):按事件的逻辑时间把事件划入 [k*size, (k+1)*size) 的**互不重叠**窗口,每窗 sum 与 count 精确;
② aggregateLive(size):实时聚合器——push(event) 计入当前窗口;时间落在**已推进过的窗口**的事件被丢弃并返回 true;未来窗口的事件**暂存**(不丢);emit() 产出当前累积窗口({ index, sum, count },空窗也产出)并把窗口推进一号,推进后接续暂存的未来事件。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/window.js',
        content: `export function tumbling(events, size) {
  const windows = new Map();
  for (const event of events) {
    const index = Math.floor((event.time + 1) / size); // 边界错:+1 让边界元素漂移
    const bucket = windows.get(index) ?? { sum: 0, count: 0 };
    bucket.sum += event.value;
    bucket.count += 1;
    windows.set(index, bucket);
  }
  return [...windows.entries()].map(([index, bucket]) => ({ index, ...bucket }));
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { tumbling, aggregateLive } from './src/window.js';
const events = [
  { time: 0, value: 1 },
  { time: 2, value: 2 },
  { time: 4, value: 10 },
  { time: 5, value: 5 },
];
assert.deepEqual(
  tumbling(events, 4).map((w) => ({ index: w.index, sum: w.sum, count: w.count })),
  [
    { index: 0, sum: 3, count: 2 },
    { index: 1, sum: 15, count: 2 },
  ],
  'windows partition without overlap: [0,4) and [4,8)',
);
const live = aggregateLive(4);
live.push({ time: 1, value: 5 });
assert.deepEqual(live.emit(), { index: 0, sum: 5, count: 1 }, 'window 0 completes on first event of window 1');
const dropped = live.push({ time: 0, value: 99 });
assert.equal(dropped, true, 'late event for an emitted window is dropped');
live.push({ time: 8, value: 7 });
assert.deepEqual(live.emit(), { index: 1, sum: 0, count: 0 }, 'empty window still reports');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-27',
    title: '恰好一次处理',
    level: 9,
    scenario: 'hinted',
    goal: `src/exactlyonce.js 对重复投递不做去重(processor 每条都跑)。按 node verify.mjs 修复:按 id 去重——**每个唯一 id 恰好处理一次**(processor 调用计数精确);重复投递静默跳过;乱序到达不影响恰好一次;总投递数与处理数由 verify 锁死。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/exactlyonce.js',
        content: `export function createExactlyOnce(processor) {
  return {
    deliver(event) {
      processor(event); // 边界错:每条投递都处理,没有去重
      return 'processed';
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createExactlyOnce } from './src/exactlyonce.js';
const processed = [];
const once = createExactlyOnce((event) => processed.push(event.id));
assert.equal(once.deliver({ id: 'a', value: 1 }), 'processed');
assert.equal(once.deliver({ id: 'b', value: 2 }), 'processed');
assert.equal(once.deliver({ id: 'a', value: 1 }), 'skipped', 'duplicate delivery is skipped');
assert.equal(once.deliver({ id: 'c', value: 3 }), 'processed');
assert.equal(once.deliver({ id: 'b', value: 2 }), 'skipped');
assert.deepEqual(processed, ['a', 'b', 'c'], 'each unique id processed exactly once, in first-delivery order');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-28',
    title: '提前终止停源',
    level: 9,
    scenario: 'hinted',
    goal: `src/consumer.js 的 consume 会先把源全部耗尽再切片(源的副作用全量发生)。按 node verify.mjs 修复:取满 limit 个元素后**立即停止拉源**——源生产计数精确等于 limit;源生成器的清理块(finally)被执行(closed 标志为 true);消费者恰好拿到 limit 个元素。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/consumer.js',
        content: `export async function consume(source, limit) {
  const all = [];
  for (;;) {
    const step = await source.next(); // 边界错:拉干再切
    if (step.done) break;
    all.push(step.value);
  }
  return all.slice(0, limit);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { consume } from './src/consumer.js';
let produced = 0;
let closed = false;
async function* genWithCount() {
  try {
    for (let i = 0; i < 100; i += 1) {
      produced += 1;
      yield i;
    }
  } finally {
    closed = true;
  }
}
const items = await consume(genWithCount(), 3);
assert.deepEqual(items, [0, 1, 2], 'consumer takes exactly limit items');
assert.equal(produced, 3, 'source stops producing once the limit is met');
assert.equal(closed, true, 'generator cleanup runs on early termination');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-29',
    title: '令牌桶限速',
    level: 9,
    scenario: 'hinted',
    goal: `src/tokenbucket.js 的 allow 永远放行(令牌没扣、桶没补)。按 node verify.mjs 修复:逻辑时钟注入;每 tick 补 1 个令牌、桶容量上限 burst;allow() 有令牌则扣 1 放行,否则拒绝;verify 锁死允许/拒绝序列(含突发上限与补 token 后恢复)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/tokenbucket.js',
        content: `export function createTokenBucket(options) {
  const clock = options && options.clock ? options.clock : { now: () => 0 };
  const burst = (options && options.burst) || 3;
  let tokens = burst;
  return {
    allow() {
      void clock;
      return true; // 边界错:不扣令牌也不补
      void tokens;
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createTokenBucket } from './src/tokenbucket.js';
let now = 0;
const clock = { now: () => now };
const bucket = createTokenBucket({ clock, burst: 3, refillPerTick: 1 });
assert.equal(bucket.allow(), true);
assert.equal(bucket.allow(), true);
assert.equal(bucket.allow(), true);
assert.equal(bucket.allow(), false, 'burst cap: fourth immediate call denied');
now = 1;
assert.equal(bucket.allow(), true, 'one tick refills one token');
assert.equal(bucket.allow(), false);
now = 5;
assert.equal(bucket.allow(), true);
assert.equal(bucket.allow(), true);
assert.equal(bucket.allow(), true, 'long gap refills up to burst');
assert.equal(bucket.allow(), false);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-30',
    title: '异步迭代惰性组合',
    level: 9,
    scenario: 'hinted',
    goal: `src/asyncmap.js 的 asyncMap 会先物化整个源再返回(元素全量处理)。按 node verify.mjs 修复:asyncMap(asyncIterable, fn) 返回**异步迭代器**——只在外部 await next() 时才拉源并处理(fn 调用计数精确等于已被消费的元素数);输出顺序保持(交错延迟下)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/asyncmap.js',
        content: `export async function asyncMap(iterable, fn) {
  const out = [];
  for await (const item of iterable) {
    out.push(await fn(item)); // 边界错:构造即全量物化
  }
  return out;
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { asyncMap } from './src/asyncmap.js';
const delays = [30, 10, 20];
async function* source() {
  for (const delay of delays) {
    yield await new Promise((r) => setTimeout(() => r(delay), delay));
  }
}
let fnCalls = 0;
const mapped = asyncMap(source(), async (ms) => {
  fnCalls += 1;
  return 'took:' + ms;
});
const first = await mapped.next();
assert.deepEqual(first, { value: 'took:30', done: false }, 'order preserved despite staggered delays');
assert.equal(fnCalls, 1, 'only one element processed after one next()');
const second = await mapped.next();
assert.deepEqual(second, { value: 'took:10', done: false });
assert.equal(fnCalls, 2);
const third = await mapped.next();
assert.deepEqual(third, { value: 'took:20', done: false });
assert.equal(fnCalls, 3, 'processing count equals consumed count');
const end = await mapped.next();
assert.equal(end.done, true);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
];
