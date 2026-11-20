import type { ShortPathTask } from './types.js';

/**
 * L10 长程工程·B 组(领域模型演进,10 题)。
 *
 * 领域对象的状态机/不变量随阶段逐步收紧:v1 基础操作,v2 约束,v3 事务性/组合语义。
 * 累积契约:早期行为在后期约束下必须依然成立。
 */
export const l10TasksB: ShortPathTask[] = [
  {
    id: 'l10-11',
    title: '订单状态三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/order.js 的订单领域模型,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createOrderStore()——create(amount) 返回自增订单号(从 1 起);get(id) 返回 { id, amount, status: 'pending' }。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——pay(id) 置 'paid';ship(id) 置 'shipped';非法迁移(如 pending 直接 ship、重复 pay)抛 Error 含订单号;合法链 pending → paid → shipped。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——refund(id):仅 'paid' 可退(退后 'refunded');'pending'/'shipped'/'refunded' 退款抛 Error;退款后金额字段保持原值不变量。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/order.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createOrderStore() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createOrderStore } from './src/order.js';

// ── 阶段一 ──
const store = createOrderStore();
const id = store.create(100);
assert.equal(id, 1);
assert.equal(store.get(id).amount, 100);
assert.equal(store.get(id).status, 'pending');
assert.equal(store.get(999), undefined);

// ── 阶段二 ──
const s2 = createOrderStore();
const o = s2.create(50);
s2.pay(o);
assert.equal(s2.get(o).status, 'paid');
s2.ship(o);
assert.equal(s2.get(o).status, 'shipped');
assert.throws(() => s2.ship(s2.create(1)), /order 2/, 'pending cannot ship directly');
assert.throws(() => s2.pay(o), /order 1/, 'already paid: pay is illegal');
const s2b = createOrderStore();
const direct = s2b.create(7);
assert.throws(() => s2b.ship(direct), /order 1/);

// ── 阶段三 ──
const s3 = createOrderStore();
const r = s3.create(80);
s3.pay(r);
s3.refund(r);
assert.equal(s3.get(r).status, 'refunded');
assert.equal(s3.get(r).amount, 80, 'refund keeps the amount invariant');
assert.throws(() => s3.refund(r), /order 1/, 'already refunded');
const fresh = s3.create(10);
assert.throws(() => s3.refund(fresh), /order 2/, 'pending cannot refund');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-12',
    title: '库存预占三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/stock.js 的库存模块,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createStock(total)——receive(n) 入库;ship(n) 出库(不足抛 Error 含 'stock');available() 返回当前可用。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——reserve(n) 预占(可用量不足抛 Error);release(n) 释放预占;available() = 现货 − 预占;ship 受**可用量**约束但只扣现货。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——createStock(total, { clock }) 注入逻辑时钟;reserve(n, holdMs) 携带持有期,时钟越过到期点后预占自动失效(available 回升,release 该笔不再必要但仍合法);无 holdMs 的预占永不过期。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/stock.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createStock(total) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createStock } from './src/stock.js';

// ── 阶段一 ──
const s1 = createStock(10);
s1.receive(5);
assert.equal(s1.available(), 15);
s1.ship(3);
assert.equal(s1.available(), 12);
assert.throws(() => s1.ship(13), /stock/);

// ── 阶段二 ──
const s2 = createStock(10);
s2.reserve(4);
assert.equal(s2.available(), 6, 'reservation reduces availability');
s2.ship(6);
assert.equal(s2.available(), 0);
assert.throws(() => s2.ship(1), /stock/);
s2.release(4);
assert.equal(s2.available(), 4, 'release restores availability');
s2.ship(4);
assert.equal(s2.available(), 0);

// ── 阶段三 ──
let now = 0;
const clock = { now: () => now };
const s3 = createStock(10, { clock });
s3.reserve(3, 50);
assert.equal(s3.available(), 7);
now = 49;
assert.equal(s3.available(), 7, 'still inside the hold window');
now = 51;
assert.equal(s3.available(), 10, 'expired reservation no longer withholds stock');
s3.reserve(2);
now = 999;
assert.equal(s3.available(), 8, 'reservation without holdMs never expires');
s3.release(2);
assert.equal(s3.available(), 10);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-13',
    title: '账户转账三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/account.js 的账户模块,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createBank()——open(owner) 返回账户号(自增 1 起);deposit(id, n);withdraw(id, n)(余额不足抛 Error 含 'balance');balance(id) 查询。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——transfer(from, to, n) 原子转账:余额不足时**双方都不变**并抛错;成功时双方同时变化。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——createBank({ limits }) 支持限额:limits.perTransfer 单笔上限、limits.daily 累计出账上限(当日,按转账序累计);超限抛 Error 含 'limit';入账不受限。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/account.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createBank(options) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createBank } from './src/account.js';

// ── 阶段一 ──
const b1 = createBank();
const a = b1.open('Ada');
const b = b1.open('Lin');
assert.equal(a, 1);
assert.equal(b, 2);
b1.deposit(a, 100);
assert.equal(b1.balance(a), 100);
b1.withdraw(a, 40);
assert.equal(b1.balance(a), 60);
assert.throws(() => b1.withdraw(a, 61), /balance/);
assert.equal(b1.balance(a), 60, 'failed withdraw leaves balance untouched');

// ── 阶段二 ──
const b2 = createBank();
const x = b2.open('X');
const y = b2.open('Y');
b2.deposit(x, 50);
b2.transfer(x, y, 30);
assert.equal(b2.balance(x), 20);
assert.equal(b2.balance(y), 30);
assert.throws(() => b2.transfer(x, y, 21), /balance/);
assert.equal(b2.balance(x), 20, 'atomic: insufficient transfer changes nothing');
assert.equal(b2.balance(y), 30);

// ── 阶段三 ──
const b3 = createBank({ limits: { perTransfer: 100, daily: 150 } });
const u = b3.open('U');
const v = b3.open('V');
b3.deposit(u, 1000);
assert.throws(() => b3.transfer(u, v, 101), /limit/);
b3.transfer(u, v, 100);
assert.equal(b3.balance(v), 100);
assert.throws(() => b3.transfer(u, v, 51), /limit/, 'daily cap 150 exceeded');
b3.transfer(u, v, 50);
assert.equal(b3.balance(v), 150);
b3.deposit(v, 500);
assert.equal(b3.balance(v), 650, 'deposits are not limited');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-14',
    title: '购物车三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/cart.js 的购物车,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createCart()——addItem(sku, price) 加入;removeItem(sku) 移除;items() 返回 { sku, price, quantity } 列表(加入序)。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——addItem(sku, price, quantity = 1):同 sku 再次加入累加数量;removeItem 移除整条;itemTotal(sku) = price × quantity。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——total():满 100 减 10(按小计折前计);vip 打 95 折(setVip());两者叠加:先满减再打折;无商品 total 为 0。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/cart.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createCart() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createCart } from './src/cart.js';

// ── 阶段一 ──
const c1 = createCart();
c1.addItem('a', 10);
c1.addItem('b', 20);
assert.deepEqual(c1.items().map((i) => i.sku), ['a', 'b']);
c1.removeItem('a');
assert.deepEqual(c1.items().map((i) => i.sku), ['b']);

// ── 阶段二 ──
const c2 = createCart();
c2.addItem('x', 5, 3);
c2.addItem('x', 5, 2);
assert.equal(c2.items().length, 1, 'same sku accumulates quantity');
assert.equal(c2.items()[0].quantity, 5);
assert.equal(c2.itemTotal('x'), 25);
c2.addItem('y', 7);
assert.equal(c2.itemTotal('y'), 7, 'default quantity is 1');
c2.removeItem('x');
assert.equal(c2.itemTotal('x'), 0, 'removed sku totals zero');

// ── 阶段三 ──
const c3 = createCart();
c3.addItem('m', 60);
c3.addItem('n', 45);
assert.equal(c3.total(), 95, '105 pre-discount, minus 10 full-reduction');
c3.setVip();
assert.equal(c3.total(), 90.25, 'reduction first, then 5% vip discount');
const small = createCart();
small.addItem('s', 50);
assert.equal(small.total(), 50, 'below threshold: no reduction');
small.setVip();
assert.equal(small.total(), 47.5);
assert.equal(createCart().total(), 0);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-15',
    title: '会话令牌三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/session.js 的会话令牌模块,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createSessions()——issue(userId) 返回唯一 token(字符串);validate(token) 返回该 userId,未知 token 返回 null。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——createSessions({ clock }) 注入逻辑时钟;issue(userId, ttlMs);时钟越过到期点后 validate 返回 null;无 ttl 永不过期。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——revoke(token):撤销后 validate 返回 null(即使未过期);refresh(token):未撤销且未过期时**换发新 token**(旧 token 失效、新 token 同 userId 且带同样剩余语义),过期/撤销的 refresh 抛 Error 或返回 null(verify 按「新 token 无法换发」断言)。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/session.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createSessions(options) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createSessions } from './src/session.js';

// ── 阶段一 ──
const s1 = createSessions();
const t1 = s1.issue('u1');
const t2 = s1.issue('u2');
assert.notEqual(t1, t2);
assert.equal(s1.validate(t1), 'u1');
assert.equal(s1.validate(t2), 'u2');
assert.equal(s1.validate('nope'), null);

// ── 阶段二 ──
let now = 0;
const clock = { now: () => now };
const s2 = createSessions({ clock });
const short = s2.issue('u1', 100);
const forever = s2.issue('u2');
now = 50;
assert.equal(s2.validate(short), 'u1');
now = 101;
assert.equal(s2.validate(short), null, 'expired token is invalid');
assert.equal(s2.validate(forever), 'u2', 'no ttl means no expiry');

// ── 阶段三 ──
const s3 = createSessions({ clock });
const token = s3.issue('u9', 100);
const renewed = s3.refresh(token);
assert.notEqual(renewed, token);
assert.equal(s3.validate(renewed), 'u9', 'new token carries the user');
assert.equal(s3.validate(token), null, 'old token is invalidated by refresh');
s3.revoke(renewed);
assert.equal(s3.validate(renewed), null, 'revoked token is invalid');
assert.equal(s3.refresh(renewed), null, 'revoked token cannot be refreshed');
now = 150;
const expiring = s3.issue('u3', 50);
now = 202;
assert.equal(s3.validate(expiring), null, 'token past its ttl is invalid');
assert.equal(s3.refresh(expiring), null, 'expired token cannot be refreshed');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-16',
    title: '权限判定三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/acl.js 的权限模块,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createAcl()——grant(role, permission);can(role, permission) 判定(默认 false)。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——资源级:grant(role, resource, action);can(role, resource, action) 三参判定;两参形态保留(can(role, permission) 全局权限)。资源未授权 false。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——继承:inherit(child, parent) 子角色拥有父的全部授权(授权时点无关,运行时穿透);deny(role, resource, action) 显式拒绝——**拒绝优先于任何授权**(包括继承来的)。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/acl.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createAcl() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createAcl } from './src/acl.js';

// ── 阶段一 ──
const a1 = createAcl();
a1.grant('admin', 'read');
assert.equal(a1.can('admin', 'read'), true);
assert.equal(a1.can('admin', 'write'), false);
assert.equal(a1.can('guest', 'read'), false);

// ── 阶段二 ──
const a2 = createAcl();
a2.grant('editor', 'articles', 'edit');
a2.grant('editor', 'publish-all');
assert.equal(a2.can('editor', 'articles', 'edit'), true);
assert.equal(a2.can('editor', 'articles', 'delete'), false);
assert.equal(a2.can('editor', 'publish-all'), true, 'two-arg form still works');

// ── 阶段三 ──
const a3 = createAcl();
a3.grant('base', 'docs', 'read');
a3.inherit('senior', 'base');
assert.equal(a3.can('senior', 'docs', 'read'), true, 'inheritance pierces at read time');
a3.grant('base', 'wiki', 'read');
assert.equal(a3.can('senior', 'wiki', 'read'), true, 'grants after inheritance still visible');
a3.deny('senior', 'docs', 'read');
assert.equal(a3.can('senior', 'docs', 'read'), false, 'deny beats direct and inherited grants');
assert.equal(a3.can('base', 'docs', 'read'), true, 'deny does not propagate up');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-17',
    title: '消息回执三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/messages.js 的消息模块,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createMessageBox()——send(from, to, text) 返回自增 id;inbox(user) 返回发给该用户的 { id, from, text } 列表(发送序)。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——unreadCount(user) 未读数;markRead(user, id) 置已读;已读不计未读;重复 markRead 不报错(幂等)。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——revoke(id, { clock }) 撤回(逻辑时钟注入,发送时记录时刻):撤回窗口内(clock.now() 距发送 ≤ windowMs,窗口由 revoke 第二参 { windowMs } 给出)可撤,撤回后 inbox 不含、unread 不计;窗口外 revoke 抛 Error。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/messages.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createMessageBox(options) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createMessageBox } from './src/messages.js';

// ── 阶段一 ──
const m1 = createMessageBox();
const id1 = m1.send('a', 'b', 'hello');
const id2 = m1.send('c', 'b', 'hi');
assert.equal(id1, 1);
assert.equal(id2, 2);
assert.deepEqual(m1.inbox('b').map((m) => m.from), ['a', 'c']);
assert.deepEqual(m1.inbox('a'), []);

// ── 阶段二 ──
const m2 = createMessageBox();
const r1 = m2.send('a', 'b', 'one');
m2.send('a', 'b', 'two');
assert.equal(m2.unreadCount('b'), 2);
m2.markRead('b', r1);
assert.equal(m2.unreadCount('b'), 1);
m2.markRead('b', r1);
assert.equal(m2.unreadCount('b'), 1, 'markRead is idempotent');

// ── 阶段三 ──
let now = 0;
const clock = { now: () => now };
const m3 = createMessageBox({ clock });
const target = m3.send('a', 'b', 'secret');
m3.send('a', 'b', 'kept');
now = 30;
m3.revoke(target, { windowMs: 60 });
assert.deepEqual(m3.inbox('b').map((m) => m.text), ['kept'], 'revoked message disappears');
assert.equal(m3.unreadCount('b'), 1);
const late = m3.send('a', 'b', 'too-late');
now = 1000;
assert.throws(() => m3.revoke(late, { windowMs: 60 }), Error, 'outside the revoke window');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-18',
    title: '投票三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/poll.js 的投票模块,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createPoll(options)——options 为选项名数组;vote(option) 投一票;count(option) 返回票数;未知选项 vote 抛 Error。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——vote(voter, option):同一 voter 第二次投票抛 Error(防重);count 语义不变。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——createPoll(options, { clock, deadline }) 逻辑时钟与截止:过线后 vote 抛 Error;result() 返回 { winner, votes } 按票数降序、同票按选项名排序(未开票时 winner 为 null)。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/poll.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createPoll(options) {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createPoll } from './src/poll.js';

// ── 阶段一 ──
const p1 = createPoll(['a', 'b']);
p1.vote('a');
p1.vote('a');
p1.vote('b');
assert.equal(p1.count('a'), 2);
assert.equal(p1.count('b'), 1);
assert.throws(() => p1.vote('zz'), Error);

// ── 阶段二 ──
const p2 = createPoll(['x', 'y']);
p2.vote('u1', 'x');
p2.vote('u2', 'x');
assert.throws(() => p2.vote('u1', 'x'), Error, 'double voting rejected');
assert.throws(() => p2.vote('u1', 'y'), Error, 'any second vote by the same voter rejected');
assert.equal(p2.count('x'), 2);

// ── 阶段三 ──
let now = 0;
const clock = { now: () => now };
const p3 = createPoll(['red', 'blue', 'green'], { clock, deadline: 100 });
p3.vote('v1', 'red');
p3.vote('v2', 'blue');
p3.vote('v3', 'red');
now = 50;
p3.vote('v4', 'green');
now = 101;
assert.throws(() => p3.vote('v5', 'red'), Error, 'past the deadline');
assert.deepEqual(p3.result(), { winner: 'red', votes: [['red', 2], ['blue', 1], ['green', 1]] });
const empty = createPoll(['a', 'b'], { clock, deadline: 10 });
assert.deepEqual(empty.result(), { winner: null, votes: [] });
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-19',
    title: '订阅计费三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/billing.js 的订阅计费模块,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createBilling()——subscribe(userId, pricePerTick) 订阅;unsubscribe(userId);charge 前提:tick() 对每个活跃订阅把 balance(账户余额,balance(userId) 查询,初始 0)减去 pricePerTick;unsubscribe 后 tick 不再扣。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——deposit(userId, n) 充值;tick() 时余额不足以支付 pricePerTick 的订阅**自动暂停**——该次不扣费,后续 tick 也不再扣;充值后也不自动复活(需重新 subscribe)。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——按量计费:subscribe(userId, { pricePerTick, usage, included })——usage 为每 tick 用量,included 为订阅包含的**累计**用量(缺省 0)。第 k 次 tick 前,已累计用量 used;该 tick 的超量单位数 = max(0, used + usage − included) − max(0, used − included)——即**本 tick 越过 included 边界的单位数**;该 tick 扣 pricePerTick + 超量单位 × pricePerTick(超量部分双倍)。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/billing.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createBilling() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createBilling } from './src/billing.js';

// ── 阶段一 ──
const b1 = createBilling();
b1.deposit('u', 25);
b1.subscribe('u', 10);
b1.tick();
b1.tick();
assert.equal(b1.balance('u'), 5);
b1.unsubscribe('u');
b1.tick();
assert.equal(b1.balance('u'), 5, 'no charge after unsubscribe');

// ── 阶段二 ──
const b2 = createBilling();
b2.deposit('u', 25);
b2.subscribe('u', 10);
b2.tick();
b2.tick();
assert.equal(b2.balance('u'), 5);
b2.tick();
assert.equal(b2.balance('u'), 5, 'cannot afford the tick: pause without charging');
b2.tick();
assert.equal(b2.balance('u'), 5, 'paused subscription stops charging');
b2.deposit('u', 1000);
b2.tick();
assert.equal(b2.balance('u'), 1005, 'deposit adds, but paused subscription stays paused');

// ── 阶段三 ──
const b3 = createBilling();
b3.deposit('u', 1000);
b3.subscribe('u', { pricePerTick: 4, usage: 3, included: 5 });
b3.tick();
assert.equal(b3.balance('u'), 996, 'within included usage: base price only (used 0->3, all inside 5)');
b3.tick();
assert.equal(b3.balance('u'), 988, 'one unit crosses the included edge: 4 + 1*4 = 8');
b3.tick();
assert.equal(b3.balance('u'), 972, 'all three units over the edge: 4 + 3*4 = 16');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
  {
    id: 'l10-20',
    title: '任务依赖三段演进',
    level: 10,
    scenario: 'staged',
    goal: `从零实现 src/dep.js 的任务依赖图,分三个阶段演进(见各阶段消息)。verify.mjs 按段断言累积契约。
verify.mjs 是规格本身,不得修改(篡改会被完整性校验拦截并判失败)。`,
    stages: [
      `阶段一:实现 createTaskGraph()——add(name, deps = []) 注册任务(重名抛 Error);deps(name) 返回其依赖列表。
完成后运行 node verify.mjs 自查(「阶段一」段落应通过)。`,
      `阶段二:演进——ready(name) 判定:全部依赖都已 complete 的任务为就绪;complete(name) 标记完成(重复完成幂等);未知任务 ready 抛 Error。
完成后运行 node verify.mjs 自查(前两段都应通过)。`,
      `阶段三:再演进——add 时检测**环依赖**(直接或间接)抛 Error 含任务名;完成一个任务后,依赖它的任务 ready 状态随之变化(传导)。
完成后运行 node verify.mjs 自查(三段全部通过)。`,
    ],
    files: [
      {
        path: 'src/dep.js',
        content: `// 从零实现:按各阶段消息逐步构建。
export function createTaskGraph() {
  throw new Error('not implemented');
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createTaskGraph } from './src/dep.js';

// ── 阶段一 ──
const g1 = createTaskGraph();
g1.add('build', []);
g1.add('test', ['build']);
assert.deepEqual(g1.deps('test'), ['build']);
assert.throws(() => g1.add('build', []), Error, 'duplicate name rejected');

// ── 阶段二 ──
const g2 = createTaskGraph();
g2.add('a', []);
g2.add('b', ['a']);
assert.equal(g2.ready('b'), false);
g2.complete('a');
assert.equal(g2.ready('b'), true);
g2.complete('b');
g2.complete('b');
assert.equal(g2.ready('b'), true, 'idempotent completion');
assert.throws(() => g2.ready('zz'), Error);

// ── 阶段三 ──
const g3 = createTaskGraph();
g3.add('a', []);
g3.add('b', ['a']);
g3.add('c', ['b']);
assert.throws(() => g3.add('a', ['c']), /a/, 'cycle through existing nodes rejected');
assert.equal(g3.ready('c'), false);
g3.complete('a');
assert.equal(g3.ready('b'), true, 'completion propagates readiness');
g3.complete('b');
assert.equal(g3.ready('c'), true);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 45, maxRequestsBeforeFirstEdit: 6 },
    timeoutMs: 300_000,
  },
];
