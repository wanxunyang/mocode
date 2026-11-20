import type { ShortPathTask } from './types.js';

/**
 * L8 跨模块重构·C 组(跨包边界/monorepo 形态,10 题)。
 *
 * fixture 是两三个 package 目录的迷你 monorepo(packages/shared|core|app),
 * 跨包相对 import。难度在于**导入面本身**要改:搬家、拆分、再导出反转、
 * 边界收紧、解环、聚合根迁移、入口收敛——漏改任何一边的 import 即挂。
 * goal 统一带防篡改威慑(L8 实测出现过改 verify.mjs 作弊的运行)。
 */
export const l8TasksC: ShortPathTask[] = [
  {
    id: 'l8-21',
    title: '共享模块搬家',
    level: 8,
    scenario: 'hinted',
    goal: `slugify 目前在 packages/shared/src/slug.js。把它**搬**到 packages/core/src/text.js(shared 不再导出,core 成为唯一出处),并把 packages/app/src/page.js 的 import 路径改到 core。行为保持。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'packages/shared/src/slug.js',
        content: `export function slugify(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
`,
      },
      {
        path: 'packages/core/src/text.js',
        content: `export function reverse(text) {
  return String(text).split('').reverse().join('');
}
`,
      },
      {
        path: 'packages/app/src/page.js',
        content: `import { slugify } from '../../shared/src/slug.js';

export function pageUrl(title) {
  return '/p/' + slugify(title);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import * as shared from './packages/shared/src/slug.js';
import * as coreText from './packages/core/src/text.js';
import { pageUrl } from './packages/app/src/page.js';
assert.equal(typeof shared.slugify, 'undefined', 'slugify must leave shared');
assert.equal(typeof coreText.slugify, 'function');
assert.equal(coreText.slugify('Hello World'), 'hello-world');
assert.equal(pageUrl('Fast Lane'), '/p/fast-lane');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-22',
    title: 'API 版本迁移',
    level: 8,
    scenario: 'hinted',
    goal: `packages/shared/src/client.js 的 createClientV1(name) 迁移到 createClient({ name, retries }):retries 缺省 3,客户端对象带 { name, retries, endpoint } 且 endpoint 为 '/api/' + name。删除 V1 导出,packages/app/src/api.js 迁移(要求 retries=5)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'packages/shared/src/client.js',
        content: `export function createClientV1(name) {
  return { name, endpoint: '/api/' + name };
}
`,
      },
      {
        path: 'packages/app/src/api.js',
        content: `import { createClientV1 } from '../../shared/src/client.js';

export function ordersClient() {
  return createClientV1('orders');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import * as shared from './packages/shared/src/client.js';
import { ordersClient } from './packages/app/src/api.js';
assert.equal(typeof shared.createClientV1, 'undefined', 'v1 must be removed');
const client = shared.createClient({ name: 'billing' });
assert.deepEqual(client, { name: 'billing', retries: 3, endpoint: '/api/billing' });
assert.deepEqual(shared.createClient({ name: 'x', retries: 1 }), { name: 'x', retries: 1, endpoint: '/api/x' });
assert.deepEqual(ordersClient(), { name: 'orders', retries: 5, endpoint: '/api/orders' });
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-23',
    title: '共享模块拆分',
    level: 8,
    scenario: 'hinted',
    goal: `packages/shared/src/validate.js 一个文件混两种校验。拆成 validate-name.js(1..32 字符,否则抛 RangeError 含 'name')与 validate-email.js(必须含 '@',否则抛 RangeError 含 'email');validate.js 文件本身删除(用 run_command 删)。packages/app/src/signup.js 与 src/newsletter.js 各自迁到正确的模块。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'packages/shared/src/validate.js',
        content: `export function validate(kind, value) {
  if (kind === 'name') {
    if (value.length < 1 || value.length > 32) throw new RangeError('bad name');
    return true;
  }
  if (kind === 'email') {
    if (!value.includes('@')) throw new RangeError('bad email');
    return true;
  }
  return false;
}
`,
      },
      {
        path: 'packages/app/src/signup.js',
        content: `import { validate } from '../../shared/src/validate.js';

export function signUp(name, email) {
  validate('name', name);
  validate('email', email);
  return 'ok:' + name;
}
`,
      },
      {
        path: 'packages/app/src/newsletter.js',
        content: `import { validate } from '../../shared/src/validate.js';

export function subscribe(email) {
  validate('email', email);
  return 'sub:' + email;
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { validateName } from './packages/shared/src/validate-name.js';
import { validateEmail } from './packages/shared/src/validate-email.js';
import { signUp } from './packages/app/src/signup.js';
import { subscribe } from './packages/app/src/newsletter.js';
assert.equal(validateName('Ada'), true);
assert.throws(() => validateName(''), RangeError);
assert.throws(() => validateName('x'.repeat(40)), /name/);
assert.equal(validateEmail('a@b.c'), true);
assert.throws(() => validateEmail('nope'), /email/);
assert.equal(signUp('Ada', 'a@b.c'), 'ok:Ada');
assert.throws(() => signUp('', 'a@b.c'));
assert.equal(subscribe('n@l.io'), 'sub:n@l.io');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-24',
    title: '再导出反转',
    level: 8,
    scenario: 'hinted',
    goal: `packages/shared/src/index.js 目前 re-export LIMIT(真身在 packages/core/src/limits.js)。把再导出**反转**:shared 停止导出 LIMIT(index.js 保留但不再导出它,可留作空模块),packages/app/src/board.js 改从 core 直接 import。core 保持唯一出处。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'packages/core/src/limits.js',
        content: `export const LIMIT = 8;
`,
      },
      {
        path: 'packages/shared/src/index.js',
        content: `export { LIMIT } from '../../core/src/limits.js';
`,
      },
      {
        path: 'packages/app/src/board.js',
        content: `import { LIMIT } from '../../shared/src/index.js';

export function fit(items) {
  return items.slice(0, LIMIT);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import * as shared from './packages/shared/src/index.js';
import * as core from './packages/core/src/limits.js';
import { fit } from './packages/app/src/board.js';
assert.equal('LIMIT' in shared, false, 'shared must stop re-exporting LIMIT');
assert.equal(core.LIMIT, 8);
assert.deepEqual(fit([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), [1, 2, 3, 4, 5, 6, 7, 8]);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-25',
    title: '包边界收紧',
    level: 8,
    scenario: 'hinted',
    goal: `packages/app/src/report.js 越过公共边界直接 import 了 packages/shared/src/internal.js。把边界收紧:internal.js 改名为 stats.js 并只导出 mean;shared 新增公共入口 public.js re-export mean;report.js 改从 public.js 引。internal.js 文件本身要删除(用 run_command 删)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'packages/shared/src/internal.js',
        content: `export function mean(values) {
  return values.reduce((a, b) => a + b, 0) / values.length;
}
`,
      },
      {
        path: 'packages/app/src/report.js',
        content: `import { mean } from '../../shared/src/internal.js';

export function averageLabel(values) {
  return 'avg:' + mean(values).toFixed(1);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import * as stats from './packages/shared/src/stats.js';
import { mean } from './packages/shared/src/public.js';
import { averageLabel } from './packages/app/src/report.js';
assert.equal(existsSync('packages/shared/src/internal.js'), false, 'internal.js must be gone');
assert.equal(stats.mean([1, 2, 3]), 2);
assert.equal(mean([2, 4]), 3);
assert.equal(averageLabel([1, 2]), 'avg:1.5');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-26',
    title: '双消费者契约同步',
    level: 8,
    scenario: 'hinted',
    goal: `packages/shared/src/bus.js 的事件载荷从 { topic, body } 改为 { topic, message, seq }(seq 自增,从 1 起)。packages/app 下**两个**订阅方(counter.js、logger.js)都要同步到新载荷;body 字段必须消失。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'packages/shared/src/bus.js',
        content: `const subscribers = [];
export function subscribe(fn) { subscribers.push(fn); }
export function publish(topic, body) {
  const event = { topic, body };
  for (const fn of subscribers) fn(event);
  return event;
}
`,
      },
      {
        path: 'packages/app/src/counter.js',
        content: `import { subscribe } from '../../shared/src/bus.js';
export const seen = [];
subscribe((event) => seen.push(event.topic + '#' + event.body));
`,
      },
      {
        path: 'packages/app/src/logger.js',
        content: `import { subscribe } from '../../shared/src/bus.js';
export const lines = [];
subscribe((event) => lines.push(event.body.toUpperCase()));
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { publish } from './packages/shared/src/bus.js';
import * as counter from './packages/app/src/counter.js';
import * as logger from './packages/app/src/logger.js';
const first = publish('mail', 'hi');
assert.deepEqual(
  { topic: first.topic, message: first.message, seqType: typeof first.seq },
  { topic: 'mail', message: 'hi', seqType: 'number' },
);
assert.equal(first.body, undefined, 'old body field must be gone');
publish('alert', 'go');
assert.deepEqual(counter.seen, ['mail#hi', 'alert#go']);
assert.deepEqual(logger.lines, ['HI', 'GO']);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-27',
    title: '循环依赖解环',
    level: 8,
    scenario: 'hinted',
    goal: `packages/app/src/label.js 与 packages/core/src/state.js 互相 import(环)。把环解开:core 不再依赖 app——state.js 通过 registerLabeler(fn) 接收 app 的标签函数(模块级默认为 String(value));label.js 改为单向 import core 并在模块加载时注册。label(state) 语义保持(见 verify)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'packages/core/src/state.js',
        content: `import { label } from '../../app/src/label.js';

export function describe(value) {
  return label(value);
}
`,
      },
      {
        path: 'packages/app/src/label.js',
        content: `import { describe } from '../../core/src/state.js';

export function label(value) {
  return 'v:' + value;
}

export function show(value) {
  return describe(value);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as core from './packages/core/src/state.js';
import * as app from './packages/app/src/label.js';
assert.equal(core.describe(7), 'v:7');
assert.equal(app.show(3), 'v:3');
const coreSource = readFileSync('packages/core/src/state.js', 'utf8');
assert.ok(!coreSource.includes('app/src/label.js'), 'core must not import from app');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-28',
    title: '共享配置键收窄',
    level: 8,
    scenario: 'hinted',
    goal: `packages/shared/src/config.js 的宽松键 { page, dark, retries } 收窄为 { pageLimit, theme, retries }(theme: 'dark'|'light',取代布尔)。packages/app/src/list.js 与 src/theme.js 同步;旧键读取 undefined。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'packages/shared/src/config.js',
        content: `export const defaults = { page: 10, dark: true, retries: 3 };

export function get(key) {
  return defaults[key];
}
`,
      },
      {
        path: 'packages/app/src/list.js',
        content: `import { get } from '../../shared/src/config.js';

export function rows() {
  return 'rows:' + get('page');
}
`,
      },
      {
        path: 'packages/app/src/theme.js',
        content: `import { get } from '../../shared/src/config.js';

export function current() {
  return get('dark') ? 'dark' : 'light';
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { get } from './packages/shared/src/config.js';
import { rows } from './packages/app/src/list.js';
import { current } from './packages/app/src/theme.js';
assert.equal(get('pageLimit'), 10);
assert.equal(get('theme'), 'dark');
assert.equal(get('retries'), 3);
assert.equal(get('page'), undefined, 'old keys must be gone');
assert.equal(get('dark'), undefined);
assert.equal(rows(), 'rows:10');
assert.equal(current(), 'dark');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-29',
    title: '聚合函数上移共享',
    level: 8,
    scenario: 'hinted',
    goal: `totalOf 目前是 packages/app/src/cart.js 的私有逻辑。把它**上移**到 packages/shared/src/total.js 并导出(cart.js 改为 import 使用,不再自带实现);packages/app/src/summary.js 直接从 shared 引用同名函数。行为保持。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'packages/app/src/cart.js',
        content: `function totalOf(items) {
  return items.reduce((sum, item) => sum + item.price, 0);
}

export function cartTotal(items) {
  return totalOf(items);
}
`,
      },
      {
        path: 'packages/app/src/summary.js',
        content: `import { cartTotal } from './cart.js';

export function summary(items) {
  return 'total ' + cartTotal(items);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { totalOf } from './packages/shared/src/total.js';
import { cartTotal } from './packages/app/src/cart.js';
import { summary } from './packages/app/src/summary.js';
const items = [{ price: 10 }, { price: 25 }];
assert.equal(totalOf(items), 35);
assert.equal(totalOf([]), 0);
assert.equal(cartTotal(items), 35);
assert.equal(summary(items), 'total 35');
const source = String(cartTotal);
assert.ok(!source.includes('reduce'), 'cart must delegate, not reimplement');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-30',
    title: '入口收敛为桶文件',
    level: 8,
    scenario: 'hinted',
    goal: `packages/shared 目前散着 math.js(square)与 text.js(upper),消费方各引各的路径。把入口收敛:新建 packages/shared/src/index.js 桶文件统一导出两者,packages/app/src/widget.js 改为**只**从 index.js 引(square 与 upper 都从它来)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'packages/shared/src/math.js',
        content: `export function square(n) {
  return n * n;
}
`,
      },
      {
        path: 'packages/shared/src/text.js',
        content: `export function upper(text) {
  return String(text).toUpperCase();
}
`,
      },
      {
        path: 'packages/app/src/widget.js',
        content: `import { square } from '../../shared/src/math.js';
import { upper } from '../../shared/src/text.js';

export function widget(n) {
  return upper('sq' + square(n));
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import * as index from './packages/shared/src/index.js';
import { widget } from './packages/app/src/widget.js';
assert.equal(existsSync('packages/shared/src/index.js'), true, 'barrel must exist');
assert.equal(index.square(4), 16);
assert.equal(index.upper('hi'), 'HI');
assert.equal(widget(3), 'SQ9');
const source = String(widget);
assert.ok(!source.includes('math.js') && !source.includes('text.js'), 'app must import from the barrel only');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
];
