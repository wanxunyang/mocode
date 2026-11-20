import type { ShortPathTask } from './types.js';

/**
 * L8 跨模块重构·A 组(签名/语义变更传导,10 题)。
 *
 * L8 与 L7 的分界:L7 修一个坏文件(verify 即规格);L8 给一套**自洽使用旧 API 的
 * 多模块小仓库**,要求把核心 API 改成新形态并传导到所有调用方。verify 三重锁:
 * 新契约成立、旧 API 形态消失、每个末端消费者的行为保持。难度上不在单点智力,
 * 在跨文件一致性——漏改任何一个调用方都会挂。
 * goal 统一带防篡改威慑(L8 实测出现过改 verify.mjs 作弊的运行)。
 * gold 16 次调用(读 3-4 + 定位调用面 + 编辑 3-5 + verify 迭代)。
 */
export const l8TasksA: ShortPathTask[] = [
  {
    id: 'l8-01',
    title: '位置参数改选项对象',
    level: 8,
    scenario: 'hinted',
    goal: `把 src/core.js 的 createReport 从三个位置参数改成**单一选项对象参数** { title, lines, width },并把变更传导到 src/service.js 与 src/feature.js 的所有调用点。行为保持:返回 { title, lineCount, width }。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `export function createReport(title, lines, width) {
  return { title, lineCount: lines, width };
}
`,
      },
      {
        path: 'src/service.js',
        content: `import { createReport } from './core.js';

export function createSummary(items) {
  return createReport(items[0], items.length, 40);
}
`,
      },
      {
        path: 'src/feature.js',
        content: `import { createSummary } from './service.js';

export function dashboardSummary(items) {
  const report = createSummary(items);
  return report.title + ' (' + report.lineCount + ' lines)';
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createReport } from './src/core.js';
import { dashboardSummary } from './src/feature.js';
const direct = createReport({ title: 't', lines: 3, width: 80 });
assert.deepEqual(direct, { title: 't', lineCount: 3, width: 80 });
const legacy = createReport('t', 3, 80);
assert.equal(legacy.lineCount, undefined, 'old positional signature must be gone');
assert.equal(dashboardSummary(['Intro', 'a', 'b']), 'Intro (3 lines)');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-02',
    title: '按用途拆分函数',
    level: 8,
    scenario: 'hinted',
    goal: `src/core.js 的 format 用 spec 前缀("cur:USD"/"pct:1")一个函数混做两种格式。把它拆成 formatCurrency(value, currency) 与 formatPercent(value, digits) 两个导出,删除 format,并把 src/invoice.js 与 src/stats.js 各自迁到正确的函数。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `export function format(value, spec) {
  const [kind, arg] = spec.split(':');
  if (kind === 'cur') return arg + ' ' + value.toFixed(2);
  if (kind === 'pct') return (value * 100).toFixed(Number(arg)) + '%';
  return String(value);
}
`,
      },
      {
        path: 'src/invoice.js',
        content: `import { format } from './core.js';

export function invoiceLine(amount) {
  return format(amount, 'cur:USD');
}
`,
      },
      {
        path: 'src/stats.js',
        content: `import { format } from './core.js';

export function hitRate(hits, total) {
  return format(hits / total, 'pct:1');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import * as core from './src/core.js';
import { invoiceLine } from './src/invoice.js';
import { hitRate } from './src/stats.js';
assert.equal(typeof core.format, 'undefined', 'old combined format must be removed');
assert.equal(core.formatCurrency(12.5, 'USD'), 'USD 12.50');
assert.equal(core.formatPercent(0.256, 1), '25.6%');
assert.equal(invoiceLine(9), 'USD 9.00');
assert.equal(hitRate(3, 4), '75.0%');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-03',
    title: '回调改直接返回',
    level: 8,
    scenario: 'hinted',
    goal: `src/core.js 的 fetchUser 还是回调风格(第二参 cb)。改成 fetchUser(id) 直接返回用户对象(同步存储,无需回调),并让 src/profile.js 的渲染改用返回值。用户不存在时返回 null。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `const users = { u1: { id: 'u1', name: 'Ada' }, u2: { id: 'u2', name: 'Lin' } };

export function fetchUser(id, cb) {
  const user = users[id];
  if (cb) cb(user);
  return user;
}
`,
      },
      {
        path: 'src/profile.js',
        content: `import { fetchUser } from './core.js';

export function renderProfile(id) {
  let label = 'unknown';
  fetchUser(id, (user) => {
    label = user ? user.name.toUpperCase() : 'nobody';
  });
  return 'Profile: ' + label;
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { fetchUser } from './src/core.js';
import { renderProfile } from './src/profile.js';
assert.deepEqual(fetchUser('u1'), { id: 'u1', name: 'Ada' });
assert.equal(fetchUser('zz'), null, 'missing user resolves to null');
assert.equal(renderProfile('u1'), 'Profile: ADA');
assert.equal(renderProfile('zz'), 'Profile: nobody');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-04',
    title: '哨兵值改抛错',
    level: 8,
    scenario: 'hinted',
    goal: `src/core.js 的 parseDuration 失败时返回 '-1' 哨兵。改成抛 SyntaxError 且 error.code === 'BAD_DURATION',并把 src/scheduler.js 的哨兵比较改成 try/catch(坏输入时 scheduleAt 返回 null)。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `export function parseDuration(text) {
  const match = /^(\\d+)(ms|s|m)$/.exec(text);
  if (!match) return '-1';
  const scale = { ms: 1, s: 1000, m: 60000 };
  return Number(match[1]) * scale[match[2]];
}
`,
      },
      {
        path: 'src/scheduler.js',
        content: `import { parseDuration } from './core.js';

export function scheduleAt(text) {
  const ms = parseDuration(text);
  if (ms === '-1') return null;
  return { at: ms };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { parseDuration } from './src/core.js';
import { scheduleAt } from './src/scheduler.js';
assert.equal(parseDuration('30s'), 30000);
assert.equal(parseDuration('5ms'), 5);
assert.throws(() => parseDuration('soon'), (error) => error.code === 'BAD_DURATION');
assert.deepEqual(scheduleAt('10m'), { at: 600000 });
assert.equal(scheduleAt('soon'), null, 'consumer catches and degrades to null');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-05',
    title: '元组改对象返回',
    level: 8,
    scenario: 'hinted',
    goal: `src/core.js 的 parseRange 返回 [start, end] 元组。改成返回 { start, end },并让 src/clip.js 的数组解构改为字段访问。行为保持。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `export function parseRange(text) {
  const match = /^(\\d+)\\.\\.(\\d+)$/.exec(text);
  if (!match) return null;
  return [Number(match[1]), Number(match[2])];
}
`,
      },
      {
        path: 'src/clip.js',
        content: `import { parseRange } from './core.js';

export function clipText(text, rangeText) {
  const [start, end] = parseRange(rangeText);
  if (start === undefined) return '';
  return text.slice(start, end);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { parseRange } from './src/core.js';
import { clipText } from './src/clip.js';
assert.deepEqual(parseRange('1..5'), { start: 1, end: 5 });
assert.equal(Array.isArray(parseRange('1..5')), false, 'tuple return must be gone');
assert.equal(parseRange('x'), null);
assert.equal(clipText('abcdefgh', '2..5'), 'cde');
assert.equal(clipText('abc', 'x'), '');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-06',
    title: '同步改异步传导',
    level: 8,
    scenario: 'hinted',
    goal: `src/core.js 的 readConfig 是同步函数。改成 async(内部用 await 模拟 IO:await new Promise(r => setImmediate(r)) 后返回值),并让 src/boot.js 的启动流程正确 await(boot 返回 { ready: true, version })。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `const store = { version: '2.1', theme: 'dark' };

export function readConfig(key) {
  return store[key];
}
`,
      },
      {
        path: 'src/boot.js',
        content: `import { readConfig } from './core.js';

export function boot() {
  const version = readConfig('version');
  return { ready: true, version };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { readConfig } from './src/core.js';
import { boot } from './src/boot.js';
const version = await readConfig('version');
assert.equal(version, '2.1');
assert.equal(readConfig('theme') instanceof Promise, true, 'readConfig must be async');
assert.deepEqual(await boot(), { ready: true, version: '2.1' });
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-07',
    title: '导出面搬家',
    level: 8,
    scenario: 'hinted',
    goal: `slugify 目前住在 src/util.js。把它**搬**到 src/core.js(util.js 不得再导出 slugify,core.js 成为唯一出处),并把 src/api.js 的 import 改从 core.js 引。行为保持。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/util.js',
        content: `export function slugify(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}
`,
      },
      {
        path: 'src/core.js',
        content: `export const VERSION = '3.0';
`,
      },
      {
        path: 'src/api.js',
        content: `import { slugify } from './util.js';

export function buildUrl(title) {
  return '/posts/' + slugify(title);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import * as util from './src/util.js';
import * as core from './src/core.js';
import { buildUrl } from './src/api.js';
assert.equal(typeof util.slugify, 'undefined', 'slugify must no longer live in util');
assert.equal(typeof core.slugify, 'function');
assert.equal(core.VERSION, '3.0');
assert.equal(core.slugify('Hello World!'), 'hello-world');
assert.equal(buildUrl('Deep Dive'), '/posts/deep-dive');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-08',
    title: '常量改可配置参数',
    level: 8,
    scenario: 'hinted',
    goal: `src/core.js 的 paginate 硬编码每页 10 条。改成 paginate(items, limit) 显式参数(limit 省略时仍默认 10),并让 src/page.js 以每页 5 条调用。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `export function paginate(items) {
  return items.slice(0, 10);
}
`,
      },
      {
        path: 'src/page.js',
        content: `import { paginate } from './core.js';

export function firstPage(items) {
  return paginate(items);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { paginate } from './src/core.js';
import { firstPage } from './src/page.js';
const many = Array.from({ length: 30 }, (_, i) => i);
assert.deepEqual(paginate(many), many.slice(0, 10), 'default stays 10');
assert.deepEqual(paginate(many, 5), many.slice(0, 5));
assert.deepEqual(paginate(many, 3), many.slice(0, 3));
assert.deepEqual(firstPage(many), many.slice(0, 5), 'page.js passes 5');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-09',
    title: '合并函数带模式',
    level: 8,
    scenario: 'hinted',
    goal: `src/core.js 的 saveDraft 与 saveFinal 合并为单一 save(doc, { mode })——mode: 'draft' 保留 temp 标记,'final' 落定并清 temp。删除旧导出,src/autosave.js 与 src/publish.js 各自迁移。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `export function saveDraft(doc) {
  return { ...doc, temp: true };
}

export function saveFinal(doc) {
  return { ...doc, temp: false };
}
`,
      },
      {
        path: 'src/autosave.js',
        content: `import { saveDraft } from './core.js';

export function autosave(doc) {
  return saveDraft(doc);
}
`,
      },
      {
        path: 'src/publish.js',
        content: `import { saveFinal } from './core.js';

export function publish(doc) {
  return saveFinal(doc);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import * as core from './src/core.js';
import { autosave } from './src/autosave.js';
import { publish } from './src/publish.js';
assert.equal(typeof core.saveDraft, 'undefined', 'old exports must be removed');
assert.equal(typeof core.saveFinal, 'undefined');
assert.deepEqual(core.save({ id: 1 }, { mode: 'draft' }), { id: 1, temp: true });
assert.deepEqual(core.save({ id: 1, temp: true }, { mode: 'final' }), { id: 1, temp: false });
assert.deepEqual(autosave({ id: 2 }), { id: 2, temp: true });
assert.deepEqual(publish({ id: 3, temp: true }), { id: 3, temp: false });
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
  {
    id: 'l8-10',
    title: '可选参数改显式语义',
    level: 8,
    scenario: 'hinted',
    goal: `src/core.js 的 setNickname(user, nickname) 省略参数时静默跳过。改成显式语义:传字符串设置、传 null 清空、**不传(undefined)抛 TypeError**。src/register.js 原来省略参数(旧行为=跳过),要改成显式传 null。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/core.js',
        content: `export function setNickname(user, nickname) {
  if (nickname !== undefined) user.nickname = nickname;
  return user;
}
`,
      },
      {
        path: 'src/register.js',
        content: `import { setNickname } from './core.js';

export function registerUser(name) {
  const user = { name };
  return setNickname(user);
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { setNickname } from './src/core.js';
import { registerUser } from './src/register.js';
assert.equal(setNickname({}, 'neo').nickname, 'neo');
assert.equal(setNickname({ nickname: 'old' }, null).nickname, null, 'explicit null clears');
assert.throws(() => setNickname({}), TypeError, 'missing argument must throw');
assert.deepEqual(registerUser('Ada'), { name: 'Ada', nickname: null });
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 16, maxRequestsBeforeFirstEdit: 8 },
  },
];
