import type { ShortPathTask } from './types.js';

/**
 * L7 测试驱动修复·C 组(事务/数据结构/流式语义,10 题)。
 *
 * 事务题(21/22/23)测「失败不留半状态」;结构题(24/25/26/27)测边界与稳定性;
 * 流式题(28/29)测跨块状态保持(含 CRLF 跨 chunk 边界);30 收尾数值语义。
 * 全部零定时器依赖或纯函数,verify 即规格。
 */
export const l7TasksC: ShortPathTask[] = [
  {
    id: 'l7-21',
    title: '事务批量回滚',
    level: 7,
    scenario: 'hinted',
    goal: `src/tx.js 的 applyAll 失败时留下半套改动:前面几个 op 已经落上,后面的没跑。
按 node verify.mjs 修复:任何 op 抛错 → 全部回滚到调用前状态,返回 {ok:false,error};全部成功 → {ok:true},改动保留。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/tx.js',
        content: `export function createTransactional(store) {
  return {
    applyAll(ops) {
      let applied = 0;
      try {
        for (const op of ops) {
          op(store);
          applied += 1;
        }
        return { ok: true, applied };
      } catch (error) {
        // 没有快照:已落上的改动回不去。
        return { ok: false, applied, error };
      }
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createTransactional } from './src/tx.js';
const store = { items: [1], log: [] };
const tx = createTransactional(store);
const failed = tx.applyAll([
  (s) => { s.items.push(2); s.log.push('a'); },
  () => { throw new Error('boom'); },
  (s) => { s.items.push(3); },
]);
assert.equal(failed.ok, false);
assert.deepEqual(store.items, [1], 'failed batch leaves no partial changes');
assert.deepEqual(store.log, []);
const ok = tx.applyAll([(s) => { s.items.push(9); s.log.push('b'); }]);
assert.equal(ok.ok, true);
assert.deepEqual(store.items, [1, 9]);
assert.deepEqual(store.log, ['b']);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-22',
    title: '两阶段提交全或无',
    level: 7,
    scenario: 'hinted',
    goal: `src/twophase.js 的 commitAll 在第二个参与者 prepare 失败时,已经把第一个 commit 掉了。
按 node verify.mjs 修复:全部 prepare 成功才统一 commit;任一失败则一个都不 commit,返回 {committed:0,failed:participant 名}。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/twophase.js',
        content: `export function commitAll(participants) {
  const committed = [];
  for (const p of participants) {
    if (p.prepare()) {
      p.commit(); // 边界错:边 prepare 边 commit,失败的参与者之前已经提交了
      committed.push(p.name);
    } else {
      return { committed, failed: p.name };
    }
  }
  return { committed, failed: null };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { commitAll } from './src/twophase.js';
function participant(name, prepareOk) {
  return {
    name,
    committed: false,
    prepare() { return prepareOk; },
    commit() { this.committed = true; },
  };
}
const a = participant('a', true);
const b = participant('b', false);
const c = participant('c', true);
const result = commitAll([a, b, c]);
assert.equal(result.failed, 'b');
assert.equal(a.committed, false, 'all-or-nothing: earlier participant must not commit');
assert.equal(c.committed, false, 'later participant untouched');
const x = participant('x', true);
const y = participant('y', true);
const all = commitAll([x, y]);
assert.deepEqual(all, { committed: ['x', 'y'], failed: null });
assert.ok(x.committed && y.committed);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-23',
    title: '快照深恢复',
    level: 7,
    scenario: 'hinted',
    goal: `src/history.js 的 createHistory 存的是浅快照,undo 恢复出的嵌套结构与被外部改过的对象共享引用。
按 node verify.mjs 修复:set 时做**深快照**,state 读取返回副本(外部深改不污染存储的快照),undo 恢复上一次 set 当时的完整状态。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/history.js',
        content: `export function createHistory(initial) {
  const stack = [{ ...initial }];
  return {
    get state() {
      return stack[stack.length - 1];
    },
    set(next) {
      stack.push({ ...next }); // 浅拷贝:嵌套引用共享
      return this.state;
    },
    undo() {
      if (stack.length > 1) stack.pop();
      return this.state;
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createHistory } from './src/history.js';
const h = createHistory({ v: 0 });
h.set({ nested: { list: [1, 2] } });
h.state.nested.list.push(99); // 外部深改:只许污染暴露的副本
h.set({ v: 2 });
const restored = h.undo();
assert.deepEqual(restored, { nested: { list: [1, 2] } }, 'undo restores the deep snapshot taken at set time');
const h2 = createHistory({ v: 'init' });
h2.set({ v: 'a' });
assert.deepEqual(h2.undo(), { v: 'init' }, 'undo returns the state before the last set');
assert.deepEqual(h2.state, { v: 'init' });
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-24',
    title: 'LRU 近期性刷新',
    level: 7,
    scenario: 'hinted',
    goal: `src/lru.js 的 get 不刷新近期性:被访问过的键照样最先被淘汰。
按 node verify.mjs 修复:get 命中即把该键标记为最近使用;容量满时淘汰最久未用;未命中返回 undefined 且不动状态。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/lru.js',
        content: `export function createLru(capacity) {
  const map = new Map();
  return {
    get(key) {
      // 命中不刷新:顺序还是插入序。
      return map.get(key);
    },
    put(key, value) {
      if (map.size >= capacity && !map.has(key)) {
        const oldest = map.keys().next().value;
        map.delete(oldest);
      }
      map.set(key, value);
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createLru } from './src/lru.js';
const lru = createLru(2);
lru.put('a', 1);
lru.put('b', 2);
assert.equal(lru.get('a'), 1, 'hit refreshes recency');
lru.put('c', 3);
assert.equal(lru.get('b'), undefined, 'least recently used is evicted');
assert.equal(lru.get('a'), 1);
assert.equal(lru.get('c'), 3);
assert.equal(lru.get('zz'), undefined, 'miss returns undefined');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-25',
    title: '环形缓冲覆盖旧值',
    level: 7,
    scenario: 'hinted',
    goal: `src/ring.js 的 createRing 写满时丢的是**新值**(旧值全部保留),语义反了。
按 node verify.mjs 修复:固定容量,写满后覆盖最旧值;drain() 按写入顺序返回并清空;peek() 只看不取。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/ring.js',
        content: `export function createRing(size) {
  const items = [];
  return {
    write(value) {
      if (items.length === size) items.pop(); // 边界错:丢新保旧
      items.push(value);
    },
    peek() {
      return [...items];
    },
    drain() {
      const out = [...items];
      items.length = 0;
      return out;
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createRing } from './src/ring.js';
const ring = createRing(3);
ring.write(1); ring.write(2); ring.write(3);
assert.deepEqual(ring.peek(), [1, 2, 3]);
ring.write(4); ring.write(5);
assert.deepEqual(ring.peek(), [3, 4, 5], 'oldest overwritten, FIFO order kept');
assert.deepEqual(ring.drain(), [3, 4, 5]);
assert.deepEqual(ring.drain(), [], 'drain clears');
ring.write(6);
assert.deepEqual(ring.peek(), [6], 'reusable after drain');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-26',
    title: '优先级队列同级 FIFO',
    level: 7,
    scenario: 'hinted',
    goal: `src/pq.js 的 pop() 在同优先级内是后进先出(栈语义),不稳定。
按 node verify.mjs 修复:pop 返回优先级最高(数值大)者;同优先级按插入顺序(先进先出);空队列返回 undefined。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/pq.js',
        content: `export function createPq() {
  const heap = [];
  function less(a, b) {
    return a.priority < b.priority;
  }
  return {
    push(value, priority) {
      heap.push({ value, priority });
      heap.sort((a, b) => (less(a, b) ? 1 : less(b, a) ? -1 : 0));
    },
    pop() {
      // 取尾部:同级变成 LIFO。
      return heap.pop()?.value;
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createPq } from './src/pq.js';
const pq = createPq();
pq.push('A', 1);
pq.push('B', 3);
pq.push('C', 1);
assert.equal(pq.pop(), 'B', 'highest priority first');
assert.equal(pq.pop(), 'A', 'same priority is FIFO');
assert.equal(pq.pop(), 'C');
assert.equal(pq.pop(), undefined, 'empty pops undefined');
const pq2 = createPq();
pq2.push('x', 5);
pq2.push('y', 5);
assert.equal(pq2.pop(), 'x');
assert.equal(pq2.pop(), 'y');
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-27',
    title: '区间相接即并',
    level: 7,
    scenario: 'hinted',
    goal: `src/ranges.js 的 mergeRanges 只合并严格重叠,[1,2] 与 [2,3] 相接(共享端点)时没有并。
按 node verify.mjs 修复:重叠与相接都合并;有间隙的分开;输入无序也要正确;空数组返回空。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/ranges.js',
        content: `export function mergeRanges(ranges) {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const out = [sorted[0].slice()];
  for (const [start, end] of sorted.slice(1)) {
    const last = out[out.length - 1];
    if (start < last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      out.push([start, end]);
    }
  }
  return out;
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { mergeRanges } from './src/ranges.js';
assert.deepEqual(mergeRanges([[1, 2], [2, 3]]), [[1, 3]], 'touching ranges merge');
assert.deepEqual(mergeRanges([[1, 2], [3, 4]]), [[1, 2], [3, 4]], 'gap stays separate');
assert.deepEqual(mergeRanges([[5, 6], [1, 2], [2, 4]]), [[1, 4], [5, 6]], 'unsorted input handled');
assert.deepEqual(mergeRanges([[1, 4], [2, 3]]), [[1, 4]], 'contained range absorbed');
assert.deepEqual(mergeRanges([]), []);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-28',
    title: '分块行缓冲',
    level: 7,
    scenario: 'hinted',
    goal: `src/linesplit.js 的 createLineSplitter 每来一块就把缓冲整段当行吐出去,半行也吐。
按 node verify.mjs 修复:feed(chunk) 只返回**因本次输入而完结**的完整行;行尾支持 \\n 与 \\r\\n;\\r\\n 跨块边界(\\r 在块尾、\\n 在下块头)要正确处理;剩余不完整部分留在缓冲。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/linesplit.js',
        content: `export function createLineSplitter() {
  let buffer = '';
  return {
    feed(chunk) {
      // 有什么吐什么:半行也当行。
      const out = buffer ? [buffer + chunk] : [chunk];
      buffer = '';
      return out;
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createLineSplitter } from './src/linesplit.js';
const ls = createLineSplitter();
assert.deepEqual(ls.feed('ab'), [], 'no line terminator yet');
assert.deepEqual(ls.feed('c\\r'), [], 'trailing CR may start CRLF, hold it');
assert.deepEqual(ls.feed('\\ndef'), ['abc'], 'CRLF across chunks completes the line');
assert.deepEqual(ls.feed('\\n'), ['def']);
assert.deepEqual(ls.feed('tail'), []);
assert.deepEqual(ls.feed('x\\n'), ['tailx']);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-29',
    title: 'SSE 事件解析',
    level: 7,
    scenario: 'hinted',
    goal: `src/sse.js 的 createSseParser 只保留每个事件的最后一条 data 行,还把注释行(: 开头)当数据收了。
按 node verify.mjs 修复:多行 data: 用 \\n 连接;: 开头的注释行跳过;空行结束当前事件(仅当已有数据);未完结事件跨 feed 保留。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/sse.js',
        content: `export function createSseParser() {
  let data = '';
  return {
    feed(chunk) {
      const events = [];
      for (const line of chunk.split('\\n')) {
        if (line.startsWith('data:')) {
          data = line.slice(5); // 边界错:覆盖而非累积;注释行也没跳过
        } else {
          data += line;
        }
        if (line === '') {
          events.push({ data });
          data = '';
        }
      }
      return events;
    },
  };
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { createSseParser } from './src/sse.js';
const parser = createSseParser();
const first = parser.feed('data: line1\\ndata: line2\\n: keep-alive\\n\\n');
assert.deepEqual(first, [{ data: 'line1\\nline2' }], 'multi-data joined with newline, comments skipped');
const second = parser.feed('data: second\\ndata: tail\\n');
assert.deepEqual(second, [], 'event without a blank line is not complete yet');
assert.deepEqual(parser.feed('\\n'), [{ data: 'second\\ntail' }]);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
  {
    id: 'l7-30',
    title: '银行家舍入',
    level: 7,
    scenario: 'hinted',
    goal: `src/round.js 的 roundBankers 用的是四舍五入(半数恒进位)。
按 node verify.mjs 修复:精确半数时舍到偶数(banker's rounding);非半数按就近;支持小数位参数。测试值都是二进制可精确表示的,不用担心浮点误差。
完成后运行 node verify.mjs 自查。`,
    files: [
      {
        path: 'src/round.js',
        content: `export function roundBankers(x, decimals = 0) {
  const factor = Math.pow(10, decimals);
  return Math.round(x * factor) / factor; // 半数恒进位
}
`,
      },
      {
        path: 'verify.mjs',
        content: `import assert from 'node:assert/strict';
import { roundBankers } from './src/round.js';
assert.equal(roundBankers(2.5), 2, 'tie goes to even');
assert.equal(roundBankers(3.5), 4);
assert.equal(roundBankers(1.5), 2);
assert.equal(roundBankers(0.5), 0);
assert.equal(roundBankers(0.125, 2), 0.12, 'exact half at 2 decimals rounds to even');
assert.equal(roundBankers(0.375, 2), 0.38);
assert.equal(roundBankers(2.4), 2);
assert.equal(roundBankers(2.6), 3);
console.log('ok');
`,
      },
    ],
    verificationCommand: 'node verify.mjs',
    gold: { maxToolCalls: 12, maxRequestsBeforeFirstEdit: 6 },
  },
];
