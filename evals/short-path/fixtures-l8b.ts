import type { ShortPathTask } from './types.js';

/**
 * L8 跨模块重构·B 组(契约/结构传导,10 题)。
 *
 * 不是改一个签名,而是改**数据契约本身**(载荷结构、键名、id 形态、返回形态),
 * 生产者与所有消费者必须同步换轨;漏一边即挂。
 * goal 统一带防篡改威慑(L8 实测出现过改 verify.mjs 作弊的运行)。
 */
export const l8TasksB: ShortPathTask[] = [
  {
    id: 'l8-11',
    title: '事件载荷改结构',
    level: 8,
    scenario: 'hinted',
    goal: `事件载荷从 { type, data } 改为 { type, payload, ts }——ts 为构造时的自增序号(模块级计数器,从 1 起)。src/emitter.js 的 emit 与两个监听方(src/audit.js、src/metrics.js)都要按新契约同步。行为保持:audit 记 payload,metrics 计数。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/emitter.js',
        content: `const listeners = [];
export function on(fn) { listeners.push(fn); }
export function emit(type, data) {
  const event = { type, data };
  for (const fn of listeners) fn(event);
  return event;
}
`,
      },
      {
        path: 'src/audit.js',
        content: `import { on } from './emitter.js';
export const log = [];
on((event) => log.push(event.type + ':' + String(event.data)));
`,
      },
      {
        path: 'src/metrics.js',
        content: `import { on } from './emitter.js';
export let count = 0;
on((event) => { count += 1; });
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { emit } from './src/emitter.js';
import * as audit from './src/audit.js';
import * as metrics from './src/metrics.js';
const first = emit('click', 'ok');
assert.deepEqual(
  { type: first.type, payload: first.payload, hasTs: typeof first.ts },
  { type: 'click', payload: 'ok', hasTs: 'number' },
);
assert.equal(first.data, undefined, 'old data field must be gone');
emit('save', 1);
assert.deepEqual(audit.log, ['click:ok', 'save:1']);
assert.equal(metrics.count, 2);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-12',
    title: '校验上收到核心',
    level: 8,
    scenario: 'hinted',
    goal: `两个消费者(src/order.js、src/quote.js)各自在调用前做参数检查。把校验**上收**到 src/core.js 的 price(cents) 里:非正整数抛 RangeError(消息含 "price");消费者删掉本地检查,坏输入返回 null(各自 try/catch)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `export function price(cents) {
  return (cents / 100).toFixed(2);
}
`,
      },
      {
        path: 'src/order.js',
        content: `import { price } from './core.js';

export function orderLine(cents) {
  if (!Number.isInteger(cents) || cents <= 0) return null;
  return 'total ' + price(cents);
}
`,
      },
      {
        path: 'src/quote.js',
        content: `import { price } from './core.js';

export function quoteTag(cents) {
  if (typeof cents !== 'number' || cents <= 0) return null;
  return '$' + price(cents);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { price } from './src/core.js';
import { orderLine } from './src/order.js';
import { quoteTag } from './src/quote.js';
assert.equal(price(199), '1.99');
assert.throws(() => price(0), RangeError);
assert.throws(() => price(1.5), RangeError);
assert.equal(orderLine(199), 'total 1.99');
assert.equal(orderLine(0), null);
assert.equal(quoteTag(250), '$2.50');
assert.equal(quoteTag(-3), null);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-13',
    title: 'id 形态改字符串',
    level: 8,
    scenario: 'hinted',
    goal: `存储的 id 从数字改为**字符串**(键形如 'u1'、'u2'),findUser 与它唯一的调用方 src/session.js 的查找逻辑同步:findUser('u1') 命中、findUser(1) 不再命中(返回 null)。行为对字符串 id 保持。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `const users = { 1: { id: 1, name: 'Ada' }, 2: { id: 2, name: 'Lin' } };

export function findUser(id) {
  return users[id] ?? null;
}
`,
      },
      {
        path: 'src/session.js',
        content: `import { findUser } from './core.js';

export function sessionLabel(rawId) {
  const user = findUser(Number(rawId));
  return user ? 'session:' + user.name : 'session:guest';
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { findUser } from './src/core.js';
import { sessionLabel } from './src/session.js';
assert.deepEqual(findUser('u1'), { id: 'u1', name: 'Ada' });
assert.deepEqual(findUser('u2'), { id: 'u2', name: 'Lin' });
assert.equal(findUser(1), null, 'numeric id no longer matches');
assert.equal(sessionLabel('u1'), 'session:Ada');
assert.equal(sessionLabel('zz'), 'session:guest');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-14',
    title: '数组改注册表',
    level: 8,
    scenario: 'hinted',
    goal: `src/core.js 的 handlers 数组线性扫描改为 **Map 注册表**:registerHandler(name, fn) 注册、run(name, arg) 直查(未注册抛 Error 含 name)。src/pipeline.js 不再按位置遍历,而是按名调度 'trim' 与 'upper' 两个已注册步骤。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `export const handlers = [];

export function registerHandler(fn) {
  handlers.push(fn);
}

export function runAll(arg) {
  let value = arg;
  for (const fn of handlers) value = fn(value);
  return value;
}
`,
      },
      {
        path: 'src/pipeline.js',
        content: `import { registerHandler, runAll } from './core.js';

registerHandler((s) => String(s).trim());
registerHandler((s) => s.toUpperCase());

export function process(text) {
  return runAll(text);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { registerHandler, run } from './src/core.js';
import { process } from './src/pipeline.js';
registerHandler('double', (n) => n * 2);
registerHandler('neg', (n) => -n);
assert.equal(run('double', 21), 42);
assert.equal(run('neg', 5), -5);
assert.throws(() => run('missing', 1), /missing/);
assert.equal(process('  hi  '), 'HI');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-15',
    title: '配置键重命名',
    level: 8,
    scenario: 'hinted',
    goal: `src/config.js 的键 pageSize → pageLimit、darkMode → theme('dark'/'light',布尔含义并入)。默认值与两个消费方(src/list.js、src/statusbar.js)同步迁移;旧键读取返回 undefined。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/config.js',
        content: `export const defaults = { pageSize: 20, darkMode: true };

export function get(key) {
  return defaults[key];
}
`,
      },
      {
        path: 'src/list.js',
        content: `import { get } from './config.js';

export function pageSummary() {
  return 'rows:' + get('pageSize');
}
`,
      },
      {
        path: 'src/statusbar.js',
        content: `import { get } from './config.js';

export function barTheme() {
  return get('darkMode') ? 'dark' : 'light';
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { get } from './src/config.js';
import { pageSummary } from './src/list.js';
import { barTheme } from './src/statusbar.js';
assert.equal(get('pageLimit'), 20);
assert.equal(get('theme'), 'dark');
assert.equal(get('pageSize'), undefined, 'old keys must be gone');
assert.equal(get('darkMode'), undefined);
assert.equal(pageSummary(), 'rows:20');
assert.equal(barTheme(), 'dark');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-16',
    title: '日期改毫秒纪元',
    level: 8,
    scenario: 'hinted',
    goal: `src/core.js 的日期契约从 'YYYY-MM-DD' 字符串改为**毫秒纪元数**:today() 返回当天 00:00 UTC 的 epoch ms;formatDate(ms) 接收 epoch 输出 'YYYY-MM-DD'。src/report.js 的跨层用法同步。固定用 Date.UTC 构造,verify 用具体日期断言。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `export function today() {
  return new Date().toISOString().slice(0, 10);
}

export function formatDate(dateText) {
  return dateText;
}
`,
      },
      {
        path: 'src/report.js',
        content: `import { today, formatDate } from './core.js';

export function todayLabel() {
  return 'today is ' + formatDate(today());
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { today, formatDate } from './src/core.js';
import { todayLabel } from './src/report.js';
const noon = Date.UTC(2026, 0, 15);
assert.equal(formatDate(noon), '2026-01-15');
assert.equal(formatDate(Date.UTC(2025, 11, 31)), '2025-12-31');
assert.equal(typeof today(), 'number', 'today must return epoch ms');
assert.ok(Number.isInteger(today()));
const midnight = today();
assert.equal(formatDate(midnight), new Date(midnight).toISOString().slice(0, 10));
assert.ok(todayLabel().startsWith('today is '));
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-17',
    title: '列表改分页对象',
    level: 8,
    scenario: 'hinted',
    goal: `src/core.js 的 listUsers 直接返回数组。改为返回 { items, total }(total 为全量数,items 为当页);支持第二参 page(0 起,默认 0,每页固定 2 条)。src/view.js 消费新形态:渲染 "n/total" 形式。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `const users = ['Ada', 'Lin', 'Sam', 'Ivy', 'Kay'];

export function listUsers() {
  return users;
}
`,
      },
      {
        path: 'src/view.js',
        content: `import { listUsers } from './core.js';

export function renderFirst() {
  const names = listUsers();
  return names.slice(0, 2).join(',') + ' (' + names.length + ')';
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { listUsers } from './src/core.js';
import { renderFirst } from './src/view.js';
const page0 = listUsers();
assert.deepEqual(page0, { items: ['Ada', 'Lin'], total: 5 });
assert.deepEqual(listUsers(1), { items: ['Sam', 'Ivy'], total: 5 });
assert.deepEqual(listUsers(2), { items: ['Kay'], total: 5 });
assert.deepEqual(listUsers(9), { items: [], total: 5 });
assert.equal(renderFirst(), 'Ada,Lin (5)');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-18',
    title: '错误边界集中',
    level: 8,
    scenario: 'hinted',
    goal: `两个消费方各自 try/catch 的样板集中到 src/core.js 的 safeRun(fn, fallback):fn 抛错返回 fallback,否则返回 fn() 结果。src/tasks.js 的两个入口迁移到 safeRun,本地 try/catch 删除。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `export function identity(value) {
  return value;
}
`,
      },
      {
        path: 'src/tasks.js',
        content: `import { identity } from './core.js';

export function riskyLabel(produce) {
  try {
    return 'label:' + produce();
  } catch {
    return 'label:ERR';
  }
}

export function riskyCount(produce) {
  try {
    return identity(produce()).length;
  } catch {
    return -1;
  }
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { safeRun } from './src/core.js';
import { riskyLabel, riskyCount } from './src/tasks.js';
assert.equal(safeRun(() => 7, 0), 7);
assert.equal(safeRun(() => { throw new Error('x'); }, 0), 0);
assert.equal(safeRun(() => 'v', null), 'v');
assert.equal(riskyLabel(() => 'ok'), 'label:ok');
assert.equal(riskyLabel(() => { throw new Error('x'); }), 'label:ERR');
assert.equal(riskyCount(() => 'abc'), 3);
assert.equal(riskyCount(() => { throw new Error('x'); }), -1);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-19',
    title: '依赖倒置注册',
    level: 8,
    scenario: 'hinted',
    goal: `src/feature.js 目前 import 上游 src/core.js 的 render。把依赖**倒置**:core 暴露 registerRenderer(fn) 与 renderAll(items)(逐项过所有已注册渲染器,链式);feature.js 不再 import core(plain 退化为本地 join);src/app.js 装配:注册一个 item => item.toUpperCase() 的渲染器后,renderAll(['a','b']) 得 'AB'(再注册一个 item => item + '!' 后得 'A!B!')。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `export function render(text) {
  return '[' + text + ']';
}
`,
      },
      {
        path: 'src/feature.js',
        content: `import { render } from './core.js';

export function plain(items) {
  return items.map((item) => render(item)).join('');
}
`,
      },
      {
        path: 'src/app.js',
        content: `import { plain } from './feature.js';

export function appRender(items) {
  return plain(items);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { registerRenderer, renderAll } from './src/core.js';
import { plain } from './src/feature.js';
import { appRender } from './src/app.js';
registerRenderer((item) => item.toUpperCase());
assert.equal(renderAll(['a', 'b']), 'AB');
registerRenderer((item) => item + '!');
assert.equal(renderAll(['a', 'b']), 'A!B!');
assert.equal(plain(['x']), 'x', 'feature no longer routes through core directly');
assert.equal(appRender(['x']), 'x');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-20',
    title: '日志改结构化',
    level: 8,
    scenario: 'hinted',
    goal: `各模块拼接 '[module] message' 前缀字符串的做法改为**结构化**:src/core.js 导出 createLogger(module) 返回 { log(event) } 记录 { module, event } 对象到共享数组 records;src/bill.js 与 src/ship.js 迁移。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `export const records = [];
`,
      },
      {
        path: 'src/bill.js',
        content: `import { records } from './core.js';

export function bill(amount) {
  records.push('[bill] charge ' + amount);
}
`,
      },
      {
        path: 'src/ship.js',
        content: `import { records } from './core.js';

export function ship(city) {
  records.push('[ship] to ' + city);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createLogger, records } from './src/core.js';
import { bill } from './src/bill.js';
import { ship } from './src/ship.js';
const core = createLogger('core');
core.log('boot');
bill(9);
ship('SF');
assert.deepEqual(records, [
  { module: 'core', event: 'boot' },
  { module: 'bill', event: 'charge 9' },
  { module: 'ship', event: 'to SF' },
]);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
];
