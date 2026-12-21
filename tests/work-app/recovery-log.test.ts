import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compactRecoveryLog,
  compactRecoveryLogs,
  deleteRecoveryLog,
  readRecovery,
  readRecoveryAsync,
  recoveryLog,
} from '../../packages/work-app/src/recovery-log.js';
import {
  compactedHistorySummary,
  seedBranchRecovery,
  transcriptSource,
} from '../../packages/work-app/src/transcript-view.js';

test('分支首发和重新打开都保留分叉前的多轮对话', () =>
  withRoot(async (root) => {
    const history = [
      { role: 'user', text: '一' },
      { role: 'assistant', text: '答一' },
      { role: 'user', text: '二' },
      { role: 'tool', name: 'read_file', text: '结果' },
      { role: 'assistant', text: '答二' },
    ] as const;
    const log = recoveryLog(root, 'branch');
    seedBranchRecovery(log, history);
    const initial = await readRecoveryAsync(root, 'branch');
    const live = { running: true, items: [...(initial?.items ?? []), { kind: 'user' as const, text: '三' }] };
    assert.equal(transcriptSource(live, initial, history), 'live');
    assert.deepEqual(
      live.items.map((i) => (i.kind === 'tool' ? i.output : 'text' in i ? i.text : '')),
      ['一', '答一', '二', '结果', '答二', '三'],
    );
    log.user('三');
    log.event(event('text_delta', { text: '答三' }));
    log.close();
    const reopened = await readRecoveryAsync(root, 'branch');
    assert.deepEqual(reopened?.items, [...live.items, { kind: 'text', text: '答三' }]);
  }));

/** 临时 root：同步 / 异步回调都支持（瘦身那几条要走 await）。 */
async function withRoot(run: (root: string) => void | Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mocode-desktop-recovery-'));
  try {
    await run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const event = (name: string, payload: Record<string, unknown> = {}) => ({ type: 'event', event: name, payload });

test('压缩后的模型历史不遮住桌面正文，旧快照也不会覆盖更新的实时输入', () =>
  withRoot(async (root) => {
    const log = recoveryLog(root, 'compacted-task');
    log.user('第一轮');
    log.event(event('text_delta', { text: '旧回复原文' }));
    log.event(event('context_compacted', { summarized: true }));
    log.user('第二轮');
    log.event(event('text_delta', { text: '最近回复原文' }));
    const recovery = await readRecoveryAsync(root, 'compacted-task');
    assert.ok(recovery);

    const summary = compactedHistorySummary({ role: 'system', content: '# 会话摘要\n较早的进度' }, 1);
    assert.deepEqual(summary, { role: 'summary', text: '较早的进度' });
    assert.equal(compactedHistorySummary({ role: 'system', content: '# 会话摘要\n系统提示' }, 0), undefined);
    assert.equal(compactedHistorySummary({ role: 'system', content: '# 会话摘要设置' }, 1), undefined);
    const history = [summary!, { role: 'user', text: '第一轮' }, { role: 'user', text: '第二轮' }] as const;
    const userOnly = recovery.items.filter((item) => item.kind === 'user');
    assert.equal(transcriptSource({ running: false, items: userOnly }, recovery, history), 'recovery');
    assert.deepEqual(
      recovery.items.flatMap((item) => (item.kind === 'text' ? [item.text] : [])),
      ['旧回复原文', '最近回复原文'],
    );
    assert.equal(transcriptSource(undefined, { ...recovery, items: userOnly }, history), 'history');
    assert.equal(transcriptSource(undefined, { ...recovery, items: userOnly, running: true }, history), 'recovery');
    assert.equal(
      transcriptSource(
        undefined,
        {
          ...recovery,
          items: [...userOnly, { kind: 'error', message: '连接断开' }],
        },
        history,
      ),
      'recovery',
    );
    assert.equal(transcriptSource(undefined, null, history), 'history');
    assert.equal(
      transcriptSource({ running: true, items: [{ kind: 'user', text: '第三轮，尚未落盘' }] }, recovery, history),
      'live',
    );
    assert.equal(transcriptSource({ running: false, items: recovery.items.slice(-2) }, recovery, history), 'recovery');
  }));

test('恢复多轮用户消息、附件、正文、工具结构化结果和上下文快照', () =>
  withRoot((root) => {
    const log = recoveryLog(root, 'task-1');
    const image = { name: 'shot.png', dataUrl: 'data:image/png;base64,AAAA' };
    const document = { name: 'spec.pdf', text: 'PDF 提取正文', truncated: true };
    log.user('先看这张图', [image, document]);
    log.event(event('run_started', { sessionId: 'session-1' }));
    log.event(event('text_delta', { text: '第一段' }));
    log.event(event('approval_requested', { approvalId: 'approval-1', title: '允许读取？' }));
    log.event(event('tool_started', { id: 'call-1', name: 'read_file', arguments: '{"path":"a.ts"}' }));
    log.event(event('tool_output', { id: 'call-1', name: 'read_file', chunk: 'partial output' }));
    log.event(
      event('tool_completed', {
        id: 'call-1',
        name: 'read_file',
        output: 'complete output',
        status: 'success',
        changedFiles: ['a.ts'],
        editStartLine: 12,
      }),
    );
    log.event(event('live_usage', { contextUsage: { tokens: 123, percent: 4 } }));
    log.event(event('run_completed', { terminationReason: 'completed' }));
    log.user('继续');
    log.event(event('run_started', { sessionId: 'session-1' }));
    log.event(event('text_delta', { text: '第二段' }));
    log.event(event('run_aborted'));

    const snapshot = readRecovery(root, 'task-1');
    assert.ok(snapshot);
    assert.deepEqual(snapshot.items[0], { kind: 'user', text: '先看这张图', attachments: [image, document] });
    assert.deepEqual(
      snapshot.items.slice(1).map((item) => item.kind),
      ['text', 'tool', 'user', 'text'],
    );
    const tool = snapshot.items[2];
    assert.ok(tool?.kind === 'tool');
    assert.equal(tool.output, 'complete output');
    assert.equal(tool.done, true);
    assert.equal(tool.payload?.status, 'success');
    assert.equal(tool.payload?.editStartLine, 12);
    assert.deepEqual(snapshot.contextUsage, { tokens: 123, percent: 4 });
    assert.equal(snapshot.pendingApproval, null);
    assert.equal(snapshot.interrupted, false);
  }));

test('切回仍在运行的任务时保留工具执行态，不提前标记中止', () =>
  withRoot((root) => {
    const log = recoveryLog(root, 'task-live');
    log.user('执行命令');
    log.event(event('run_started'));
    log.event(event('tool_started', { id: 'live-call', name: 'run_command', arguments: '{"command":"npm test"}' }));
    log.event(event('tool_output', { id: 'live-call', chunk: '测试运行中' }));
    const snapshot = readRecovery(root, 'task-live', true);
    assert.ok(snapshot);
    const tool = snapshot.items[1];
    assert.ok(tool?.kind === 'tool');
    assert.equal(tool.done, false);
    assert.equal(tool.payload?.status, undefined);
    assert.equal(tool.output, '测试运行中');
  }));

test('崩溃留下半行时保留此前输出，未完成工具只回放且绝不执行', () =>
  withRoot((root) => {
    const log = recoveryLog(root, 'task-2');
    log.user('开始');
    log.event(event('run_started'));
    log.event(event('text_delta', { text: '已经输出到 UI' }));
    log.event(
      event('tool_started', { id: 'call-crash', name: 'write_file', arguments: '{"path":"should-not-run.txt"}' }),
    );
    log.event(event('tool_output', { id: 'call-crash', name: 'write_file', chunk: '已知的部分输出' }));
    const file = path.join(root, 'task-recovery', 'task-2.jsonl');
    fs.appendFileSync(file, '{"seq":999,"at":"2026-11-14T00:00:00.000Z","type":"event"', 'utf8');
    fs.appendFileSync(file, '\nnot-json\n', 'utf8');

    const snapshot = readRecovery(root, 'task-2');
    assert.ok(snapshot);
    assert.equal(snapshot.interrupted, true);
    assert.deepEqual(
      snapshot.items.map((item) => item.kind),
      ['user', 'text', 'tool'],
    );
    const tool = snapshot.items[2];
    assert.ok(tool?.kind === 'tool');
    assert.equal(tool.done, true);
    assert.equal(tool.payload?.status, 'aborted');
    assert.equal(tool.output, '已知的部分输出');
    assert.equal(snapshot.pendingApproval, null);
    assert.equal(fs.existsSync(path.join(root, 'should-not-run.txt')), false);

    // 模拟 App 重启：新日志对象先给残缺尾行补换行，再追加续聊，不能粘坏新记录。
    const continued = recoveryLog(root, 'task-2');
    continued.user('崩溃后继续');
    continued.event(event('run_started'));
    continued.event(event('text_delta', { text: '只新增回答，不重放旧工具' }));
    continued.event(event('run_completed'));
    const resumed = readRecovery(root, 'task-2');
    assert.ok(resumed);
    assert.deepEqual(
      resumed.items.filter((item) => item.kind === 'user').map((item) => item.kind === 'user' && item.text),
      ['开始', '崩溃后继续'],
    );
    const oldTool = resumed.items[2];
    assert.ok(oldTool?.kind === 'tool');
    assert.equal(oldTool.done, true);
    assert.equal(oldTool.payload?.status, 'aborted');
    assert.equal(resumed.interrupted, false);
    assert.equal(fs.existsSync(path.join(root, 'should-not-run.txt')), false);
  }));

test('回滚与重新生成同步裁剪 UI 日志，非法用户序号不清空历史', () =>
  withRoot((root) => {
    const log = recoveryLog(root, 'task-3');
    for (const [index, text] of ['第一轮', '第二轮', '第三轮'].entries()) {
      log.user(text);
      log.event(event('run_started'));
      log.event(event('text_delta', { text: `回答 ${index}` }));
      log.event(event('run_completed'));
    }
    log.truncate(99);
    assert.equal(readRecovery(root, 'task-3')?.items.filter((item) => item.kind === 'user').length, 3);
    log.truncate(1);
    let snapshot = readRecovery(root, 'task-3');
    assert.deepEqual(
      snapshot?.items.map((item) => (item.kind === 'user' ? item.text : '')),
      ['第一轮', ''],
    );

    log.user('新的第二轮', [{ name: 'new.png', dataUrl: 'data:image/png;base64,BBBB' }]);
    log.event(event('run_started'));
    log.event(event('text_delta', { text: '将被重新生成' }));
    log.regenerate(1);
    snapshot = readRecovery(root, 'task-3');
    assert.ok(snapshot);
    assert.deepEqual(
      snapshot.items.map((item) => item.kind),
      ['user', 'text', 'user'],
    );
    const retained = snapshot.items[2];
    assert.ok(retained?.kind === 'user');
    assert.equal(retained.text, '新的第二轮');
    assert.equal(retained.attachments?.[0]?.name, 'new.png');
    log.event(event('run_started'));
    log.event(event('text_delta', { text: '重新生成的回答' }));
    assert.equal(readRecovery(root, 'task-3')?.items.at(-1)?.kind, 'text');
  }));

test('撤回只摘掉那一条用户消息，后面排队的那些照留', () =>
  withRoot((root) => {
    const log = recoveryLog(root, 'task-retract');
    log.user('第一轮');
    log.event(event('run_started'));
    log.event(event('text_delta', { text: '回答' }));
    log.user('排队一');
    log.user('排队二');
    // 撤回「排队一」（第 1 条 user，0 基）：第二轮那条不能被砍掉。
    log.dropUser(1);
    const snapshot = readRecovery(root, 'task-retract');
    assert.deepEqual(
      snapshot?.items.filter((item) => item.kind === 'user').map((item) => (item.kind === 'user' ? item.text : '')),
      ['第一轮', '排队二'],
    );
    // 越界撤回什么都不做，更不能清空历史。
    log.dropUser(99);
    assert.equal(readRecovery(root, 'task-retract')?.items.filter((item) => item.kind === 'user').length, 2);
  }));

test('拒绝路径逃逸，损坏记录不会混入会话，删除后恢复为空', () =>
  withRoot((root) => {
    recoveryLog(root, '../escape').user('不能落盘');
    recoveryLog(root, 'nested/evil').event(event('text_delta', { text: '不能落盘' }));
    assert.equal(fs.existsSync(path.join(root, 'escape.jsonl')), false);
    assert.equal(readRecovery(root, '../escape'), null);

    const file = path.join(root, 'task-recovery', 'task-4.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      [
        JSON.stringify({ seq: 1, at: 'bad', type: 'user', text: 42 }),
        JSON.stringify({
          seq: 2,
          at: new Date().toISOString(),
          type: 'event',
          event: { type: 'event', event: 'text_delta', payload: [] },
        }),
        JSON.stringify({ seq: 3, at: new Date().toISOString(), type: 'user', text: '有效消息' }),
      ].join('\n'),
      'utf8',
    );
    assert.deepEqual(readRecovery(root, 'task-4')?.items, [{ kind: 'user', text: '有效消息' }]);
    deleteRecoveryLog(root, 'task-4');
    assert.equal(readRecovery(root, 'task-4'), null);
  }));
test('context_compacted 落成系统提示行：重启回放仍有「已压缩」，且刷新上下文快照', () =>
  withRoot((root) => {
    const log = recoveryLog(root, 'task-compact');
    log.user('跑一个长任务');
    log.event(event('run_started'));
    log.event(
      event('context_compacted', {
        manual: false,
        summarized: true,
        beforeTokens: 205_000,
        afterTokens: 29_000,
        contextWindow: 262_144,
        contextUsage: { tokens: 29_000, percent: 11 },
      }),
    );
    log.event(event('text_delta', { text: '继续干活' }));
    log.event(event('run_completed'));

    const snapshot = readRecovery(root, 'task-compact');
    assert.ok(snapshot);
    // 只存结构不存译文：文案由渲染层按当前语言生成，切语言后回放不会残留旧语言。
    assert.deepEqual(snapshot.items[1], {
      kind: 'notice',
      notice: {
        type: 'contextCompacted',
        beforeTokens: 205_000,
        afterTokens: 29_000,
        windowTokens: 262_144,
        summarized: true,
      },
    });
    assert.deepEqual(snapshot.contextUsage, { tokens: 29_000, percent: 11 });
    assert.equal(snapshot.items[2]?.kind, 'text');
  }));

test('run_changed_files 落成逐轮的 changes 项：行数按当时快照保留，坏数据丢弃', () =>
  withRoot((root) => {
    const log = recoveryLog(root, 'task-changes');
    log.user('改两个文件');
    log.event(event('run_started'));
    log.event(event('text_delta', { text: '改好了' }));
    log.event(event('run_completed', { terminationReason: 'completed', changedFiles: ['a.ts', 'b.ts'] }));
    log.event(
      event('run_changed_files', {
        files: [
          { path: 'a.ts', added: 12, removed: 2, untracked: false },
          { path: 'b.ts', added: 3, removed: 0, untracked: true },
          // 缺 path / 非法条目一律丢掉，不能让一张畸形卡片在回放时崩掉整段会话。
          { added: 1, removed: 1, untracked: false },
          'nope',
        ],
      }),
    );
    log.user('第二轮');
    log.event(event('run_started'));
    log.event(event('run_completed', { terminationReason: 'completed', changedFiles: ['a.ts'] }));
    log.event(event('run_changed_files', { files: [{ path: 'a.ts', added: 40, removed: 5, untracked: false }] }));

    const snapshot = readRecovery(root, 'task-changes');
    assert.ok(snapshot);
    // 每轮各一份，且行数是「那一轮当时」的值 —— 第二轮不会覆盖第一轮（这是按轮保留的全部意义）。
    const rounds = snapshot.items.filter((item) => item.kind === 'changes');
    assert.equal(rounds.length, 2);
    assert.deepEqual(rounds[0], {
      kind: 'changes',
      files: [
        { path: 'a.ts', added: 12, removed: 2, untracked: false },
        { path: 'b.ts', added: 3, removed: 0, untracked: true },
      ],
    });
    assert.deepEqual(rounds[1], {
      kind: 'changes',
      files: [{ path: 'a.ts', added: 40, removed: 5, untracked: false }],
    });
    // 位置：紧跟在第一轮正文之后（渲染层据此把它挂到那一条助手消息尾部）。
    assert.deepEqual(
      snapshot.items.map((item) => item.kind),
      ['user', 'text', 'changes', 'user', 'changes'],
    );
  }));

test('上一轮文件统计迟到时只更新原轮快照，下一轮运行中不出现卡片', () =>
  withRoot((root) => {
    const log = recoveryLog(root, 'late-changes');
    log.user('第一轮');
    log.event(event('run_started'));
    log.event(event('text_delta', { text: '历史回复' }));
    log.event(event('run_completed', { changeSnapshotId: 'old', changedFiles: ['old.ts'] }));
    log.user('开始第二轮');
    log.event(event('run_started'));
    log.event(event('text_delta', { text: '正在打包' }));
    log.event(
      event('run_changed_files', {
        changeSnapshotId: 'old',
        files: [
          { path: 'old.ts', added: 5, removed: 1 },
          { path: 'foreign.ts', added: 900 },
        ],
      }),
    );
    log.event(event('run_changed_files', { files: [{ path: 'untagged-late.ts', added: 1 }] }));
    log.event(event('run_changed_files', { changeSnapshotId: 'unknown', files: [{ path: 'wrong.ts', added: 40 }] }));
    const snapshot = readRecovery(root, 'late-changes', true);
    assert.deepEqual(snapshot?.items, [
      { kind: 'user', text: '第一轮' },
      { kind: 'text', text: '历史回复' },
      { kind: 'changes', snapshotId: 'old', files: [{ path: 'old.ts', added: 5, removed: 1, untracked: false }] },
      { kind: 'user', text: '开始第二轮' },
      { kind: 'text', text: '正在打包' },
    ]);
  }));

test('行数尚未算出就切换轮次时，完成事件仍保留原来的文件清单', () =>
  withRoot((root) => {
    const log = recoveryLog(root, 'pending-changes');
    log.user('第一轮');
    log.event(event('run_started'));
    log.event(event('text_delta', { text: '历史回复' }));
    log.event(event('run_completed', { changeSnapshotId: 'known', changedFiles: ['old.ts'] }));
    log.user('第二轮');
    log.event(event('run_started'));
    assert.deepEqual(readRecovery(root, 'pending-changes', true)?.items[2], {
      kind: 'changes',
      snapshotId: 'known',
      files: [{ path: 'old.ts', added: 0, removed: 0, untracked: false }],
    });
  }));

test('超长日志里的 truncate 不再抛 RangeError（展开传参上限）', () =>
  withRoot((root) => {
    // 真实事故：25 万条的恢复日志里只要有一条 truncate，`splice(0, len, ...cut)` 就会
    // RangeError → work:select-task 整条 IPC reject → 用户点会话毫无反应。
    const file = path.join(root, 'task-recovery', 'task-long.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines: string[] = [];
    let seq = 0;
    lines.push(JSON.stringify({ seq: ++seq, at: new Date().toISOString(), type: 'user', text: '第一轮' }));
    lines.push(JSON.stringify({ seq: ++seq, at: new Date().toISOString(), type: 'user', text: '第二轮' }));
    // 13 万条 text_delta 足够超过实参上限（≈125k），且不走 live_usage 前缀短路。
    for (let i = 0; i < 130_000; i += 1) {
      lines.push(
        JSON.stringify({
          seq: ++seq,
          at: new Date().toISOString(),
          type: 'event',
          event: { type: 'event', event: 'text_delta', payload: { text: 'x' } },
        }),
      );
    }
    lines.push(JSON.stringify({ seq: ++seq, at: new Date().toISOString(), type: 'truncate', userIndex: 1 }));
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');

    const snapshot = readRecovery(root, 'task-long');
    assert.ok(snapshot);
    const users = snapshot.items.filter((item) => item.kind === 'user');
    assert.equal(users.length, 1);
    assert.equal(users[0]?.kind === 'user' ? users[0].text : '', '第一轮');
  }));

test('快照剥掉 payload 里与顶层重复的 arguments/output/chunk，结构化字段全留', () =>
  withRoot((root) => {
    // 回归背景：payload 是事件原文的拷贝，而 arguments/output 已经提到 item 顶层。
    // 真实会话 905/910 个工具项两处逐字相同 —— 占一份 6.54MB 快照的 47%，白白 stringify + 过 IPC。
    const log = recoveryLog(root, 'task-dedup');
    log.user('读文件');
    log.event(event('run_started'));
    log.event(event('tool_started', { id: 'c1', name: 'read_file', arguments: '{"path":"a.ts"}' }));
    log.event(event('tool_output', { id: 'c1', name: 'read_file', chunk: 'partial' }));
    log.event(
      event('tool_completed', {
        id: 'c1',
        name: 'read_file',
        arguments: '{"path":"a.ts"}',
        output: 'complete output',
        status: 'success',
        code: 'OK',
        changedFiles: ['a.ts'],
        editStartLine: 12,
        durationMs: 34,
      }),
    );
    const snapshot = readRecovery(root, 'task-dedup');
    assert.ok(snapshot);
    const tool = snapshot.items[1];
    assert.ok(tool?.kind === 'tool');
    // 顶层仍是完整内容（渲染层回放靠它）。
    assert.equal(tool.args, '{"path":"a.ts"}');
    assert.equal(tool.output, 'complete output');
    // payload 里不再留同一份拷贝。
    assert.equal('output' in (tool.payload ?? {}), false);
    assert.equal('arguments' in (tool.payload ?? {}), false);
    assert.equal('chunk' in (tool.payload ?? {}), false);
    // 只有 payload 才有的结构化信息一个字都不能少（toolOutcomeInfo / diff 视图全靠这些）。
    assert.equal(tool.payload?.status, 'success');
    assert.equal(tool.payload?.code, 'OK');
    assert.deepEqual(tool.payload?.changedFiles, ['a.ts']);
    assert.equal(tool.payload?.editStartLine, 12);
    assert.equal(tool.payload?.durationMs, 34);
  }));

test('writer 只保留百分比变化了的 live_usage，恢复仍能拿到用量快照', () =>
  withRoot((root) => {
    const log = recoveryLog(root, 'task-usage');
    log.user('跑起来');
    log.event(event('run_started'));
    // 同一百分比的 200 条进度只该落 1 条；百分比变化时再落。
    for (let i = 0; i < 200; i += 1) log.event(event('live_usage', { contextUsage: { tokens: 100 + i, percent: 4 } }));
    log.event(event('live_usage', { contextUsage: { tokens: 300, percent: 5 } }));
    const file = path.join(root, 'task-recovery', 'task-usage.jsonl');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.filter((line) => line.includes('live_usage')).length, 2);
    assert.deepEqual(readRecovery(root, 'task-usage')?.contextUsage, { tokens: 300, percent: 5 });
  }));

test('compactRecoveryLog 只删 live_usage 行、保留最后一条，且不改其它内容', () =>
  withRoot(async (root) => {
    const file = path.join(root, 'task-recovery', 'task-fat.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines: string[] = [];
    let seq = 0;
    const push = (entry: Record<string, unknown>): void => {
      lines.push(JSON.stringify({ ...entry, seq: ++seq, at: new Date().toISOString() }));
    };
    push({ type: 'user', text: '第一轮' });
    push({ type: 'event', event: { type: 'event', event: 'run_started', payload: {} } });
    // 撑过 2MB 阈值：3000 条带填充文本的 live_usage。
    const filler = 'x'.repeat(800);
    for (let i = 0; i < 3000; i += 1) {
      push({
        type: 'event',
        event: { type: 'event', event: 'live_usage', payload: { contextUsage: { percent: i % 60, filler } } },
      });
    }
    push({ type: 'event', event: { type: 'event', event: 'text_delta', payload: { text: '回答' } } });
    // 越界序号：cutAtUser 找不到目标时不清空日志，正好用它验证瘦身不破坏回滚语义。
    push({ type: 'truncate', userIndex: 9 });
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    const beforeBytes = fs.statSync(file).size;
    assert.ok(beforeBytes > 2 * 1024 * 1024, `样本应超过阈值，实际 ${beforeBytes}`);

    assert.equal(await compactRecoveryLog(root, 'task-fat'), true);
    assert.ok(fs.statSync(file).size < beforeBytes / 10);
    const kept = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    assert.equal(kept.filter((line) => line.includes('"live_usage"')).length, 1);
    // 其它记录一条不少、顺序不变：user + run_started + 保留的 live_usage + text_delta + truncate。
    assert.equal(kept.length, 5);
    assert.match(kept[0]!, /"第一轮"/);
    assert.match(kept.at(-1)!, /"truncate"/);
    const snapshot = await readRecoveryAsync(root, 'task-fat');
    assert.ok(snapshot);
    assert.deepEqual(
      snapshot.items.filter((item) => item.kind === 'user').map((item) => item.kind === 'user' && item.text),
      ['第一轮'],
    );
    assert.equal(snapshot.contextUsage?.percent, 59);
  }));

test('「下一步」候选随会话持久化：同一轮只留最后一份，重启后仍能恢复', () =>
  withRoot((root) => {
    const log = recoveryLog(root, 'task-suggest');
    log.user('加一个导出功能');
    log.event(event('run_started'));
    log.event(event('text_delta', { text: '已加好。' }));
    log.event(event('run_completed'));
    // A 档规则候选先到、LLM 档后到覆盖：落盘也是「后者替换前者」，不按轮累积。
    log.event(
      event('suggestions', {
        items: [{ text: '给导出补测试', label: '补测试', source: 'rules' }],
        tier: 'rules',
      }),
    );
    log.event(
      event('suggestions', {
        items: [
          { text: '给导出补测试', label: '补测试', source: 'llm' },
          { text: '提交改动', label: '提交改动', source: 'llm' },
        ],
        tier: 'tail',
      }),
    );

    const snapshot = readRecovery(root, 'task-suggest');
    assert.ok(snapshot);
    // 候选不进 items：它是挂在助手消息尾部的附属块，不是转录内容。
    assert.deepEqual(
      snapshot.items.map((item) => item.kind),
      ['user', 'text'],
    );
    assert.deepEqual(snapshot.suggestions, {
      items: [
        { text: '给导出补测试', label: '补测试' },
        { text: '提交改动', label: '提交改动' },
      ],
      tier: 'tail',
    });
  }));

test('新一轮开跑即作废上一轮的候选：恢复时不会把它挂到新回答下面', () =>
  withRoot((root) => {
    const log = recoveryLog(root, 'task-suggest-stale');
    log.user('第一轮');
    log.event(event('run_started'));
    log.event(event('text_delta', { text: '第一轮回答' }));
    log.event(event('run_completed'));
    log.event(event('suggestions', { items: [{ text: '接着做 A' }], tier: 'rules' }));
    log.user('第二轮');
    log.event(event('run_started'));
    log.event(event('text_delta', { text: '第二轮回答' }));

    // 第二轮还没产出候选：旧那一份必须已经作废，否则会被误读成这一轮的建议。
    assert.equal(readRecovery(root, 'task-suggest-stale')?.suggestions, null);
    log.event(event('suggestions', { items: [{ text: '迟到的 A' }], tier: 'tail' }));
    assert.equal(readRecovery(root, 'task-suggest-stale', true)?.suggestions, null);
    log.event(event('run_completed'));
    assert.equal(readRecovery(root, 'task-suggest-stale')?.suggestions, null);
    log.event(event('suggestions', { items: [{ text: '接着做 B' }], tier: 'rules' }));
    assert.equal(readRecovery(root, 'task-suggest-stale')?.suggestions?.items[0]?.text, '接着做 B');
  }));

test('compactRecoveryLogs 扫描 root/task-recovery 并对超阈值日志瘦身', () =>
  withRoot(async (root) => {
    const file = path.join(root, 'task-recovery', 'task-scan.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lines: string[] = [];
    let seq = 0;
    lines.push(JSON.stringify({ seq: ++seq, at: new Date().toISOString(), type: 'user', text: '你好' }));
    const filler = 'y'.repeat(800);
    for (let i = 0; i < 3000; i += 1) {
      lines.push(
        JSON.stringify({
          seq: ++seq,
          at: new Date().toISOString(),
          type: 'event',
          event: { type: 'event', event: 'live_usage', payload: { contextUsage: { percent: i % 40, filler } } },
        }),
      );
    }
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    const before = fs.statSync(file).size;
    assert.equal(await compactRecoveryLogs(root), 1);
    assert.ok(fs.statSync(file).size < before / 10);
    // 再跑一次：已经没有可省的，返回 0 并且文件不再变。
    const compactedOnce = fs.statSync(file).size;
    assert.equal(await compactRecoveryLogs(root), 0);
    assert.equal(fs.statSync(file).size, compactedOnce);
  }));
