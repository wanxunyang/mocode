import type { ShortPathTask } from './types.js';

/**
 * L10 长程工程·A 组(库/工具演进,10 题)。
 *
 * staged 场景:一个会话连续投喂三段规格(v1→v2→v3),history 与工作区延续,
 * verify.mjs 分段断言**累积契约**——后阶段不得破坏前阶段行为。这是
 * 「大项目功能修改」的最小可测量形态:多轮演进 + 回归保持 + 自主规划。
 * gold 45 次调用(三阶段合计);timeoutMs 300s。
 * verify 鼓励每阶段后自查:已通过的段落必须保持通过(回归即挂)。
 */
export const l10TasksA: ShortPathTask[] = [
  {
    id: 'l10-01',
    title: '待办清单三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/todo.js 的待办清单,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约,已通过的段落必须保持通过。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createTodoList()——add(title) 返回自增 id(从 1 起);get(id) 返回 { id, title, done: false };complete(id) 把 done 置 true;list() 按加入顺序返回全部。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:在现有基础上演进——add(title, priority = 0) 支持优先级(数值大者靠前);list() 改为优先级降序,同优先级保持加入顺序;get/complete 语义不变。
完成后运行 node verify.mjs 自查(阶段一与阶段二段落都应通过)。`,
      `阶段三:再演进——stats() 返回 { total, done, pending };remove(id) 删除后 get 返回 undefined;reopen(id) 把 done 置回 false。
完成后运行 node verify.mjs 自查(三个段落全部通过)。`,
    ],
    files: [
      {
        path: 'src/todo.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createTodoList() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createTodoList } from './src/todo.js';

// ── 阶段一 ──
const list = createTodoList();
const a = list.add('写规格');
const b = list.add('写实现');
assert.equal(a, 1);
assert.equal(b, 2);
assert.equal(list.get(a).id, 1);
assert.equal(list.get(a).title, '写规格');
assert.equal(list.get(a).done, false);
list.complete(a);
assert.equal(list.get(a).done, true);
assert.deepEqual(list.list().map((t) => t.title), ['写规格', '写实现']);

// ── 阶段二 ──
const ranked = createTodoList();
const low = ranked.add('低', 1);
const high = ranked.add('高', 5);
const mid = ranked.add('中', 3);
const low2 = ranked.add('低2', 1);
assert.deepEqual(ranked.list().map((t) => t.id), [high, mid, low, low2], 'priority desc, ties in insertion order');
assert.equal(ranked.get(low).title, '低');
const plain = createTodoList();
plain.add('x');
assert.equal(plain.list()[0].priority, 0, 'default priority is 0');

// ── 阶段三 ──
const final = createTodoList();
const t1 = final.add('a');
final.add('b');
final.complete(t1);
assert.deepEqual(final.stats(), { total: 2, done: 1, pending: 1 });
final.reopen(t1);
assert.deepEqual(final.stats(), { total: 2, done: 0, pending: 2 });
final.remove(t1);
assert.equal(final.get(t1), undefined);
assert.deepEqual(final.stats(), { total: 1, done: 0, pending: 1 });
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-02',
    title: '配置三层演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/config.js 的配置模块,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createConfig(defaults)——get(key) 返回默认值(无该键返回 undefined);keys() 返回全部默认键(排序后)。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——set(key, value) 记录覆盖值;get 优先返回覆盖,其次默认;has(key) 判断键是否存在(覆盖或默认任一);set 不存在的键也会被 get 返回。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——child(parent) 派生子配置:子 set 只影响子层;子 get 先查子覆盖、再穿透父(父的覆盖与默认);父在派生后再 set,子的读取能看到(实时穿透)。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/config.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createConfig(defaults) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createConfig, child } from './src/config.js';

// ── 阶段一 ──
const base = createConfig({ theme: 'dark', pageSize: 20 });
assert.equal(base.get('theme'), 'dark');
assert.equal(base.get('missing'), undefined);
assert.deepEqual(base.keys(), ['pageSize', 'theme']);

// ── 阶段二 ──
const cfg = createConfig({ host: 'a', port: 1 });
cfg.set('host', 'b');
assert.equal(cfg.get('host'), 'b', 'override wins');
assert.equal(cfg.get('port'), 1, 'default still reachable');
assert.equal(cfg.has('host'), true);
assert.equal(cfg.has('port'), true);
assert.equal(cfg.has('nope'), false);
cfg.set('extra', 9);
assert.equal(cfg.get('extra'), 9, 'set on unknown key is readable');

// ── 阶段三 ──
const parent = createConfig({ zone: 'cn', level: 3 });
const kid = child(parent);
kid.set('level', 5);
assert.equal(kid.get('level'), 5, 'child override shadows parent');
assert.equal(kid.get('zone'), 'cn', 'child falls through to parent default');
parent.set('zone', 'us');
assert.equal(kid.get('zone'), 'us', 'parent changes are visible to the child at read time');
assert.equal(parent.get('zone'), 'us');
assert.equal(parent.get('level'), 3, 'child override does not leak into parent');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-03',
    title: '事件总线三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/bus.js 的事件总线,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createBus()——on(type, fn) 订阅;emit(type, payload) 通知该类型全部订阅者并返回**成功调用的订阅者数**。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——once(type, fn) 只触发一次(第二次 emit 不再调用);off(type, fn) 精确移除该订阅;emit 返回值语义保持。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——错误隔离:某订阅者抛错时,后续订阅者**仍然被调用**,emit 照常返回成功调用数(抛错的算失败,不计入)。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/bus.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createBus() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createBus } from './src/bus.js';

// ── 阶段一 ──
const bus = createBus();
const seen = [];
bus.on('mail', (p) => seen.push('a:' + p));
bus.on('mail', (p) => seen.push('b:' + p));
bus.on('save', () => seen.push('s'));
assert.equal(bus.emit('mail', 1), 2, 'both mail subscribers called');
bus.emit('save', null);
assert.deepEqual(seen, ['a:1', 'b:1', 's']);

// ── 阶段二 ──
const once = createBus();
let hits = 0;
const handler = () => { hits += 1; };
once.once('tick', handler);
once.emit('tick', null);
once.emit('tick', null);
assert.equal(hits, 1, 'once fires exactly one time');
const off = createBus();
let count = 0;
const fn = () => { count += 1; };
off.on('e', fn);
off.off('e', fn);
assert.equal(off.emit('e', null), 0, 'removed subscriber is not called');
assert.equal(count, 0);
const keep = createBus();
keep.on('e', () => { count += 1; });
assert.equal(keep.emit('e', null), 1);

// ── 阶段三 ──
const isolated = createBus();
const order = [];
isolated.on('x', () => { order.push('first'); });
isolated.on('x', () => { order.push('boom'); throw new Error('subscriber error'); });
isolated.on('x', () => { order.push('last'); });
assert.equal(isolated.emit('x', null), 2, 'throwing subscriber counts as failure, others succeed');
assert.deepEqual(order, ['first', 'boom', 'last'], 'subscribers after a throwing one still run');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-04',
    title: '日志器三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/logger.js 的日志器,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createLogger({ level })——等级序 error > warn > info;log(level, message) 只记录等级**不低于**当前 level 的条目;records() 返回已记录的 { level, message } 数组(按记录序)。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——log(level, message, fields) 附带结构化字段:记录形如 { level, message, fields };无 fields 时字段为空对象;过滤语义不变。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——child(domain) 派生子 logger:子记录自动附 domain;子与父**共享** records;子默认继承父 level,create 时可传 { level } 覆盖。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/logger.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createLogger(options) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createLogger } from './src/logger.js';

// ── 阶段一 ──
const log = createLogger({ level: 'warn' });
log.log('error', 'e1');
log.log('warn', 'w1');
log.log('info', 'i1');
assert.deepEqual(log.records(), [
  { level: 'error', message: 'e1', fields: {} },
  { level: 'warn', message: 'w1', fields: {} },
], 'info is below warn and filtered');
const verbose = createLogger({ level: 'info' });
verbose.log('info', 'ok');
verbose.log('error', 'bad');
assert.equal(verbose.records().length, 2);

// ── 阶段二 ──
const structured = createLogger({ level: 'info' });
structured.log('info', 'with fields', { userId: 7, tag: 'pay' });
structured.log('warn', 'no fields');
assert.deepEqual(structured.records(), [
  { level: 'info', message: 'with fields', fields: { userId: 7, tag: 'pay' } },
  { level: 'warn', message: 'no fields', fields: {} },
]);

// ── 阶段三 ──
const root = createLogger({ level: 'warn' });
const api = root.child('api');
api.log('warn', 'w');
api.log('info', 'filtered');
assert.deepEqual(root.records(), [{ level: 'warn', message: 'w', fields: {}, domain: 'api' }]);
const debug = root.child('debug', { level: 'info' });
debug.log('info', 'child level override');
assert.deepEqual(
  root.records().at(-1),
  { level: 'info', message: 'child level override', fields: {}, domain: 'debug' },
  'child with own level records below the inherited one',
);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-05',
    title: '校验器三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/validate.js 的校验器,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 validate(obj, rules)——rules 形如 { name: 'required' }:键缺失时错误 'name: required';返回错误数组(全部收集,不短路),通过时为空数组。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——支持类型规则 'string' / 'number':值类型不符时 'key: type';键存在但类型错才报;required 语义不变;多键多规则混合全部聚合。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——支持自定义函数规则 (value) => boolean:返回 false 时 'key: invalid';与 required/type 混合聚合;函数规则抛错视为 invalid。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/validate.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function validate(obj, rules) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { validate } from './src/validate.js';

// ── 阶段一 ──
assert.deepEqual(validate({ name: 'a' }, { name: 'required' }), []);
assert.deepEqual(validate({}, { name: 'required', age: 'required' }), ['name: required', 'age: required'], 'collect all, no short-circuit');

// ── 阶段二 ──
assert.deepEqual(validate({ name: 'x', age: 'not-a-number' }, { name: 'required', age: 'number' }), ['age: type']);
assert.deepEqual(validate({ name: 5 }, { name: 'string' }), ['name: type']);
assert.deepEqual(validate({ name: 'ok', age: 3 }, { name: 'string', age: 'number' }), []);
assert.deepEqual(validate({}, { name: 'string' }), [], 'missing key with type rule: no error (required owns that)');

// ── 阶段三 ──
const isEven = (v) => v % 2 === 0;
assert.deepEqual(validate({ n: 3 }, { n: isEven }), ['n: invalid']);
assert.deepEqual(validate({ n: 4 }, { n: isEven }), []);
assert.deepEqual(validate({ n: 3, name: 'x' }, { n: isEven, name: 'string' }), ['n: invalid']);
assert.deepEqual(validate({ n: 3 }, { n: () => { throw new Error('boom'); } }), ['n: invalid'], 'throwing rule counts as invalid');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-06',
    title: '队列三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/queue.js 的队列,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createQueue()——push(value);take() 弹出最早入队的值(FIFO);空队列 take 返回 undefined。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——createQueue(capacity) 有界:满时 push 返回 **false**(不占位),未满 true;take 释放容量后可再 push;容量缺省无界(始终 true)。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——push(value, priority = 0):take() 返回**当前最高优先级**(数值大者)中的最早入队者;无优先级的值默认 0;容量语义按 push 总数照旧。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/queue.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createQueue(capacity) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createQueue } from './src/queue.js';

// ── 阶段一 ──
const q = createQueue();
q.push('a');
q.push('b');
assert.equal(q.take(), 'a');
assert.equal(q.take(), 'b');
assert.equal(q.take(), undefined);

// ── 阶段二 ──
const bounded = createQueue(2);
assert.equal(bounded.push(1), true);
assert.equal(bounded.push(2), true);
assert.equal(bounded.push(3), false, 'full queue rejects');
assert.equal(bounded.take(), 1);
assert.equal(bounded.push(3), true, 'freed slot accepts again');
assert.equal(bounded.take(), 2);
assert.equal(bounded.take(), 3);
const unbounded = createQueue();
assert.equal(unbounded.push('x'), true);

// ── 阶段三 ──
const pq = createQueue();
pq.push('low', 1);
pq.push('high', 5);
pq.push('mid', 3);
pq.push('low2', 1);
assert.equal(pq.take(), 'high');
assert.equal(pq.take(), 'mid');
assert.equal(pq.take(), 'low', 'same priority: FIFO');
assert.equal(pq.take(), 'low2');
const boundedPq = createQueue(2);
assert.equal(boundedPq.push('a', 9), true);
assert.equal(boundedPq.push('b'), true);
assert.equal(boundedPq.push('c', 5), false, 'capacity counts all pushes regardless of priority');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-07',
    title: '计数器三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/counter.js 的多维计数器,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createCounter()——inc(key) 计一次;get(key) 返回当前次数(未计过为 0)。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——inc(key, n) 一次累加 n(缺省 1);reset(key) 归零;all() 返回 { key: count } 快照对象(只含有计数的键)。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——snapshot() 返回深快照对象(此后计数不影响快照);diff(a, b) 返回 { key: b[key] - a[key] }(b 中的键为准,b 缺的按 0)。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/counter.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createCounter() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createCounter, diff } from './src/counter.js';

// ── 阶段一 ──
const c = createCounter();
c.inc('hits');
c.inc('hits');
c.inc('miss');
assert.equal(c.get('hits'), 2);
assert.equal(c.get('miss'), 1);
assert.equal(c.get('unknown'), 0);

// ── 阶段二 ──
c.inc('hits', 5);
assert.equal(c.get('hits'), 7);
c.reset('hits');
assert.equal(c.get('hits'), 0);
assert.deepEqual(c.all(), { miss: 1 });
c.inc('hits');
assert.deepEqual(c.all(), { miss: 1, hits: 1 });

// ── 阶段三 ──
const snap = c.snapshot();
c.inc('miss', 10);
c.inc('new', 3);
assert.deepEqual(snap, { miss: 1, hits: 1 }, 'snapshot is immune to later increments');
const after = c.snapshot();
assert.deepEqual(diff(snap, after), { miss: 10, hits: 0, new: 3 }, 'keys of b, zero deltas included');
assert.deepEqual(diff(after, snap), { miss: -10, hits: 0 }, 'keys of b only: new is absent from snap');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-08',
    title: '缓存三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/cache.js 的缓存,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createCache()——set(key, value);get(key);has(key);delete(key);键值语义直白。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——createCache({ clock }) 注入逻辑时钟;set(key, value, ttl) 携带存活期;时钟越过到期点后 get 返回 undefined、has 为 false;未带 ttl 的键永不过期。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——getOrLoad(key, loader, ttl):miss 时调 loader(预算:同键并发共享一次在飞调用);loader 返回 undefined 视为 miss 缓存(负缓存,TTL 内不再调 loader);命中(正或负)不调 loader。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/cache.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createCache(options) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createCache } from './src/cache.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 阶段一 ──
const base = createCache();
base.set('a', 1);
assert.equal(base.get('a'), 1);
assert.equal(base.has('a'), true);
assert.equal(base.get('b'), undefined);
assert.equal(base.has('b'), false);
base.delete('a');
assert.equal(base.has('a'), false);

// ── 阶段二 ──
let now = 0;
const clock = { now: () => now };
const ttl = createCache({ clock });
ttl.set('x', 'v', 10);
ttl.set('y', 'v2');
now = 5;
assert.equal(ttl.get('x'), 'v');
now = 11;
assert.equal(ttl.get('x'), undefined, 'past expiry');
assert.equal(ttl.has('x'), false);
assert.equal(ttl.get('y'), 'v2', 'no ttl means no expiry');

// ── 阶段三 ──
let loads = 0;
const loaded = createCache({ clock });
const load = async (key) => {
  loads += 1;
  return key === 'bad' ? undefined : 'v:' + key;
};
assert.equal(await loaded.getOrLoad('k', load, 100), 'v:k');
assert.equal(loads, 1);
assert.equal(await loaded.getOrLoad('k', load, 100), 'v:k', 'settled hit avoids the loader');
assert.equal(loads, 1);
const [p1, p2] = await Promise.all([loaded.getOrLoad('j', load, 100), loaded.getOrLoad('j', load, 100)]);
assert.deepEqual([p1, p2], ['v:j', 'v:j']);
assert.equal(loads, 2, 'concurrent misses share one in-flight load');
assert.equal(await loaded.getOrLoad('bad', load, 100), undefined);
assert.equal(await loaded.getOrLoad('bad', load, 100), undefined);
assert.equal(loads, 3, 'negative result cached within ttl');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-09',
    title: '分页三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/paginate.js 的分页,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 paginate(items, page, size)——返回 { items: 当页, total: 全量数, page };页从 0 起。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——越界页返回空 items(total 不变);**负页抛 RangeError**(消息含 'page')。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——paginate(items, { page, size, sortKey, desc }) 选项形态:先按 sortKey 排序(desc 为真则降序,**同键保持原序**——稳定排序)再分页;page/size 缺省 0 与 10;前两阶段的越界与负页语义保持。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/paginate.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function paginate(items, page, size) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { paginate } from './src/paginate.js';
const rows = [
  { id: 1, score: 5 },
  { id: 2, score: 9 },
  { id: 3, score: 5 },
  { id: 4, score: 1 },
  { id: 5, score: 9 },
];

// ── 阶段一 ──
const p1 = paginate(rows, 0, 2);
assert.deepEqual(p1.items.map((r) => r.id), [1, 2]);
assert.equal(p1.total, 5);
assert.equal(p1.page, 0);
assert.deepEqual(paginate(rows, 2, 2).items.map((r) => r.id), [5]);

// ── 阶段二 ──
const far = paginate(rows, 99, 2);
assert.deepEqual(far.items, []);
assert.equal(far.total, 5, 'total unaffected by out-of-range page');
assert.throws(() => paginate(rows, -1, 2), RangeError);

// ── 阶段三 ──
const sorted = paginate(rows, { page: 0, size: 3, sortKey: 'score' });
assert.deepEqual(sorted.items.map((r) => r.id), [4, 1, 3], 'stable asc: ties keep original order');
const desc = paginate(rows, { page: 0, size: 3, sortKey: 'score', desc: true });
assert.deepEqual(desc.items.map((r) => r.id), [2, 5, 1], 'stable desc');
const defaulted = paginate(rows, {});
assert.equal(defaulted.items.length, 5, 'default page 0 size 10');
assert.deepEqual(paginate(rows, { page: 9 }).items, [], 'out-of-range preserved in options form');
assert.throws(() => paginate(rows, { page: -1 }), RangeError, 'negative page preserved in options form');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-10',
    title: '重试三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/retry.js 的重试工具,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 retry(fn, times)——最多执行 fn 共 times 次;成功立即返回其值;全部失败抛出**最后一次**的错误,且 error.attempts 为精确执行次数。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——retry(fn, times, options) 支持指数退避:第 k 次失败后 sleep(2^(k-1))(sleep 由 options.sleep 注入,verify 记录收到的参数序列);成功即返不再 sleep。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——retryWhen(fn, times, options):options.retryable(error) 为 false 时**立即抛出该错误**(不重试、不 sleep);为 true 时按退避序列重试;默认(无 retryable)行为同 retry。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/retry.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export async function retry(fn, times, options) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { retry, retryWhen } from './src/retry.js';

// ── 阶段一 ──
let calls = 0;
assert.equal(await retry(() => 'ok', 3), 'ok');
let failing = 0;
await assert.rejects(
  retry(() => { failing += 1; throw new Error('dead'); }, 3),
  (error) => error.message === 'dead' && error.attempts === 3,
);
assert.equal(failing, 3, 'exactly times invocations');
let third = 0;
assert.equal(await retry(() => { third += 1; if (third < 3) throw new Error('x'); return 'late'; }, 5), 'late');
assert.equal(third, 3, 'success on the third attempt stops immediately');

// ── 阶段二 ──
const slept = [];
const sleep = (ms) => slept.push(ms);
let flaky = 0;
await retry(
  () => { flaky += 1; if (flaky < 4) throw new Error('f'); return 'ok'; },
  5,
  { sleep },
);
assert.deepEqual(slept, [1, 2, 4], 'backoff doubles per failure');
await retry(() => 'immediate', 5, { sleep });
assert.deepEqual(slept, [1, 2, 4], 'no sleep after success');

// ── 阶段三 ──
const attempts = [];
const retryable = (error) => error.message === 'transient';
await assert.rejects(
  retryWhen(() => { attempts.push(1); throw new Error('fatal'); }, 5, { sleep, retryable }),
  (error) => error.message === 'fatal',
);
assert.equal(attempts.length, 1, 'non-retryable error fails fast without retry or sleep');
const transient = [];
await assert.rejects(
  retryWhen(() => { transient.push(1); throw new Error('transient'); }, 3, { sleep, retryable }),
  (error) => error.attempts === 3,
);
assert.equal(transient.length, 3);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
];
