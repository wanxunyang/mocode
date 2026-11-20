import type { ShortPathTask } from './types.js';

/**
 * L10 长程工程·C 组(服务/治理演进,10 题)。
 *
 * 面向服务治理的横切能力逐步叠加:v1 基础,v2 约束,v3 治理语义(恢复/校验/预算)。
 * 注入式依赖(fetch/时钟)保证确定性。
 */
export const l10TasksC: ShortPathTask[] = [
  {
    id: 'l10-21',
    title: 'HTTP 客户端三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/client.js 的 HTTP 客户端(fetch 依赖注入),分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createClient({ fetch })——get(url) 调注入的 fetch(url) 并返回其结果;fetch 由 verify 提供(返回值受控)。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——createClient({ fetch, timeoutMs }):get 超时返回 'TIMEOUT'(慢响应被放弃,fetch 调用计数照旧);快路径原值返回。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——createClient({ fetch, timeoutMs, retries }):仅当 fetch 抛错或返回 5xx 状态时重试(最多 retries 次),2xx/4xx 不重试;预算:fetch 调用次数精确;重试成功返回该值。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/client.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createClient(options) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createClient } from './src/client.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 阶段一 ──
let calls = 0;
const ok = createClient({ fetch: async (url) => { calls += 1; return 'body:' + url; } });
assert.equal(await ok.get('/a'), 'body:/a');
assert.equal(calls, 1);

// ── 阶段二 ──
let slowCalls = 0;
const slow = createClient({
  fetch: async () => { slowCalls += 1; await sleep(300); return 'late'; },
  timeoutMs: 30,
});
assert.equal(await slow.get('/x'), 'TIMEOUT');
assert.equal(slowCalls, 1, 'fetch still invoked once even when timed out');
let fastCalls = 0;
const fast = createClient({
  fetch: async (url) => { fastCalls += 1; return 'v:' + url; },
  timeoutMs: 200,
});
assert.equal(await fast.get('/y'), 'v:/y');

// ── 阶段三 ──
let flaky = 0;
const retrying = createClient({
  fetch: async () => {
    flaky += 1;
    if (flaky < 3) throw new Error('network');
    return { status: 200, body: 'ok' };
  },
  retries: 3,
});
assert.deepEqual(await retrying.get('/r'), { status: 200, body: 'ok' });
assert.equal(flaky, 3, 'retries only on error/5xx');
let noRetry = 0;
const stable = createClient({
  fetch: async () => { noRetry += 1; return { status: 404, body: 'missing' }; },
  retries: 3,
});
assert.deepEqual(await stable.get('/n'), { status: 404, body: 'missing' });
assert.equal(noRetry, 1, '4xx is not retried');
let serverErrors = 0;
const fiveHundred = createClient({
  fetch: async () => { serverErrors += 1; return { status: 500, body: 'boom' }; },
  retries: 2,
});
assert.deepEqual(await fiveHundred.get('/s'), { status: 500, body: 'boom' });
assert.equal(serverErrors, 3, '5xx retried up to retries, then returned as-is');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-22',
    title: '服务注册三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/registry.js 的服务注册中心,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createRegistry()——register(name, url);discover() 返回全部 { name, url }(注册序);注销 unregister(name)。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——register(name, url, health):health() → boolean(缺省恒 true);discover() 只返回当前健康的;注销语义保持。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——reportFailure(name) 计数,连续 **2** 次失败自动摘除(摘除后 discover 不含,unregister 同效);reportPass(name) 清零计数并可恢复(重新注册语义);摘除可恢复。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/registry.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createRegistry() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createRegistry } from './src/registry.js';

// ── 阶段一 ──
const r1 = createRegistry();
r1.register('auth', 'http://auth');
r1.register('mail', 'http://mail');
assert.deepEqual(r1.discover().map((s) => s.name), ['auth', 'mail']);
r1.unregister('auth');
assert.deepEqual(r1.discover().map((s) => s.name), ['mail']);

// ── 阶段二 ──
const r2 = createRegistry();
let mailHealthy = true;
r2.register('auth', 'http://auth');
r2.register('mail', 'http://mail', () => mailHealthy);
assert.deepEqual(r2.discover().map((s) => s.name), ['auth', 'mail']);
mailHealthy = false;
assert.deepEqual(r2.discover().map((s) => s.name), ['auth'], 'unhealthy service filtered');

// ── 阶段三 ──
const r3 = createRegistry();
r3.register('db', 'http://db');
r3.reportFailure('db');
assert.deepEqual(r3.discover().map((s) => s.name), ['db'], 'one failure does not evict');
r3.reportFailure('db');
assert.deepEqual(r3.discover().map((s) => s.name), [], 'two consecutive failures evict');
r3.reportPass('db');
assert.deepEqual(r3.discover().map((s) => s.name), ['db'], 'a pass restores the evicted service');
r3.reportFailure('db');
r3.reportPass('db');
r3.reportFailure('db');
assert.deepEqual(r3.discover().map((s) => s.name), ['db'], 'pass resets the consecutive counter');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-23',
    title: '定时调度三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/scheduler.js 的逻辑时钟调度器,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createScheduler({ clock })——at(timeMs, fn) 登记;advance(to) 把时钟推进到 to,沿途触达的定时器按时间序执行;返回本次触发的个数。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——every(intervalMs, fn) 周期任务:advance 时每个越过的周期点各触发一次;周期任务不因 advance 而注销。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——错过补跑:advance 一次跨过多个周期点时**每个点都要补**(verify 用精确触发次数断言);at 任务只触发一次;取消 cancel(handle) 返回的句柄后不再触发。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/scheduler.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createScheduler(options) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createScheduler } from './src/scheduler.js';

// ── 阶段一 ──
let now = 0;
const s1 = createScheduler({ clock: { now: () => now } });
const fired = [];
s1.at(5, () => fired.push('a'));
s1.at(2, () => fired.push('b'));
assert.equal(s1.advance(10), 2);
assert.deepEqual(fired, ['b', 'a'], 'order by time');
assert.equal(s1.advance(20), 0, 'one-shot timers do not refire');

// ── 阶段二 ──
now = 0;
const s2 = createScheduler({ clock: { now: () => now } });
let ticks = 0;
s2.every(10, () => { ticks += 1; });
assert.equal(s2.advance(25), 2, 'cycles at 10 and 20');
assert.equal(s2.advance(30), 1, 'cycle at 30');
assert.equal(ticks, 3);

// ── 阶段三 ──
now = 0;
const s3 = createScheduler({ clock: { now: () => now } });
let catches = 0;
s3.every(5, () => { catches += 1; });
assert.equal(s3.advance(17), 3, 'missed cycles at 5, 10, 15 all caught up');
assert.equal(catches, 3);
const handle = s3.at(100, () => { catches += 100; });
s3.cancel(handle);
assert.equal(s3.advance(200), 37, 'catch-up: cycles at 20,25,...,200 (cancelled at() never fires)');
assert.equal(catches, 40, '3 earlier + 37 caught-up cycles, cancelled timer contributes nothing');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-24',
    title: '特性开关三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/flags.js 的特性开关,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createFlags()——define(name, enabled);isEnabled(name) 查询(未定义 false)。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——define(name, { users: [...] }) 用户分段:isEnabled(name, userId) 对名单内用户 true;无 users 的开关全局;名单外 false。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——define(name, { percent }) 按百分比灰度:确定性哈希(userId + name)落入前 percent% 为 true;**同一用户判定稳定**(反复调用同结果);percent 100 恒真、0 恒假。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/flags.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createFlags() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createFlags } from './src/flags.js';

// ── 阶段一 ──
const f1 = createFlags();
f1.define('dark-mode', true);
assert.equal(f1.isEnabled('dark-mode'), true);
assert.equal(f1.isEnabled('unknown'), false);
f1.define('beta', false);
assert.equal(f1.isEnabled('beta'), false);

// ── 阶段二 ──
const f2 = createFlags();
f2.define('new-editor', { users: ['u1', 'u2'] });
f2.define('legacy', true);
assert.equal(f2.isEnabled('new-editor', 'u1'), true);
assert.equal(f2.isEnabled('new-editor', 'u3'), false);
assert.equal(f2.isEnabled('legacy', 'u3'), true, 'global flag ignores user');

// ── 阶段三 ──
const f3 = createFlags();
f3.define('search-v2', { percent: 30 });
f3.define('all-on', { percent: 100 });
f3.define('all-off', { percent: 0 });
assert.equal(f3.isEnabled('all-on', 'anyone'), true);
assert.equal(f3.isEnabled('all-off', 'anyone'), false);
const first = f3.isEnabled('search-v2', 'user-42');
const again = f3.isEnabled('search-v2', 'user-42');
assert.equal(first, again, 'same user always gets the same answer');
let enabled = 0;
for (let i = 0; i < 200; i += 1) {
  if (f3.isEnabled('search-v2', 'user-' + i)) enabled += 1;
}
assert.ok(enabled > 30 && enabled < 170, 'roughly proportional (got ' + enabled + '/200)');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-25',
    title: '限流三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/ratelimit.js 的限流器,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createRateLimiter({ limit, windowMs, clock }) 固定窗口:allow() 在当前窗口内计数,超限 false;跨窗口计数重置。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——滑动窗口:allow() 只统计**过去 windowMs 内**的通过记录(逐次记录时刻);窗口滑动后旧通过不再计数(即使没跨过整数窗口边界)。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——按键维度:allow(key):每个 key 独立计数互不影响;limit/window 全局共享。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/ratelimit.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createRateLimiter(options) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createRateLimiter } from './src/ratelimit.js';

// ── 阶段一 ──
let now = 0;
const clock = { now: () => now };
const fixed = createRateLimiter({ limit: 2, windowMs: 10, clock });
assert.equal(fixed.allow(), true);
assert.equal(fixed.allow(), true);
assert.equal(fixed.allow(), false);
now = 11;
assert.equal(fixed.allow(), true, 'new window resets the counter');

// ── 阶段二 ──
now = 0;
const sliding = createRateLimiter({ limit: 2, windowMs: 10, clock });
assert.equal(sliding.allow(), true); // t=0
now = 4;
assert.equal(sliding.allow(), true); // t=4
now = 8;
assert.equal(sliding.allow(), false); // t=0 record still within 10 of t=8
now = 11;
assert.equal(sliding.allow(), true, 't=0 record slid out; t=4 still counts, so one slot is free');
now = 15;
assert.equal(sliding.allow(), true, 'both records slid out');

// ── 阶段三 ──
now = 0;
const keyed = createRateLimiter({ limit: 1, windowMs: 100, clock });
assert.equal(keyed.allow('a'), true);
assert.equal(keyed.allow('a'), false);
assert.equal(keyed.allow('b'), true, 'per-key counters are independent');
assert.equal(keyed.allow('b'), false);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-26',
    title: '审计链三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/audit.js 的审计日志,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createAuditLog()——record(action) 返回自增 id(从 1 起);entries() 返回 { id, action, hash } 列表。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——hash 链:每条的 hash = sha256(前一条 hash + action)(首条前缀用 'genesis');链上任何一条的 action 变了,后续 hash 全变(verify 用两个日志的 hash 不相等断言)。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——verifyChain(list?):对**传入的条目数组**(缺省取自身 entries())从头重算链,一致返回 true、断链返回 false(篡改检测:把 entries() 拷贝改坏后传入应返回 false);重放同 action 的不同日志 hash 不同(内容+前缀决定)。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/audit.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createAuditLog() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createAuditLog } from './src/audit.js';
import { createHash } from 'node:crypto';
const sha = (text) => createHash('sha256').update(text).digest('hex');

// ── 阶段一 ──
const l1 = createAuditLog();
const id1 = l1.record('login');
const id2 = l1.record('logout');
assert.equal(id1, 1);
assert.equal(id2, 2);
assert.equal(l1.entries().length, 2);
assert.equal(l1.entries()[0].action, 'login');

// ── 阶段二 ──
const l2 = createAuditLog();
l2.record('login');
const second = l2.record('logout');
const expected = sha(sha('genesis' + 'login') + 'logout');
assert.equal(l2.entries()[1].hash, expected, 'chained hash: prev hash + action');
const l3 = createAuditLog();
l3.record('login');
l3.record('different');
assert.notEqual(l3.entries()[1].hash, l2.entries()[1].hash, 'different actions produce different hashes');

// ── 阶段三 ──
const l4 = createAuditLog();
l4.record('a');
l4.record('b');
l4.record('c');
assert.equal(l4.verifyChain(), true);
const tampered = l4.entries();
tampered[1].hash = 'deadbeef';
assert.equal(l4.verifyChain(tampered), false, 'tampered copy fails verification');
assert.equal(l4.verifyChain(), true, 'the stored chain itself is intact');
const l5 = createAuditLog();
l5.record('a');
l5.record('b');
l5.record('c');
assert.equal(l5.verifyChain(), true, 'fresh log with identical actions still verifies');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-27',
    title: '熔断器三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/breaker.js 的熔断器,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createBreaker({ threshold })——success()/failure() 上报;state() 返回 'closed'(正常)或 'open'(熔断);连续失败达 threshold 进入 open。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——open 状态下 allowRequest() 为 false(closed 为 true);success() 清零连续失败计数。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——半开恢复:open 后调用 tryReset() 进入 'half-open';half-open 下 allowRequest() **恰好为 true 一次**(探测名额,用完即 false);探测成功(上报 success)→ 'closed';探测失败 → 回 'open' 且名额重置。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/breaker.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createBreaker(options) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createBreaker } from './src/breaker.js';

// ── 阶段一 ──
const b1 = createBreaker({ threshold: 3 });
assert.equal(b1.state(), 'closed');
b1.failure();
b1.failure();
assert.equal(b1.state(), 'closed');
b1.failure();
assert.equal(b1.state(), 'open');

// ── 阶段二 ──
const b2 = createBreaker({ threshold: 2 });
b2.failure();
b2.success();
b2.failure();
assert.equal(b2.state(), 'closed', 'success resets the consecutive counter');
assert.equal(b2.allowRequest(), true);
b2.failure();
b2.failure();
assert.equal(b2.state(), 'open');
assert.equal(b2.allowRequest(), false);

// ── 阶段三 ──
const b3 = createBreaker({ threshold: 1 });
b3.failure();
assert.equal(b3.state(), 'open');
b3.tryReset();
assert.equal(b3.state(), 'half-open');
assert.equal(b3.allowRequest(), true, 'probe slot granted');
assert.equal(b3.allowRequest(), false, 'exactly one probe slot');
b3.success();
assert.equal(b3.state(), 'closed');
assert.equal(b3.allowRequest(), true);
const b4 = createBreaker({ threshold: 1 });
b4.failure();
b4.tryReset();
assert.equal(b4.allowRequest(), true);
b4.failure();
assert.equal(b4.state(), 'open', 'failed probe reopens');
b4.tryReset();
assert.equal(b4.allowRequest(), true, 'probe slot is granted again after a new tryReset');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-28',
    title: '优雅停机三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/shutdown.js 的任务池停机模块,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createPool()——submit(fn) 立即执行并返回 promise;stop() 后再 submit 抛 Error 含 'shutting down'。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——drain():等待**在飞任务全部完成**(verify 用受控任务观察);drain 后返回的 'done' 列表含每个完成值(完成序)。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——drain({ timeoutMs }):超时后**未完成任务被强杀**(promise 以 'killed' 结算),drain 不再等待;已完成的照常入列。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/shutdown.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createPool() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createPool } from './src/shutdown.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 阶段一 ──
const p1 = createPool();
const quick = p1.submit(async () => 'fast');
assert.equal(await quick, 'fast');
p1.stop();
assert.throws(() => p1.submit(async () => 'nope'), /shutting down/);

// ── 阶段二 ──
const p2 = createPool();
p2.submit(async () => { await sleep(30); return 'a'; });
p2.submit(async () => { await sleep(10); return 'b'; });
p2.stop();
assert.deepEqual(await p2.drain(), ['b', 'a'], 'drain waits for in-flight work, completion order');
const p2b = createPool();
p2b.stop();
assert.deepEqual(await p2b.drain(), [], 'nothing in flight: drain resolves immediately');

// ── 阶段三 ──
const p3 = createPool();
const slowDone = p3.submit(async () => { await sleep(200); return 'slow'; });
p3.submit(async () => { await sleep(10); return 'quick'; });
p3.stop();
const results = await p3.drain({ timeoutMs: 50 });
assert.deepEqual(results, ['quick'], 'finished tasks collected');
assert.equal(await slowDone, 'killed', 'overtime task is settled as killed');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-29',
    title: '指标聚合三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/metrics.js 的指标模块,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createMetrics()——counter(name).inc(n = 1);counter(name).value() 查询(缺 0)。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——histogram(name).observe(value):分桶记录——bucket 边界 [10, 50, 100] 固定,histogram(name).buckets() 返回 { '≤10': n, '≤50': n, '≤100': n, '>100': n }。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——histogram(name).percentile(p):p∈(0,1] 返回第 p 分位的观测值(最近邻插值:排序后取索引 ceil(p×n)−1;无观测返回 null)。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/metrics.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createMetrics() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createMetrics } from './src/metrics.js';

// ── 阶段一 ──
const m1 = createMetrics();
m1.counter('hits').inc();
m1.counter('hits').inc(4);
assert.equal(m1.counter('hits').value(), 5);
assert.equal(m1.counter('miss').value(), 0);

// ── 阶段二 ──
const m2 = createMetrics();
const h = m2.histogram('latency');
h.observe(5);
h.observe(20);
h.observe(20);
h.observe(999);
assert.deepEqual(m2.histogram('latency').buckets(), { '≤10': 1, '≤50': 2, '≤100': 0, '>100': 1 });

// ── 阶段三 ──
const m3 = createMetrics();
const h3 = m3.histogram('scores');
[1, 2, 3, 4].forEach((v) => h3.observe(v));
assert.equal(h3.percentile(0.5), 2, 'ceil(0.5*4)-1 = index 1');
assert.equal(h3.percentile(1), 4, 'max at p=1');
assert.equal(h3.percentile(0.26), 2, 'ceil(0.26*4)-1 = index 1');
assert.equal(m3.histogram('empty').percentile(0.5), null);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-30',
    title: '管道编排三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/pipeline.js 的多阶段管道,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createPipeline()——use(stage) 注册阶段(fn: input → output);run(input) 按**注册顺序**过全链返回最终输出。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——失败隔离:某阶段抛错时,该阶段输出回退为输入原值(错误被吞),后续阶段照常;run 返回 { output, errors: [stageIndex...] }。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——并行阶段:use(stage, { parallel: true }) 标记可并行;run 时**所有 parallel 阶段并发执行**(同一输入各自处理,verify 观察重叠),串行阶段仍按序;并行结果取「先完成者」为该组输出(其余丢弃);失败隔离语义对并行阶段同样生效。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/pipeline.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createPipeline() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createPipeline } from './src/pipeline.js';
const tick = () => new Promise((r) => setImmediate(r));

// ── 阶段一 ──
const p1 = createPipeline();
p1.use((x) => x + 1);
p1.use((x) => x * 2);
assert.deepEqual(await p1.run(3), { output: 8, errors: [] });

// ── 阶段二 ──
const p2 = createPipeline();
p2.use((x) => x + 1);
p2.use(() => { throw new Error('boom'); });
p2.use((x) => x * 10);
assert.deepEqual(await p2.run(2), { output: 30, errors: [1] }, 'failed stage passes input through');

// ── 阶段三 ──
let overlap = 0;
let inA = 0;
let inB = 0;
const p3 = createPipeline();
p3.use(async (x) => { inA += 1; overlap = Math.max(overlap, inA + inB); await tick(); inA -= 1; return x + 'a'; }, { parallel: true });
p3.use(async (x) => { inB += 1; overlap = Math.max(overlap, inA + inB); await tick(); inB -= 1; return x + 'b'; }, { parallel: true });
const result = await p3.run('s');
assert.ok(result.output === 'sa' || result.output === 'sb', 'first parallel finisher wins: ' + result.output);
assert.deepEqual(result.errors, []);
assert.ok(overlap >= 2, 'parallel stages overlap (depth=' + overlap + ')');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
];
