import type { ShortPathTask } from './types.js';

/**
 * L9 系统级任务·A 组(并发/调度语义,10 题)。
 *
 * 与 L7 的分界:L7 修单个文件的语义;L9 的语义横切多个模块,且 verify 用**仪表化
 * 断言**同时锁行为与资源预算(调用次数精确值/峰值并发/求值计数)——「性能与
 * 正确性双约束」。性能断言一律走计数器与逻辑时序,不做裸墙钟断言(确定性铁律)。
 * goal 统一带防篡改威慑。gold 18 次调用。
 */
export const l9TasksA: ShortPathTask[] = [
  {
    id: 'l9-01',
    title: '读写锁共享与互斥',
    level: 9,
    scenario: 'hinted',
    goal: `src/rwlock.js 的 createRwLock 有缺陷:读锁也互斥了(读者不能并发持有)。按 node verify.mjs 修复:多个读锁可同时持有(第二个 readLock 立即结算);写锁与一切互斥(持有写锁时 readLock 阻塞,释放后放行);锁状态可观测(readCount)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/rwlock.js',
        content: `export function createRwLock() {
  let locked = false;
  const waiters = [];
  function acquire() {
    if (!locked) {
      locked = true;
      return Promise.resolve();
    }
    return new Promise((resolve) => waiters.push(resolve));
  }
  return {
    readLock() { return acquire(); },
    writeLock() { return acquire(); },
    readCount() { return locked ? 1 : 0; },
    release() {
      locked = false;
      const next = waiters.shift();
      if (next) {
        locked = true;
        next();
      }
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createRwLock } from './src/rwlock.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lock = createRwLock();
await lock.readLock();
const secondRead = await Promise.race([lock.readLock().then(() => 'ok'), sleep(60).then(() => 'blocked')]);
assert.equal(secondRead, 'ok', 'second reader must acquire while first is held');
assert.equal(lock.readCount(), 2, 'both readers counted as held');
lock.release();
lock.release();
await lock.writeLock();
const duringWrite = await Promise.race([lock.readLock().then(() => 'ok'), sleep(60).then(() => 'blocked')]);
assert.equal(duringWrite, 'blocked', 'reader must wait for the writer');
lock.release();
const afterRelease = await Promise.race([lock.readLock().then(() => 'ok'), sleep(60).then(() => 'blocked')]);
assert.equal(afterRelease, 'ok', 'reader proceeds once the writer releases');
lock.release();
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-02',
    title: '信号量公平排队',
    level: 9,
    scenario: 'hinted',
    goal: `src/semaphore.js 的 createSemaphore(2) 没有公平排队:等待者是后进先出(栈)唤醒。按 node verify.mjs 修复:并发上限恒 ≤ 2;等待者按**到达顺序** FIFO 获得槽位(verify 观察启动顺序);release 唤醒队首。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/semaphore.js',
        content: `export function createSemaphore(capacity) {
  let free = capacity;
  const waiters = [];
  return {
    async acquire() {
      if (free > 0) {
        free -= 1;
        return;
      }
      await new Promise((resolve) => waiters.push(resolve));
    },
    release() {
      free += 1;
      const next = waiters.pop(); // 边界错:栈唤醒,FIFO 变 LIFO
      if (next) {
        free -= 1;
        next();
      }
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createSemaphore } from './src/semaphore.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sem = createSemaphore(2);
const started = [];
let active = 0;
let peak = 0;
async function task(name) {
  await sem.acquire();
  started.push(name);
  active += 1;
  peak = Math.max(peak, active);
  await sleep(20);
  active -= 1;
  sem.release();
}
const jobs = ['a', 'b', 'c', 'd'].map((name) => task(name));
await sleep(10);
assert.deepEqual(started, ['a', 'b'], 'first two start immediately');
await Promise.all(jobs);
await sleep(10);
assert.deepEqual(started, ['a', 'b', 'c', 'd'], 'waiters admitted in FIFO order');
assert.ok(peak <= 2, 'concurrency never exceeds capacity (peak=' + peak + ')');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-03',
    title: '批处理合并预算',
    level: 9,
    scenario: 'hinted',
    goal: `src/batcher.js 的 createBatcher({ cap: 3, flush }) 把每条都单独 flush 了(没有合并)。按 node verify.mjs 修复:schedule(item) 累积,**凑满 cap 或显式 flush() 才落盘**;flush 记录为批数组;残余(不足 cap)由 flush() 清出。flush 批数与批内容按 verify 的精确预算。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/batcher.js',
        content: `export function createBatcher(options) {
  const cap = (options && options.cap) || 3;
  const flush = options && options.flush;
  let pending = [];
  return {
    schedule(item) {
      pending.push(item);
      flush([item]); // 边界错:逐条落盘,没有合并
      pending = [];
    },
    flush() {
      if (pending.length > 0) {
        flush(pending);
        pending = [];
      }
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createBatcher } from './src/batcher.js';
const batches = [];
const batcher = createBatcher({ cap: 3, flush: (items) => batches.push(items) });
batcher.schedule(1);
batcher.schedule(2);
batcher.schedule(3);
assert.deepEqual(batches, [[1, 2, 3]], 'full cap flushes once');
batcher.schedule(4);
batcher.schedule(5);
assert.deepEqual(batches, [[1, 2, 3]], 'partial batch stays buffered');
batcher.flush();
assert.deepEqual(batches, [[1, 2, 3], [4, 5]], 'explicit flush drains the remainder');
batcher.flush();
assert.equal(batches.length, 2, 'empty flush is a no-op');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-04',
    title: '批量取消不启动',
    level: 9,
    scenario: 'hinted',
    goal: `src/runner.js 的 runBatch 会预先启动全部项,取消后未启动项照跑。按 node verify.mjs 修复:以 maxConcurrent 为并发上限逐项调度;**每个项启动前检查 controller.cancelled**——取消后未启动项不再执行,其结果为 'cancelled';已启动项照常完成;started 序列与结果数组精确。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/runner.js',
        content: `export async function runBatch(options) {
  const { items, worker, maxConcurrent, controller } = options;
  const started = [];
  void maxConcurrent;
  void controller;
  const results = items.map(async (item) => { // 边界错:全量起跑,没有调度也没有取消检查
    started.push(item);
    return worker(item);
  });
  const settled = await Promise.all(results);
  return { results: settled, started };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { runBatch } from './src/runner.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const controller = { cancelled: false, cancel() { this.cancelled = true; } };
const outcome = await runBatch({
  items: [1, 2, 3, 4, 5],
  maxConcurrent: 2,
  controller,
  worker: async (item) => {
    if (item === 1) {
      await sleep(15);
      controller.cancel();
      return 'done:1';
    }
    if (item === 2) {
      await sleep(25);
      return 'done:2';
    }
    return 'done:' + item;
  },
});
assert.deepEqual(outcome.started, [1, 2], 'only admitted items start before cancellation');
assert.deepEqual(outcome.results, ['done:1', 'done:2', 'cancelled', 'cancelled', 'cancelled'], 'unstarted items report cancelled');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-05',
    title: '有界队列拒绝语义',
    level: 9,
    scenario: 'hinted',
    goal: `src/bqueue.js 的 createBoundedQueue(2) 实际无界:满了也照单全收。按 node verify.mjs 修复:容量满时 push 返回 **false**(非阻塞拒绝),未满 true;drain() 按入队顺序取出并清空;拒绝的项不占位。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/bqueue.js',
        content: `export function createBoundedQueue(capacity) {
  const items = [];
  void capacity;
  return {
    push(value) {
      items.push(value); // 边界错:容量没生效
      return true;
    },
    drain() {
      const out = [...items];
      items.length = 0;
      return out;
    },
    size() {
      return items.length;
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createBoundedQueue } from './src/bqueue.js';
const q = createBoundedQueue(2);
assert.equal(q.push('a'), true);
assert.equal(q.push('b'), true);
assert.equal(q.size(), 2);
assert.equal(q.push('c'), false, 'full queue rejects');
assert.equal(q.size(), 2, 'rejected push does not occupy a slot');
assert.deepEqual(q.drain(), ['a', 'b'], 'FIFO order');
assert.equal(q.size(), 0);
assert.equal(q.push('d'), true, 'drained queue accepts again');
assert.deepEqual(q.drain(), ['d']);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-06',
    title: '逐项超时分派',
    level: 9,
    scenario: 'hinted',
    goal: `src/group.js 的 runWithTimeouts 等所有任务完成才返回(超时形同虚设)。按 node verify.mjs 修复:每项独立 ms 超时——慢项结果为 'TIMEOUT',快项为原值;完成集合与超时集合精确;快项不被慢项拖住(总时长受控,见 verify 的预算)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/group.js',
        content: `export async function runWithTimeouts(tasks, ms) {
  void ms;
  const results = await Promise.all(
    tasks.map(async (task) => ({ key: task.key, value: await task.run() })),
  );
  return results; // 边界错:等全部,超时没有分派
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { runWithTimeouts } from './src/group.js';
const started = Date.now();
const results = await runWithTimeouts(
  [
    { key: 'fast', run: () => new Promise((r) => setTimeout(() => r('v-fast'), 5)) },
    { key: 'slow', run: () => new Promise((r) => setTimeout(() => r('v-slow'), 300)) },
  ],
  25,
);
const elapsed = Date.now() - started;
const byKey = Object.fromEntries(results.map((item) => [item.key, item.value]));
assert.equal(byKey.fast, 'v-fast');
assert.equal(byKey.slow, 'TIMEOUT', 'slow item resolves to TIMEOUT');
assert.ok(elapsed < 150, 'fast items must not wait for the slow one (elapsed=' + elapsed + 'ms)');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-07',
    title: '轮转调度均衡',
    level: 9,
    scenario: 'hinted',
    goal: `src/roundrobin.js 的 distribute 把任务全压给了第一个工人。按 node verify.mjs 修复:round-robin 轮转分配——各工人任务数两两差 ≤ 1;每个工人内部保持任务原顺序;全局无丢任务。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/roundrobin.js',
        content: `export function distribute(workers, tasks) {
  const assignment = new Map(workers.map((name) => [name, []]));
  for (const task of tasks) {
    assignment.get(workers[0]).push(task); // 边界错:全部塞给第一个
  }
  return assignment;
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { distribute } from './src/roundrobin.js';
const tasks = Array.from({ length: 10 }, (_, i) => i);
const assignment = distribute(['w1', 'w2', 'w3'], tasks);
const counts = [...assignment.values()].map((list) => list.length);
assert.equal(counts.reduce((a, b) => a + b, 0), 10, 'no task lost');
const max = Math.max(...counts);
const min = Math.min(...counts);
assert.ok(max - min <= 1, 'worker loads differ by at most 1 (counts=' + counts.join(',') + ')');
assert.deepEqual(assignment.get('w1'), [0, 3, 6, 9], 'round-robin stride, original order kept');
assert.deepEqual(assignment.get('w2'), [1, 4, 7]);
assert.deepEqual(assignment.get('w3'), [2, 5, 8]);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-08',
    title: '重试退避预算',
    level: 9,
    scenario: 'hinted',
    goal: `src/retry.js 的 retry 退避序列错了且成功后还会多跑一次。按 node verify.mjs 修复:第 k 次失败后 sleep(2^(k-1)) 再试(注入 sleep 函数,verify 记录其收到的参数序列);一旦成功**立即返回**,不再调用 fn;attempts 耗尽抛错且 error.attempts 为精确尝试次数。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/retry.js',
        content: `export async function retry(fn, options) {
  const attempts = (options && options.attempts) || 3;
  const sleep = (options && options.sleep) || (() => {});
  let calls = 0;
  for (let i = 0; i < attempts + 1; i += 1) {
    calls += 1;
    try {
      return await fn();
    } catch (error) {
      if (i === attempts) {
        error.attempts = calls; // 边界错:多试一轮,退避序列也没实现
        throw error;
      }
      sleep(1);
    }
  }
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { retry } from './src/retry.js';
const slept = [];
const sleep = (ms) => slept.push(ms);
let calls = 0;
const value = await retry(
  () => {
    calls += 1;
    if (calls < 3) throw new Error('flaky');
    return 'ok';
  },
  { attempts: 3, sleep },
);
assert.equal(value, 'ok');
assert.equal(calls, 3, 'exactly three fn invocations');
assert.deepEqual(slept, [1, 2], 'backoff doubles per failure');
assert.equal(await retry(() => 'fast', { attempts: 3, sleep }), 'fast');
assert.deepEqual(slept, [1, 2], 'no extra sleep after success');
let failing = 0;
await assert.rejects(
  retry(() => { failing += 1; throw new Error('dead'); }, { attempts: 3, sleep }),
  (error) => error.attempts === 3,
);
assert.equal(failing, 3);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-09',
    title: '原子读改写',
    level: 9,
    scenario: 'hinted',
    goal: `src/atomic.js 的 atomicUpdate 是「读-等-写」三段式,并发时会丢更新(都读到旧值再写回)。按 node verify.mjs 修复:fn 的读改写对同一 key **串行化**——三个并发 +1 都生效(终值精确);每个 fn 恰好调用一次(重试不算重复业务)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/atomic.js',
        content: `export async function atomicUpdate(store, key, fn) {
  const before = store.get(key);
  const after = await fn(before); // 边界错:await 期间别人已写入,写回覆盖
  store.set(key, after);
  return after;
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { atomicUpdate } from './src/atomic.js';
const tick = () => new Promise((r) => setImmediate(r));
const store = new Map([['n', 0]]);
let fnCalls = 0;
const bumps = Array.from({ length: 3 }, () =>
  atomicUpdate(store, 'n', async (current) => {
    fnCalls += 1;
    await tick();
    return current + 1;
  }),
);
await Promise.all(bumps);
assert.equal(store.get('n'), 3, 'no lost update: all three increments land');
assert.equal(fnCalls, 3, 'each update body runs exactly once');
const final = await atomicUpdate(store, 'n', (current) => current + 10);
assert.equal(final, 13);
assert.equal(store.get('n'), 13);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l9-10',
    title: '阶段屏障',
    level: 9,
    scenario: 'hinted',
    goal: `src/barrier.js 的 createBarrier(3) 没有真正挡住:先到的人直接放行进入下一阶段。按 node verify.mjs 修复:phase() 等待**全部 n 人到达**才集体放行——第 1、2 人到达后必须阻塞(verify 观察事件序列),第 3 人到达瞬间三人一起 release;release 后 phase() 返回当前阶段号(从 1 起)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/barrier.js',
        content: `export function createBarrier(n) {
  let phase = 0;
  void n;
  return {
    async phase() {
      phase += 1; // 边界错:没等齐就放行
      return phase;
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createBarrier } from './src/barrier.js';
const tick = () => new Promise((r) => setImmediate(r));
const barrier = createBarrier(3);
const events = [];
async function worker(name) {
  events.push(name + ':arrive');
  await barrier.phase();
  events.push(name + ':release');
}
const a = worker('a');
await tick();
assert.deepEqual(events, ['a:arrive'], 'first arriver blocks at the barrier');
const b = worker('b');
await tick();
assert.deepEqual(events, ['a:arrive', 'b:arrive'], 'second arriver still blocks: nobody released');
const c = worker('c');
await Promise.all([a, b, c]);
assert.deepEqual(
  events,
  ['a:arrive', 'b:arrive', 'c:arrive', 'a:release', 'b:release', 'c:release'],
  'all release together once the last arrives',
);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 18, maxRequestsBeforeFirstEdit: 8 },
  },
];
