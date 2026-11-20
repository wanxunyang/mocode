/**
 * 能力声明表的结构审计。
 *
 * 背景:AGENTS.md 里「capabilities 必须声明(必填)」这条约定,以前唯一的执行者是
 * **运行时保守降级**——工具漏声明 → capabilityOf 返回 unknown/serial,不报错也不失败,
 * 只是悄悄变慢、悄悄串行。同样的漏法在 2026-11 之前还表现为「工具在数组里有一行、
 * 在能力表里没有」:两份手写清单靠人同步,漂移不可见。
 *
 * 现在键类型是 `keyof typeof BUILTIN_TOOLS`(见 src/tools/builtins/index.ts),
 * 漏声明/多声明都是**编译错误**。这个测试只兜运行期那层,防止有人把索引表改回松散类型:
 * 表、能力表、builtinTools 三者必须一一对应。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_TOOLS, CAPABILITIES, builtinTools } from '../../src/tools/builtins/index.js';

test('BUILTIN_TOOLS / CAPABILITIES / builtinTools 三者一一对应', () => {
  const names = Object.keys(BUILTIN_TOOLS);
  assert.ok(names.length > 0, '内置工具表不能为空');
  assert.deepEqual(
    Object.keys(CAPABILITIES).sort(),
    [...names].sort(),
    '能力表的键集合必须与工具表完全一致(漏声明 = 运行时静默降级,不允许)',
  );
  assert.deepEqual(
    builtinTools.map((t) => t.name),
    names,
    'builtinTools 必须按 BUILTIN_TOOLS 的插入顺序生成(顺序即注册顺序)',
  );
  for (const name of names) {
    const tool = builtinTools.find((t) => t.name === name);
    assert.ok(tool, `${name} 必须出现在 builtinTools 里`);
    assert.equal(tool.capabilities, CAPABILITIES[name as keyof typeof CAPABILITIES], `${name} 的能力必须来自同一张表`);
  }
});

test('每个工具都能用空参数解析出资源键(资源函数不得抛错)', () => {
  for (const [name, caps] of Object.entries(CAPABILITIES)) {
    if (!caps.resources) continue;
    const keys = caps.resources({});
    assert.ok(Array.isArray(keys), `${name}.resources({}) 必须返回数组`);
    for (const key of keys) {
      assert.equal(typeof key, 'string', `${name}.resources({}) 的元素必须是字符串`);
      assert.ok(key.length > 0, `${name}.resources({}) 不得返回空资源键`);
    }
  }
});

test('effect=write 的工具必须声明资源锁或显式委派(写而不持锁 = 并发互相踩)', () => {
  for (const [name, caps] of Object.entries(CAPABILITIES)) {
    if (caps.effect !== 'write') continue;
    assert.ok(
      caps.resources !== undefined || caps.delegatesResourceLocks === true,
      `${name} 是写工具,必须声明 resources 或 delegatesResourceLocks`,
    );
  }
});

test('effect / concurrency 取值在枚举内(防止手改出拼写错误)', () => {
  const effects = new Set(['read', 'write', 'process', 'network', 'unknown']);
  const concurrencies = new Set(['parallel', 'serial', 'resource-locked']);
  for (const [name, caps] of Object.entries(CAPABILITIES)) {
    assert.ok(effects.has(caps.effect), `${name}.effect 非法: ${caps.effect}`);
    assert.ok(concurrencies.has(caps.concurrency), `${name}.concurrency 非法: ${caps.concurrency}`);
  }
});
