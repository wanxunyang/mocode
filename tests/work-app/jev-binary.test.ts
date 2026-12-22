import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jevDecision, jevInput } from '../../packages/work-app/src/voice/intent.js';

test('Jev voices5 binary labels reject legacy or malformed decisions', () => {
  assert.equal(jevDecision(0), 'EXECUTE');
  assert.equal(jevDecision(1), 'IGNORE');
  for (const label of [2, null, '0', false, NaN, undefined]) assert.throws(() => jevDecision(label));
});

test('Jev v3-no-state projects at most three turns and preserves question order', () => {
  assert.throws(() => jevInput('  '));
  assert.deepEqual(jevInput('打开画图'), { 最新话语: '打开画图' });
  const input = jevInput('蓝色', {
    taskId: 'abc',
    taskState: 'running',
    currentAction: 'UI state',
    currentGoal: '画图',
    recentAcceptedMessages: [],
    history: [{ user: '旧' }, { user: '打开画图', assistant: '已打开' }, { user: '画车' }, { user: '换色' }],
    pendingQuestion: '颜色？',
    pendingOptions: ['红', '蓝'],
  });
  assert.equal(
    JSON.stringify(input),
    '{"任务摘要":"画图","历史":[{"用户":"打开画图","助手":"已打开"},{"用户":"画车"},{"用户":"换色"}],"待答问题":{"问题":"颜色？","选项":["红","蓝"]},"最新话语":"蓝色"}',
  );
});
