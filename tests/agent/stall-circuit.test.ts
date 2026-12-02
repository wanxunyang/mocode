/**
 * 同一无效工具调用连续出现五次才由 harness 熔断。
 *
 * 两次相同失败不足以证明模型无法恢复：参数归一化、工具侧校验和模型重试都可能先发生。
 * 但也不能一路重试到 maxSteps；只有同一工具、同一参数、同一确定性错误码在相邻模型步
 * 连续出现五次，且中间没有已提交改动，才结束本轮。
 */
import test from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTurnProgressGuard } from '../../src/agent/progress-guard.js';
import { runAgentCore, type AgentHooks } from '../../src/agent/core.js';
import { __setChatCreateImpl, type ChatMessage } from '../../src/llm/index.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';
import type { ToolOutcome } from '../../src/tools/types.js';
import '../../src/tools/builtins/index.js';

const invalidArgs: ToolOutcome = {
  status: 'error',
  code: 'INVALID_ARGUMENTS',
  retryable: false,
  output: 'must provide old_string',
  changedFiles: [],
};

test('stall: 前四次相同确定性失败不熔断，第五次才熔断', () => {
  const guard = createTurnProgressGuard();
  for (let count = 1; count <= 4; count++) {
    guard.record('plan_update', 'same-args', invalidArgs);
    assert.equal(guard.endStep(), undefined, `第 ${count} 次相同失败不应停止`);
  }
  guard.record('plan_update', 'same-args', invalidArgs);
  const stall = guard.endStep();
  assert.ok(stall, '第五次相同确定性失败才停止');
  assert.equal(stall.tool, 'plan_update');
  assert.equal(stall.code, 'INVALID_ARGUMENTS');
});

test('stall: 参数变化、错误码变化和可重试错误都不会累计到五次熔断', () => {
  const guard = createTurnProgressGuard();
  for (let count = 0; count < 4; count++) {
    guard.record('edit_file', 'hash-a', invalidArgs);
    guard.endStep();
  }
  guard.record('edit_file', 'hash-b', invalidArgs);
  assert.equal(guard.endStep(), undefined, '参数变化重新计数');
  guard.record('edit_file', 'hash-b', { ...invalidArgs, code: 'CHANGE_CONFLICT' });
  assert.equal(guard.endStep(), undefined, '错误码变化重新计数');
  const flaky: ToolOutcome = { ...invalidArgs, code: 'PROCESS_FAILED', retryable: true };
  for (let count = 0; count < 6; count++) {
    guard.record('run_command', 'same', flaky);
    assert.equal(guard.endStep(), undefined, '可重试错误不触发确定性失败熔断');
  }
});

test('stall: 同一步并发重复只算一个模型步，已提交改动重新计数', () => {
  const guard = createTurnProgressGuard();
  for (let count = 0; count < 4; count++) {
    guard.record('plan_update', 'same-args', invalidArgs);
    guard.record('plan_update', 'same-args', invalidArgs);
    assert.equal(guard.endStep(), undefined, '同一步内重复不能虚增次数');
  }
  guard.record('edit_file', 'other', {
    status: 'success',
    code: 'OK',
    retryable: false,
    output: 'updated',
    changedFiles: ['a.txt'],
    changeSet: { id: '1', changedFiles: ['a.txt'], changes: [] },
  });
  guard.endStep();
  guard.record('plan_update', 'same-args', invalidArgs);
  assert.equal(guard.endStep(), undefined, '成功改动之后重新计数');
});

test('stall: 提醒额度用尽后仍按五次阈值熔断', () => {
  const guard = createTurnProgressGuard();
  for (let round = 0; round < 9; round++) {
    guard.record('probe', 'p' + round, { status: 'error', code: 'PROCESS_FAILED', retryable: true, output: 'x' });
    guard.takeReminder();
    guard.endStep();
  }
  for (let count = 1; count <= 4; count++) {
    guard.record('edit_file', 'hash-a', invalidArgs);
    assert.equal(guard.endStep(), undefined);
  }
  guard.record('edit_file', 'hash-a', invalidArgs);
  assert.ok(guard.endStep(), '提醒次数上限不能顺带关掉熔断');
});

test('runAgentCore: 连续重复同一无效 edit_file 调用，第五次后才停止', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mocode-stall-'));
  const prevRoot = setSandboxRoot(root);
  let createCallCount = 0;
  const call = { path: 'nowhere.txt', expected_hash: 'sha256:' + 'a'.repeat(64) };

  __setChatCreateImpl(async () => {
    createCallCount++;
    return (async function* () {
      yield {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: `call-${createCallCount}`,
                  function: { name: 'edit_file', arguments: JSON.stringify(call) },
                },
              ],
            },
          },
        ],
      };
    })();
  });

  try {
    const history: ChatMessage[] = [{ role: 'system', content: 'sys' }];
    const events: string[] = [];
    const hooks: AgentHooks = {
      onToolResult: (tc, _output, _parsed, _old, _start, _hunks, outcome) =>
        events.push(`result:${tc.name}:${outcome?.code ?? 'none'}`),
      onText: (delta) => events.push(`text:${delta.slice(0, 20)}`),
    };
    const result = await runAgentCore({ history, userInput: '改一下', hooks });

    assert.equal(result.completed, false);
    assert.equal(result.terminationReason, 'stalled');
    assert.equal(createCallCount, 5, `前四次必须保留模型纠错机会，第五次才停止，实际 ${createCallCount} 次`);
    const toolMessages = history.filter((m) => m.role === 'tool');
    assert.equal(toolMessages.length, 5, '五次工具结果都必须配对回灌，history 结构不能破');
    assert.match(events.join('\n'), /result:edit_file:(INVALID_ARGUMENTS|CHANGE_CONFLICT|PERMISSION_DENIED)/);
    assert.match(result.finalText ?? '', /edit_file/);
  } finally {
    __setChatCreateImpl(null);
    setSandboxRoot(prevRoot);
    rmSync(root, { recursive: true, force: true });
  }
});
