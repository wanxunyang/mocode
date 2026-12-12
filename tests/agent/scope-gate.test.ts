// 范围确认闸回归:指纹稳定性 + 闸的四个判定点 + 取消/不可用不确认。
// 全局单例(sandbox root / session id / i18n)逐次 set/restore,自带临时沙箱根,
// 绝不写真实仓库 .mocode(见记忆 mocode-memory-tests-sandbox-and-dedup)。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setSandboxRoot } from '../../src/sandbox/root.js';
import { setCurrentSessionId } from '../../src/session/state.js';
import { writePlanToNotes, type PlanState } from '../../src/session/notes.js';
import { t } from '../../src/i18n/index.js';
import {
  planScopeFingerprint,
  checkScopeGate,
  recordScopeGateAnswer,
  resetScopeGate,
} from '../../src/agent/scope-gate.js';
import { renderPlanSection } from '../../src/session/notes.js';
import type { ToolOutcome } from '../../src/tools/types.js';

const isMutation = (name: string): boolean => name === 'write_file' || name === 'edit_file';

function ok(output: string): ToolOutcome {
  return { status: 'success', code: 'OK', retryable: false, output, changedFiles: [], durationMs: 0 };
}

function basePlan(): PlanState {
  return {
    title: '权限抽包',
    goal: '调用侧契约一套',
    steps: [
      { title: '包骨架', content: 'core/packages/permission-core 重建调用侧', status: 'pending' },
      { title: '服务薄壳', content: 'premium/ops/notification 改薄壳注入', status: 'pending' },
    ],
  };
}

function withSandbox(run: () => void): void {
  const root = mkdtempSync(join(tmpdir(), 'mocode-scope-gate-test-'));
  const prevRoot = setSandboxRoot(root);
  const sessionId = `scope-gate-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  setCurrentSessionId(sessionId, root);
  resetScopeGate();
  try {
    run();
  } finally {
    resetScopeGate();
    setCurrentSessionId(undefined, root);
    setSandboxRoot(prevRoot);
    rmSync(root, { recursive: true, force: true });
  }
}

test('指纹:勾选状态/进行时后缀/Progress 变化不影响指纹', () => {
  const plan = basePlan();
  const before = planScopeFingerprint(renderPlanSection(plan));
  plan.steps[0].status = 'completed';
  plan.steps[1].status = 'in_progress';
  plan.steps[1].activeForm = '正在改薄壳';
  const after = planScopeFingerprint(renderPlanSection(plan));
  assert.equal(after, before);
});

test('指纹:步骤正文/标题/Goal 变化 → 指纹变化', () => {
  const plan = basePlan();
  const before = planScopeFingerprint(renderPlanSection(plan));
  plan.steps[1].content = 'premium/ops/notification 改薄壳注入;新增版本表';
  assert.notEqual(planScopeFingerprint(renderPlanSection(plan)), before);
  const plan2 = basePlan();
  plan2.steps.push({ title: '加表', content: '新增 permission_change_versions', status: 'pending' });
  assert.notEqual(planScopeFingerprint(renderPlanSection(plan2)), before);
});

test('无活动计划 → mutation 放行(小改零摩擦)', () => {
  withSandbox(() => {
    assert.equal(checkScopeGate('write_file', isMutation), undefined);
  });
});

test('有计划未确认 → mutation denied,只读放行', () => {
  withSandbox(() => {
    writePlanToNotes(basePlan());
    const denial = checkScopeGate('write_file', isMutation);
    assert.ok(denial);
    assert.equal(denial.status, 'denied');
    assert.equal(denial.code, 'MODE_DENIED');
    assert.match(denial.output, /ask_human/);
    assert.equal(checkScopeGate('read_file', isMutation), undefined);
    assert.equal(checkScopeGate('run_command', isMutation), undefined);
  });
});

test('ask_human 已回答 → 确认当前范围,写放行;勾进度不失效', () => {
  withSandbox(() => {
    const plan = basePlan();
    writePlanToNotes(plan);
    recordScopeGateAnswer('ask_human', ok(t('askHuman.selected', { value: '确认,开始做' })));
    assert.equal(checkScopeGate('write_file', isMutation), undefined);
    // 勾掉一步(plan_update 全量替换)不得让确认失效。
    plan.steps[0].status = 'completed';
    plan.steps[1].status = 'in_progress';
    writePlanToNotes(plan);
    assert.equal(checkScopeGate('edit_file', isMutation), undefined);
  });
});

test('范围变更 → 确认失效,重新落闸;再次确认后放行', () => {
  withSandbox(() => {
    const plan = basePlan();
    writePlanToNotes(plan);
    recordScopeGateAnswer('ask_human', ok(t('askHuman.submitted', { value: 'ok' })));
    plan.steps.push({ title: '加表', content: '新增版本表与 Outbox', status: 'pending' });
    writePlanToNotes(plan);
    assert.ok(checkScopeGate('write_file', isMutation), '范围变了必须重新确认');
    recordScopeGateAnswer('ask_human', ok(t('askHuman.selected', { value: '确认' })));
    assert.equal(checkScopeGate('write_file', isMutation), undefined);
  });
});

test('用户取消 / supervised 不可用 / 非 ask_human 成功 → 不确认', () => {
  withSandbox(() => {
    writePlanToNotes(basePlan());
    recordScopeGateAnswer('ask_human', ok(t('askHuman.cancelled')));
    assert.ok(checkScopeGate('write_file', isMutation));
    recordScopeGateAnswer('ask_human', ok('ask_human is unavailable in this supervised worker: ...'));
    assert.ok(checkScopeGate('write_file', isMutation));
    recordScopeGateAnswer('read_file', ok('content'));
    assert.ok(checkScopeGate('write_file', isMutation));
  });
});

test('计划结算(## Done:)→ 无活动计划,闸自动解除', () => {
  withSandbox(() => {
    const plan = basePlan();
    writePlanToNotes(plan);
    assert.ok(checkScopeGate('write_file', isMutation));
    for (const step of plan.steps) step.status = 'completed';
    writePlanToNotes(plan);
    assert.equal(checkScopeGate('write_file', isMutation), undefined);
  });
});
