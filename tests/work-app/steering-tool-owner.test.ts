import test from 'node:test';
import assert from 'node:assert/strict';
import { ToolTurnOwner } from '../../packages/work-app/src/renderer/tool-turn-owner.js';

test('延迟的 tool_output 在引导窗口关闭后仍归属旧轮', () => {
  const owner = new ToolTurnOwner<string>();
  // tool_started 在引导打断窗口内到达：落点定格为旧轮。
  owner.remember('tool-1', 'old-agent-turn');
  // 节流重绘时 steerSink 已被 status:thinking 清空，此时不能再读当前轮。
  assert.equal(owner.for('tool-1'), 'old-agent-turn');
});

test('同一工具后续事件不会把落点改成引导后的新轮', () => {
  const owner = new ToolTurnOwner<string>();

  owner.remember('tool-1', 'old-agent-turn');
  owner.remember('tool-1', 'steering-agent-turn');

  assert.equal(owner.for('tool-1'), 'old-agent-turn');
});

test('forget / clear 让已废弃的工具不再复用旧落点', () => {
  const owner = new ToolTurnOwner<string>();

  owner.remember('tool-1', 'old-agent-turn');
  owner.forget('tool-1');
  assert.equal(owner.for('tool-1'), undefined);

  owner.remember('tool-1', 'old-agent-turn');
  owner.clear();
  assert.equal(owner.for('tool-1'), undefined);
});
