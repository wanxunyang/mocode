/**
 * push-time 压缩(C)的单元测试。
 *
 * 核心不变量:
 *  - 未列入可重取集合的工具、开关关闭时,行为必须与改造前逐字节一致(只做 hard cap);
 *  - 节省不足 15% 时保留原文,避免为几个字符引入与 TUI 不一致的格式;
 *  - 返回值永不超过该工具的 history 上限(内部 cap 兜底)。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { optimizeForPush, PUSH_OPTIMIZE_MIN_SAVING } from '../../src/context/push-optimize.js';
import { capToolResultForHistory } from '../../src/session/compact.js';
import { MAX_COMMAND_HISTORY_RESULT } from '../../src/tools/constants.js';

/** 40 行完全相同的输出:encoder 会折叠成 `[×N]`,压缩幅度远超阈值。 */
function repetitiveOutput(): string {
  return Array.from({ length: 40 }, () => 'same line repeated by a noisy build tool').join('\n');
}

test('optimizeForPush 压缩可重取工具的重复输出', () => {
  const output = repetitiveOutput();
  const base = capToolResultForHistory('run_command', output);
  const encoded = optimizeForPush('run_command', output, '{"command":"npm run build"}', true);
  assert.ok(encoded.length < base.length, '应比只做 cap 更短');
  assert.ok(
    encoded.length <= base.length * (1 - PUSH_OPTIMIZE_MIN_SAVING),
    `压缩幅度应达到 ${PUSH_OPTIMIZE_MIN_SAVING}`,
  );
  assert.match(encoded, /\[×\d+\]/, '重复行应被折叠');
});

test('optimizeForPush 对 read_file 等不可重取工具不做压缩', () => {
  const output = repetitiveOutput();
  const args = '{"path":"src/a.ts"}';
  assert.equal(optimizeForPush('read_file', output, args, true), capToolResultForHistory('read_file', output));
  assert.equal(optimizeForPush('edit_file', output, args, true), capToolResultForHistory('edit_file', output));
});

test('optimizeForPush 在开关关闭时退回只做 hard cap', () => {
  const output = repetitiveOutput();
  assert.equal(
    optimizeForPush('run_command', output, '{"command":"npm test"}', false),
    capToolResultForHistory('run_command', output),
  );
});

test('optimizeForPush 节省不足阈值时保留原文', () => {
  // 十几行互不相同的普通输出:结构化识别无收益,必须原样保留。
  const output = Array.from({ length: 12 }, (_, i) => `unique line number ${i} with content ${i * 7}`).join('\n');
  assert.equal(
    optimizeForPush('run_command', output, '{"command":"echo"}', true),
    capToolResultForHistory('run_command', output),
  );
});

test('optimizeForPush 的返回值不超过单条 history 上限', () => {
  const huge = Array.from({ length: 4000 }, (_, i) => `build step ${i} finished with a long trailing message`).join(
    '\n',
  );
  const encoded = optimizeForPush('run_command', huge, '{"command":"npm run build"}', true);
  const capped = capToolResultForHistory('run_command', huge);
  assert.ok(encoded.length <= MAX_COMMAND_HISTORY_RESULT);
  assert.ok(encoded.length <= capped.length);
});

test('optimizeForPush 空输出不炸且原样返回', () => {
  assert.equal(optimizeForPush('run_command', '', '', true), '');
});
