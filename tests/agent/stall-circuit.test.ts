/**
 * 同一无效工具调用重复执行必须由 harness 熔断。
 *
 * 背景:真实会话里模型连续 5~10 步发出完全相同的 edit_file 参数(只有 path +
 * expected_hash,没有任何替换内容),工具每次都回「必须提供 old_string…」并明确写
 * "Do not retry these arguments",但 harness 只发软提醒、提醒额度用尽后连记录都停,
 * 于是一路重试到步数上限。模型行为不可控,能控制的只有 harness 的收口。
 *
 * 熔断判据(刻意收得很窄):
 * - 失败必须是确定性的(retryable=false 且错误码属于参数/冲突类)——同样参数重发一次
 *   不可能变成成功;网络错、进程失败这类可重试错误不触发。
 * - 必须在**相邻两个模型步**各出现一次;同一步内并发发两次不算(模型还没看到结果)。
 * - 中间有任何已提交改动(changeSet/changedFiles)就视为状态变化,重新计数。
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

test('stall: 相邻两步发出同一确定性失败才熔断,同步重复不算', () => {
  const guard = createTurnProgressGuard();
  // 同一步内并发发两次同样的无效调用:模型还没看到任何结果,不能算知错犯错。
  guard.record('edit_file', 'hash-a', invalidArgs);
  guard.record('edit_file', 'hash-a', invalidArgs);
  assert.equal(guard.endStep(), undefined, '同一步内的重复不应熔断');

  // 第二步仍然是同一参数、同一错误码 → 熔断。
  guard.record('edit_file', 'hash-a', invalidArgs);
  const stall = guard.endStep();
  assert.ok(stall, '相邻两步重复同一确定性失败必须熔断');
  assert.equal(stall.tool, 'edit_file');
  assert.equal(stall.code, 'INVALID_ARGUMENTS');
});

test('stall: 参数变了、错误码变了、或可重试错误都不熔断', () => {
  const guard = createTurnProgressGuard();
  guard.record('edit_file', 'hash-a', invalidArgs);
  guard.endStep();
  // 参数不同(模型确实换了做法):不熔断。
  guard.record('edit_file', 'hash-b', invalidArgs);
  assert.equal(guard.endStep(), undefined);

  // 可重试错误(网络/进程)即使参数完全相同也不熔断。
  const flaky: ToolOutcome = { ...invalidArgs, code: 'PROCESS_FAILED', retryable: true };
  guard.record('run_command', 'same', flaky);
  guard.endStep();
  guard.record('run_command', 'same', flaky);
  assert.equal(guard.endStep(), undefined);
});

test('stall: 中间提交过改动则重新计数', () => {
  const guard = createTurnProgressGuard();
  guard.record('edit_file', 'hash-a', invalidArgs);
  guard.endStep();
  guard.record('edit_file', 'hash-b', {
    status: 'success',
    code: 'OK',
    retryable: false,
    output: 'updated',
    changedFiles: ['a.txt'],
    changeSet: { id: '1', changedFiles: ['a.txt'], changes: [] },
  });
  guard.endStep();
  // 再出现同一无效调用:与上一步不同,不熔断;但要重新开始计数。
  guard.record('edit_file', 'hash-a', invalidArgs);
  assert.equal(guard.endStep(), undefined);
  guard.record('edit_file', 'hash-a', invalidArgs);
  assert.ok(guard.endStep());
});

test('stall: 提醒额度用尽后仍然继续判定熔断', () => {
  const guard = createTurnProgressGuard();
  // 先用 9 个只读失败批把 3 次重复提醒额度耗尽(每 3 批触发一次)。
  for (let round = 0; round < 9; round++) {
    guard.record('probe', 'p' + round, { status: 'error', code: 'PROCESS_FAILED', retryable: true, output: 'x' });
    guard.takeReminder();
    guard.endStep();
  }
  guard.record('edit_file', 'hash-a', invalidArgs);
  guard.endStep();
  guard.record('edit_file', 'hash-a', invalidArgs);
  assert.ok(guard.endStep(), '提醒次数上限不能顺带关掉熔断');
});

test('runAgentCore: 连续重复同一无效 edit_file 调用,第二次后强制停止', async () => {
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
    assert.equal(createCallCount, 2, `第二次相同失败后不得再请求模型,实际 ${createCallCount} 次`);
    // 两次调用的 tool 结果都必须已配对回灌,history 结构不能破。
    const toolMessages = history.filter((m) => m.role === 'tool');
    assert.equal(toolMessages.length, 2);
    // 具体错误码不是本条契约的重点(共享测试进程里权限授予是全局状态,edit_file 可能被判
    // PERMISSION_DENIED),关键是不论哪种确定性失败,都必须只发两次请求就收口。
    assert.match(events.join('\n'), /result:edit_file:(INVALID_ARGUMENTS|CHANGE_CONFLICT|PERMISSION_DENIED)/);
    // 结束原因是 harness 给的可见文案(语言取决于 locale),至少要点出是哪个工具。
    assert.match(result.finalText ?? '', /edit_file/);
  } finally {
    __setChatCreateImpl(null);
    setSandboxRoot(prevRoot);
    rmSync(root, { recursive: true, force: true });
  }
});
