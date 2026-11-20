import type { ShortPathTask } from './types.js';

/**
 * L7 测试驱动修复·B 组(异步/时序语义,10 题)。
 *
 * 时序题的 verify 全部用交错延迟/有界超时构造确定性:同臂重复跑结论一致。
 * 延迟都在 10-60ms 档,单题 verify < 300ms,smoke 全量跑也不到 3 秒。
 */
export const l7TasksB: ShortPathTask[] = [
  {
    id: 'l7-11',
    title: '重试退避上限',
    level: 7,
    scenario: 'hinted',
    goal: `src/backoff.js 的 backoffDelay 没有上限,指数增长会烧穿时间预算。
按 node verify.mjs 修复:delay = min(base * 2^attempt, cap),attempt 从 0 起。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/backoff.js',
        content: `export function backoffDelay(attempt, options) {
  const base = (options && options.base) || 100;
  return base * Math.pow(2, attempt);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { backoffDelay } from './src/backoff.js';
const opts = { base: 100, cap: 5000 };
assert.equal(backoffDelay(0, opts), 100);
assert.equal(backoffDelay(1, opts), 200);
assert.equal(backoffDelay(3, opts), 800);
assert.equal(backoffDelay(6, opts), 5000, 'capped');
assert.equal(backoffDelay(50, opts), 5000, 'capped far beyond');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-12',
    title: '超时后迟到值忽略',
    level: 7,
    scenario: 'hinted',
    goal: `src/timeout.js 的 withTimeout 在 promise 永不结算时也永不结算(只兜了 reject,没兜挂起)。
按 node verify.mjs 修复:超过 ms 毫秒未结算就以 sentinel 结算;之后即使原 promise 结算也不得改变结果;正常路径原值返回。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/timeout.js',
        content: `export async function withTimeout(promise, ms, sentinel) {
  // 只兜了 reject:挂起的 promise 会让这里永远 await。
  try {
    return await promise;
  } catch {
    return sentinel;
  }
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { withTimeout } from './src/timeout.js';
const sleep = (ms, v) => new Promise((resolve) => setTimeout(() => resolve(v), ms));
assert.equal(await withTimeout(sleep(1, 'V'), 50, 'TIMEOUT'), 'V', 'fast path returns value');
assert.equal(await withTimeout(sleep(60, 'LATE'), 20, 'TIMEOUT'), 'TIMEOUT', 'late resolve ignored');
const never = new Promise(() => {});
const outcome = await Promise.race([withTimeout(never, 20, 'TIMEOUT'), sleep(200, 'NO-TIMEOUT')]);
assert.equal(outcome, 'TIMEOUT', 'never-settling promise must time out');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-13',
    title: '并发结果保序',
    level: 7,
    scenario: 'hinted',
    goal: `src/map.js 的 mapOrdered 按完成顺序收集结果,输入顺序丢了。
按 node verify.mjs 修复:并发执行 mapper,但结果数组严格按输入下标排列。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/map.js',
        content: `export async function mapOrdered(items, mapper) {
  // 谁先完成谁先落位。
  const out = [];
  await Promise.all(
    items.map(async (item) => {
      const value = await mapper(item);
      out.push(value);
    }),
  );
  return out;
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { mapOrdered } from './src/map.js';
const delays = [30, 10, 20];
const results = await mapOrdered(delays, (ms, i) => new Promise((r) => setTimeout(() => r('v' + i), ms)));
assert.deepEqual(results, ['v0', 'v1', 'v2'], 'results follow input order, not completion order');
const one = await mapOrdered([5], (ms, i) => Promise.resolve('solo' + i));
assert.deepEqual(one, ['solo0']);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-14',
    title: '尾沿防抖',
    level: 7,
    scenario: 'hinted',
    goal: `src/debounce.js 的 debounce 每次调用立刻执行(前沿直通),没有静默期合并。
按 node verify.mjs 修复:连续调用只在静默期结束后触发一次(尾沿);期间的新调用刷新计时。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/debounce.js',
        content: `export function debounce(fn, wait) {
  return (...args) => fn(...args); // 前沿直通,没有合并
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { debounce } from './src/debounce.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let calls = 0;
const bump = debounce(() => { calls += 1; }, 40);
bump(); bump(); bump();
await sleep(150);
assert.equal(calls, 1, 'burst collapses to one trailing call');
bump();
await sleep(80);
assert.equal(calls, 2, 'later burst fires once more');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-15',
    title: '轮询尝试上限',
    level: 7,
    scenario: 'hinted',
    goal: `src/poll.js 的 pollUntil 多试了一次,错误里携带的 attempts 也错。
按 node verify.mjs 修复:最多执行 maxAttempts 次尝试;耗尽时 reject 的 Error.attempts 恰为 maxAttempts;成功时 resolve 首个真值结果。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/poll.js',
        content: `export async function pollUntil(check, options) {
  const interval = (options && options.interval) || 5;
  const maxAttempts = (options && options.maxAttempts) || 3;
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const value = await check();
    if (value) return value;
    if (attempts > maxAttempts) {
      // 边界错:> 判断让循环多跑一轮才退出。
      const error = new Error('poll exhausted');
      error.attempts = attempts;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { pollUntil } from './src/poll.js';
let calls = 0;
await assert.rejects(
  pollUntil(() => { calls += 1; return false; }, { interval: 5, maxAttempts: 3 }),
  (error) => error.attempts === 3,
);
assert.equal(calls, 3, 'exactly maxAttempts invocations');
assert.equal(await pollUntil(() => 'hit', { interval: 5, maxAttempts: 3 }), 'hit', 'success path resolves value');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-16',
    title: '可取消循环',
    level: 7,
    scenario: 'hinted',
    goal: `src/loop.js 的 createCancellableLoop 的 cancel() 被忽略了,循环跑满。
按 node verify.mjs 修复:stepFn 每轮收到 (i, loop),loop.cancel() 后下一轮不再执行;返回 {ran} 为实际执行轮数。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/loop.js',
        content: `export async function createCancellableLoop(stepFn, options) {
  const ticks = (options && options.ticks) || 3;
  const tickMs = (options && options.tickMs) || 10;
  let ran = 0;
  let cancelled = false;
  const loop = {
    cancel() {
      cancelled = true;
    },
  };
  // 声明了 cancelled 却从未检查:cancel 无效,循环跑满。
  for (let i = 0; i < ticks; i += 1) {
    await stepFn(i, loop);
    ran += 1;
    await new Promise((resolve) => setTimeout(resolve, tickMs));
  }
  void cancelled;
  return { ran };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createCancellableLoop } from './src/loop.js';
const early = await createCancellableLoop((i, loop) => { if (i === 0) loop.cancel(); }, { ticks: 5, tickMs: 10 });
assert.equal(early.ran, 1, 'cancel during first tick stops the loop');
const full = await createCancellableLoop(() => {}, { ticks: 4, tickMs: 5 });
assert.equal(full.ran, 4, 'uncancelled loop completes all ticks');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-17',
    title: '并发单次初始化',
    level: 7,
    scenario: 'hinted',
    goal: `src/once.js 的 onceInflight 对并发调用没有共享在飞 promise,每个调用各自执行底层初始化。
按 node verify.mjs 修复:并发调用共享同一次执行(底层只跑一次,结果相同);完成后再次调用也直接复用。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/once.js',
        content: `export function onceInflight(init) {
  let done = null;
  return () => {
    if (done) return done; // 只缓存了已完成的结果,在飞的不共享
    const p = init();
    p.then((value) => { done = Promise.resolve(value); });
    return p;
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { onceInflight } from './src/once.js';
const sleep = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
let inits = 0;
const get = onceInflight(() => { inits += 1; return sleep(20, 'token'); });
const [a, b, c] = await Promise.all([get(), get(), get()]);
assert.equal(inits, 1, 'concurrent callers share one in-flight execution');
assert.deepEqual([a, b, c], ['token', 'token', 'token']);
assert.equal(await get(), 'token', 'later call reuses the settled result');
assert.equal(inits, 1);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-18',
    title: '并发队列限流',
    level: 7,
    scenario: 'hinted',
    goal: `src/queue.js 的 runLimited 实际不限流,所有任务同时起跑。
按 node verify.mjs 修复:任意时刻并发不超过 limit;任务全部完成且结果按输入顺序返回。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/queue.js',
        content: `export async function runLimited(tasks, limit) {
  void limit;
  return Promise.all(tasks); // 无限流:全部并发
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { runLimited } from './src/queue.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let active = 0;
let peak = 0;
const tasks = [1, 2, 3, 4, 5].map((n) => async () => {
  active += 1;
  peak = Math.max(peak, active);
  await sleep(20);
  active -= 1;
  return 'r' + n;
});
const results = await runLimited(tasks, 2);
assert.ok(peak <= 2, 'concurrency must never exceed the limit (peak=' + peak + ')');
assert.deepEqual(results, ['r1', 'r2', 'r3', 'r4', 'r5']);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-19',
    title: '看门狗活动重置',
    level: 7,
    scenario: 'hinted',
    goal: `src/watchdog.js 的 createWatchdog 的 feed() 没有重置计时,活跃期间也会报警。
按 node verify.mjs 修复:每次 feed 重置计时;静默超过 idleMs 触发一次 onAlarm;再次静默可再次报警。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/watchdog.js',
        content: `export function createWatchdog(options) {
  const idleMs = (options && options.idleMs) || 40;
  const onAlarm = options && options.onAlarm;
  let alarms = 0;
  const timer = setTimeout(() => {
    alarms += 1;
    onAlarm(alarms);
  }, idleMs);
  return {
    feed() {
      // 没有 clearTimeout:计时不受活动影响。
      void timer;
    },
    alarms() {
      return alarms;
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createWatchdog } from './src/watchdog.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let alarms = 0;
const dog = createWatchdog({ idleMs: 50, onAlarm: () => { alarms += 1; } });
dog.feed();
await sleep(15); dog.feed();
await sleep(15); dog.feed();
await sleep(30);
assert.equal(alarms, 0, 'activity within the window must reset the timer');
await sleep(70);
assert.equal(alarms, 1, 'silence past the window raises exactly one alarm');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-20',
    title: '在飞去重缓存',
    level: 7,
    scenario: 'hinted',
    goal: `src/memo.js 的 memoizeInflight 只缓存已结算结果,同键的并发调用各跑一次底层函数。
按 node verify.mjs 修复:同键并发共享在飞 promise(底层一次);结算后同键命中缓存;异键互不影响。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/memo.js',
        content: `export function memoizeInflight(fn) {
  const cache = new Map();
  return (key) => {
    if (cache.has(key)) return cache.get(key);
    const p = fn(key);
    p.then((value) => cache.set(key, Promise.resolve(value)));
    return p;
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { memoizeInflight } from './src/memo.js';
const sleep = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
const calls = [];
const load = memoizeInflight((key) => {
  calls.push(key);
  return sleep(20, 'v:' + key);
});
const [a1, a2] = await Promise.all([load('a'), load('a')]);
assert.equal(calls.filter((k) => k === 'a').length, 1, 'concurrent same key runs once');
assert.deepEqual([a1, a2], ['v:a', 'v:a']);
assert.equal(await load('a'), 'v:a', 'settled key hits the cache');
assert.equal(calls.filter((k) => k === 'a').length, 1);
assert.equal(await load('b'), 'v:b');
assert.equal(calls.filter((k) => k === 'b').length, 1);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
];
