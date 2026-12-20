import test from 'node:test';
import assert from 'node:assert/strict';
import {
  forkFromTranscript,
  isRealUserMessage,
  truncateSessionAfterUser,
  truncateSessionAtUser,
  type RawSessionRecord,
} from '../../packages/work-app/src/truncate-session.js';

/**
 * 分叉的边界条件（truncateSessionAfterUser）是「保留到第 N 轮结束」，与回滚的
 * 「砍掉第 N 轮及之后」只差一条边界 —— 而这条边界错了不会报错，只会让新分支多带
 * 或少带一整轮对话。所以两条都钉在这里，尤其要钉住合成 user 消息不占轮次。
 */

const MESSAGES = { noHistory: 'no-history', compacted: 'compacted' };

/** 一条 [user, assistant] 的对话轮，外加可选的工具往返。 */
function turn(text: string): Array<Record<string, unknown>> {
  return [
    { role: 'user', content: text },
    { role: 'assistant', content: `answer to ${text}` },
  ];
}

function record(history: Array<Record<string, unknown>>, queryHistory: string[] = []): RawSessionRecord {
  return { history, queryHistory, firstUser: '' };
}

test('truncateSessionAfterUser：保留目标轮（含其回答），丢掉之后的轮次', () => {
  const rec = record([...turn('q1'), ...turn('q2'), ...turn('q3')], ['q1', 'q2', 'q3']);
  const result = truncateSessionAfterUser(rec, 1, MESSAGES);
  assert.equal(result.ok, true);
  // 第 0 轮与第 1 轮都在，第 2 轮整轮消失。
  assert.deepEqual(
    rec.history.map((m) => m.content),
    ['q1', 'answer to q1', 'q2', 'answer to q2'],
  );
  // queryHistory 与 user 消息一一对应，留到第 1 条（含）。
  assert.deepEqual(rec.queryHistory, ['q1', 'q2']);
});

test('truncateSessionAfterUser：最后一轮分叉 = 整段保留', () => {
  const rec = record([...turn('q1'), ...turn('q2')], ['q1', 'q2']);
  const result = truncateSessionAfterUser(rec, 1, MESSAGES);
  assert.equal(result.ok, true);
  assert.equal(rec.history.length, 4);
  assert.deepEqual(rec.queryHistory, ['q1', 'q2']);
});

test('truncateSessionAfterUser：一轮里的工具往返跟着这一轮一起保留', () => {
  const rec = record(
    [
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: '', tool_calls: [{ id: 't1', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 't1', content: 'file body' },
      { role: 'assistant', content: 'answer to q1' },
      ...turn('q2'),
    ],
    ['q1', 'q2'],
  );
  const result = truncateSessionAfterUser(rec, 0, MESSAGES);
  assert.equal(result.ok, true);
  // 整轮的四条（user / tool_call / tool / 总结）都要在，q2 那条 user 不能带过来。
  assert.equal(rec.history.length, 4);
  assert.equal(rec.history[3]!.content, 'answer to q1');
  assert.deepEqual(rec.queryHistory, ['q1']);
});

test('truncateSessionAfterUser：合成 user 消息（工具附件 / 剪枝占位）不算一轮', () => {
  const attachmentPreamble = 'The read_file tool loaded the following visual input: ';
  const rec = record(
    [
      { role: 'user', content: 'q1' },
      { role: 'user', content: [{ type: 'text', text: `${attachmentPreamble}image.png`, attachment: true }] },
      { role: 'assistant', content: 'answer to q1' },
      { role: 'user', content: '[screenshot omitted: screen · step 3]' },
      ...turn('q2'),
    ],
    ['q1', 'q2'],
  );
  const result = truncateSessionAfterUser(rec, 0, MESSAGES);
  assert.equal(result.ok, true);
  // 第 0 轮的真实边界是 q1..answer to q1；两条合成消息都属于这一轮的尾部（它们都在 q2 之前）。
  assert.equal(rec.history.length, 4);
  assert.deepEqual(rec.queryHistory, ['q1']);
});

test('truncateSessionAfterUser：越界索引报错且不改动记录', () => {
  const history = [...turn('q1')];
  const rec = record(history, ['q1']);
  for (const index of [-1, 1, 99, 0.5, Number.NaN]) {
    const result = truncateSessionAfterUser(rec, index, MESSAGES);
    assert.equal(result.ok, false, `index=${index} 应当失败`);
    assert.equal(result.message, 'compacted');
    assert.equal(rec.history.length, 2);
    assert.deepEqual(rec.queryHistory, ['q1']);
  }
});

test('truncateSessionAfterUser：history 缺失时报 noHistory', () => {
  const result = truncateSessionAfterUser({} as RawSessionRecord, 0, MESSAGES);
  assert.equal(result.ok, false);
  assert.equal(result.message, 'no-history');
});

test('两条截断互补：回滚到 N 之前 + 分叉到 N 之后 = 原会话不重不漏', () => {
  const before = record([...turn('q1'), ...turn('q2'), ...turn('q3')], ['q1', 'q2', 'q3']);
  const after = record([...turn('q1'), ...turn('q2'), ...turn('q3')], ['q1', 'q2', 'q3']);
  assert.equal(truncateSessionAtUser(before, 1, MESSAGES).ok, true);
  assert.equal(truncateSessionAfterUser(after, 1, MESSAGES).ok, true);
  // 回滚保留第 1 轮之前的 1 轮；分叉保留到第 1 轮结束的 2 轮。
  assert.deepEqual(
    before.history.map((m) => m.content),
    ['q1', 'answer to q1'],
  );
  assert.deepEqual(
    after.history.map((m) => m.content),
    ['q1', 'answer to q1', 'q2', 'answer to q2'],
  );
});
/**
 * isRealUserMessage 也是 `main.ts` 的 flattenHistory 用的那个判定 ——
 * work-app 回放磁盘历史时不排除合成 user 消息,computer 每一步的屏幕帧都会画成一个
 * 用户气泡并把对话切段(实测一轮电脑操作裂成几十段)。所以判定本身要逐形态钉住。
 */
test('isRealUserMessage：真实发言判 true', () => {
  assert.equal(isRealUserMessage({ role: 'user', content: '帮我看下这个报错' }), true);
  assert.equal(
    isRealUserMessage({
      role: 'user',
      content: [
        { type: 'text', text: '文字 + 图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } },
      ],
    }),
    true,
  );
});

test('isRealUserMessage：用户自己粘贴的纯图片消息必须保留（没有附件前言）', () => {
  assert.equal(
    isRealUserMessage({
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }],
    }),
    true,
  );
});

test('isRealUserMessage：工具附件前言（未剪枝的屏幕帧）判 false', () => {
  const preamble = 'The read_file tool loaded the following visual input: ';
  assert.equal(
    isRealUserMessage({
      role: 'user',
      content: [
        { type: 'text', text: `${preamble}computer-result.png. Analyze the attached image content directly.` },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } },
      ],
    }),
    false,
  );
});

test('isRealUserMessage：剪枝占位（含首行恢复提示后缀）判 false', () => {
  const hint = ' Call computer{screenshot} if you need the current screen.';
  // 纯字符串形态
  assert.equal(
    isRealUserMessage({ role: 'user', content: '[screenshot omitted: computer-result.png · step 54]' }),
    false,
  );
  assert.equal(
    isRealUserMessage({ role: 'user', content: `[screenshot omitted: computer-result.png · step 54]${hint}` }),
    false,
  );
  // 数组 text part 形态（pruneFrameMessage 的真实输出）
  assert.equal(
    isRealUserMessage({
      role: 'user',
      content: [{ type: 'text', text: '[screenshot omitted: computer-result.png · step 54]' }],
    }),
    false,
  );
  // 多帧合并成一段占位时是逐行排列
  assert.equal(
    isRealUserMessage({
      role: 'user',
      content: [
        {
          type: 'text',
          text: `[screenshot omitted: computer-result.png · step 54]${hint}\n[screenshot omitted: computer-zoom.png · step 54]`,
        },
      ],
    }),
    false,
  );
});

test('isRealUserMessage：只是前缀像的真实输入判 true（按整行机器格式判定）', () => {
  assert.equal(isRealUserMessage({ role: 'user', content: '[screenshot omitted: 帮我也读一下这条提示' }), true);
  assert.equal(isRealUserMessage({ role: 'user', content: '[screenshot omitted: a.png · step 三条]' }), true);
});

test('isRealUserMessage：非 user 角色一律 false', () => {
  assert.equal(isRealUserMessage({ role: 'assistant', content: '[screenshot omitted: a.png · step 1]' }), false);
  assert.equal(isRealUserMessage({ role: 'tool', content: 'ok' }), false);
});

test('未压缩：中断引导只进了恢复日志和查询，后续消息仍可编辑或回滚', () => {
  const shown = ['A', 'B', 'C'];
  const rec = record([...turn('A'), ...turn('C')], shown);
  assert.equal(truncateSessionAtUser(rec, 2, MESSAGES, shown).ok, true);
  assert.deepEqual(rec.history, turn('A'));
  assert.deepEqual(rec.queryHistory, ['A', 'B']);
  assert.equal(truncateSessionAtUser(rec, 1, MESSAGES, shown.slice(0, 2)).ok, true);
  assert.deepEqual(rec.history, turn('A'));
  assert.deepEqual(rec.queryHistory, ['A']);
});

test('重复文本导致截断位置不唯一时不改写', () => {
  const rec = record(turn('A'), ['A', 'A']);
  assert.equal(truncateSessionAtUser(rec, 1, MESSAGES, ['A', 'A']).ok, false);
  assert.deepEqual(rec.history, turn('A'));
});

test('摘要覆盖的旧轮不可回滚，仍在历史里的末轮可回滚', () => {
  const shown = ['A', 'B', 'C'];
  const rec = record(
    [{ role: 'system', content: 'system' }, { role: 'system', content: '# 会话摘要' }, ...turn('B'), ...turn('C')],
    shown,
  );
  assert.equal(truncateSessionAtUser(rec, 0, MESSAGES, shown).message, 'compacted');
  assert.equal(truncateSessionAtUser(rec, 2, MESSAGES, shown).ok, true);
  assert.deepEqual(rec.history.slice(2), turn('B'));
});

test('分支：更早轮次已压缩，仍能保留指定回答并排除下一轮', () => {
  const shown = ['旧轮', '目标', '下一轮'];
  const rec = record([...turn('目标'), ...turn('下一轮')], shown);
  assert.equal(truncateSessionAfterUser(rec, 1, MESSAGES, shown).ok, true);
  assert.deepEqual(rec.history, turn('目标'));
  assert.deepEqual(rec.queryHistory, ['旧轮', '目标']);
});

test('压缩前后重复输入：编辑、回滚、重生成与分支定位同一轮，分支再操作保持查询偏移', () => {
  const shown = ['继续', '继续', '继续'];
  const base = () =>
    record(
      [
        { role: 'system', content: 'system' },
        { role: 'system', content: '# 会话摘要' },
        ...turn('继续'),
        ...turn('继续'),
      ],
      shown,
    );
  const rec = base();
  assert.equal(truncateSessionAtUser(rec, 1, MESSAGES, shown).ok, true);
  assert.equal(rec.history.length, 2);
  assert.deepEqual(rec.queryHistory, ['继续']);
  const branch = base();
  assert.equal(truncateSessionAfterUser(branch, 1, MESSAGES, shown).ok, true);
  assert.equal(branch.history.length, 4);
  assert.deepEqual(branch.queryHistory, ['继续', '继续']);
  assert.equal(truncateSessionAtUser(branch, 0, MESSAGES, ['继续']).ok, true);
  assert.deepEqual(branch.queryHistory, ['继续']);
});

test('分支：运行中后续输入不同步也能保留原始回答', () => {
  const rec = record(turn('目标'), ['目标', '3000']);
  assert.equal(
    forkFromTranscript(rec, 0, MESSAGES, [
      { kind: 'user', text: '目标' },
      { kind: 'text', text: 'answer to 目标' },
      { kind: 'user', text: '300' },
    ]).ok,
    true,
  );
  assert.deepEqual(rec.history, turn('目标'));
  assert.deepEqual(rec.queryHistory, ['目标']);
});

test('分支：压缩覆盖的重复提问从日志恢复，不带入之后的摘要和回答', () => {
  const system = { role: 'system', content: 'system' };
  const rec = record([system, { role: 'system', content: '# 会话摘要' }, ...turn('继续')], ['继续', '继续']);
  const user = { kind: 'user', text: '继续' } as const;
  assert.equal(forkFromTranscript(rec, 0, MESSAGES, [user, user]).ok, false);
  assert.equal(forkFromTranscript(rec, 0, MESSAGES, [user, { kind: 'text', text: '原回答' }, user]).ok, true);
  assert.deepEqual(rec.history, [system, { role: 'user', content: '继续' }, { role: 'assistant', content: '原回答' }]);
  assert.deepEqual(rec.queryHistory, ['继续']);
});
