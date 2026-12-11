/** compactHistory 单元测试(从 scripts/core-tests/compact.test.ts 迁移到 node:test)。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChatMessage, ChatTransport } from '../../src/llm/index.js';
import {
  capToolResultForHistory,
  compactHistory,
  createContextState,
  defaultCompactionRuntime,
  extractProgressSnapshot,
  extractUserDirectives,
  keyFactsBudgetChars,
  mergeKeyFacts,
  maybeCompact,
  splitSummaryText,
  type CompactProgressEvent,
  type CompactionRuntime,
} from '../../src/session/compact.js';
import { manualCompact } from '../../src/session/scheduler.js';
import {
  MAX_COMMAND_HISTORY_RESULT,
  MAX_HISTORY_RESULT,
  SUMMARY_KEYFACTS_MAX_CHARS,
  SUMMARY_KEYFACTS_MIN_CHARS,
} from '../../src/tools/constants.js';
import { appendTool, contentAt, system } from '../helpers.js';

function compactableHistory(): { history: ChatMessage[]; oldIdx: number } {
  const history: ChatMessage[] = [system('current system')];
  const oldIdx = appendTool(history, 'read_file', 'old-read', { path: 'src/old.ts' }, 'x'.repeat(2_000));
  history.push({ role: 'user', content: 'continue' } as ChatMessage);
  appendTool(history, 'run_command', 'latest', { command: 'echo ok' }, 'ok');
  return { history, oldIdx };
}

function assertToolCallsHaveProducers(history: ChatMessage[]): void {
  const seen = new Set<string>();
  for (const message of history) {
    if (message.role === 'assistant') {
      const calls = (message as { tool_calls?: { id?: string }[] }).tool_calls ?? [];
      for (const call of calls) if (call.id) seen.add(call.id);
    }
    if (message.role === 'tool') {
      const id = (message as { tool_call_id?: string }).tool_call_id;
      assert.ok(id && seen.has(id), `orphan tool result: ${id ?? '<missing id>'}`);
    }
  }
}

test('splitSummaryText 摘出 Key Facts 段并剥掉头/provenance', () => {
  const raw = [
    '# 会话摘要',
    '## Completed',
    '改了 src/a.ts',
    '## Key Facts',
    '- 所有 Python 代码必须用类型注解',
    '- src/a.ts:42 是入口',
    '',
    '[artifact refs: src/a.ts]',
  ].join('\n');
  const { keyFacts, rest } = splitSummaryText(raw);
  assert.equal(keyFacts, '- 所有 Python 代码必须用类型注解\n- src/a.ts:42 是入口');
  assert.equal(rest, '## Completed\n改了 src/a.ts');
  assert.ok(!keyFacts.includes('artifact refs'), 'provenance 不得混进钉住段');
});

test('splitSummaryText 无 Key Facts 段时整段归叙述', () => {
  const { keyFacts, rest } = splitSummaryText('# 会话摘要\n## Completed\ndid work');
  assert.equal(keyFacts, '');
  assert.equal(rest, '## Completed\ndid work');
});

test('capToolResultForHistory: run_command 短输出原样保留', () => {
  const output = 'exit code: 0\nok';
  assert.equal(capToolResultForHistory('run_command', output), output);
});

test('capToolResultForHistory: run_command 长输出按专属上限中截,保 head+tail', () => {
  const head = 'exit code: 1\n';
  const tail = '\nBUILD FAILED: see errors above';
  const middle = 'm'.repeat(MAX_COMMAND_HISTORY_RESULT * 2);
  // 中段深处的唯一锚点:中截后应随中段一起消失(验证不是简单尾截)。
  const midAnchor = '[[MID-ANCHOR-7Q]]';
  const withAnchor = head + middle.slice(0, middle.length / 2) + midAnchor + middle.slice(middle.length / 2) + tail;
  const capped = capToolResultForHistory('run_command', withAnchor);
  assert.ok(
    capped.length <= MAX_COMMAND_HISTORY_RESULT,
    `总长应 ≤ ${MAX_COMMAND_HISTORY_RESULT},实际 ${capped.length}`,
  );
  assert.ok(capped.startsWith(head), '头部(退出码)必须保留');
  assert.ok(capped.endsWith(tail), '尾部(报错)必须保留');
  assert.match(capped, /已截断/, '必须带截断标记');
  assert.ok(!capped.includes(midAnchor), '中段深处内容应被截去');
});

test('capToolResultForHistory: run_command 上限比通用上限更紧', () => {
  // 落在 (专属上限, 通用上限] 之间的长度:run_command 应被截,其它工具应原样保留。
  const output = 'x'.repeat(MAX_COMMAND_HISTORY_RESULT + 100);
  assert.ok(output.length < MAX_HISTORY_RESULT, '测试输入需在两个上限之间');
  assert.ok(capToolResultForHistory('run_command', output).length < output.length, 'run_command 应触发专属裁剪');
  assert.equal(capToolResultForHistory('grep', output), output, '非 run_command 工具仍走通用大上限');
});

test('capToolResultForHistory: read_file 不受专属上限影响,仍走 MAX_HISTORY_RESULT', () => {
  const output = 'r'.repeat(MAX_COMMAND_HISTORY_RESULT + 100);
  assert.ok(output.length < MAX_HISTORY_RESULT);
  assert.equal(capToolResultForHistory('read_file', output), output, 'read_file 不被 run_command 的紧上限误伤');
});

test('mergeKeyFacts 跨代去重,超预算丢较新条目', () => {
  const old1 = '- 首轮约束:不要用 Any';
  const old2 = '- src/a.ts:42 是入口';
  const merged = mergeKeyFacts(old1, `${old2}\n- 首轮约束:不要用 Any`, 10_000);
  assert.equal(merged, `${old1}\n${old2}`, '重复事实只留一条,且保持老 → 新顺序');

  const capped = mergeKeyFacts(old1, `${old2}\n- 新事实`, old1.length + 2);
  assert.ok(capped.startsWith(old1), '超预算时保最老的(首轮约束)');
  assert.ok(!capped.includes('新事实'), '超预算时丢较新的');
  assert.match(capped, /已省略较新条目/);
});

test('keyFactsBudgetChars 小窗口保下限、大窗口封上限', () => {
  assert.equal(keyFactsBudgetChars(8000), SUMMARY_KEYFACTS_MIN_CHARS);
  assert.equal(keyFactsBudgetChars(1_000_000), SUMMARY_KEYFACTS_MAX_CHARS);
  assert.ok(keyFactsBudgetChars(64_000) > SUMMARY_KEYFACTS_MIN_CHARS);
});

test('连续三代压缩后首轮约束仍存活(Key Facts 钉住,不递归衰减)', async () => {
  // 摘要写在 history[1](role:'system'),groupFromEnd 只排除 history[0] → 旧实现每代
  // 压缩都把它当普通 group 送进摘要器再摘要一遍,首轮约束 2-3 代就没了。
  // 有损摘要器(只从 user/tool 原文摘约束、不保证保留 system 摘要里的事实)模拟这一点。
  const lossySummarizer = (older: ChatMessage[]): string => {
    const facts: string[] = [];
    for (const m of older) {
      if (m.role !== 'user' && m.role !== 'tool') continue;
      const text = typeof m.content === 'string' ? m.content : '';
      for (const line of text.split('\n')) {
        if (line.includes('CONSTRAINT:')) facts.push(line.trim());
      }
    }
    return ['## Completed', 'did work', '## Key Facts', ...facts.map((f) => `- ${f}`)].join('\n');
  };

  const CONSTRAINT = 'CONSTRAINT: 所有 Python 代码必须用类型注解';
  const history: ChatMessage[] = [system()];
  history.push({ role: 'user', content: CONSTRAINT } as ChatMessage);
  const transcripts: string[] = [];

  for (let gen = 1; gen <= 3; gen++) {
    history.push({ role: 'user', content: `round ${gen}` } as ChatMessage);
    appendTool(history, 'read_file', `read-${gen}`, { path: `f${gen}.ts` }, 'y'.repeat(3_000));
    const result = await compactHistory(history, {
      window: 1_200,
      threshold: 100,
      contextState: createContextState(),
      summarize: async (older) => {
        transcripts.push(older.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n'));
        return lossySummarizer(older);
      },
    });
    assert.equal(result.reason, 'summarize', `第 ${gen} 代应走摘要`);
    assertToolCallsHaveProducers(history);
  }

  // 恒单条摘要:并排多条 system 摘要会触发近因效应,等于白钉。
  assert.equal(history.filter((m) => m.role === 'system').length, 2);
  assert.match(contentAt(history, 1), /^# 会话摘要/);
  assert.ok(contentAt(history, 1).includes(CONSTRAINT), '首轮约束必须在第 3 代摘要里存活');
  // 叙述段照常滚动:上一代叙述要进 transcript,否则更早的轮次等于被整段丢弃。
  assert.ok(transcripts[1].includes('did work'), '上一代叙述段必须并入转录');
  // 钉住的 Key Facts 不再进摘要器(否则就是又一遍再摘要)。
  assert.ok(!transcripts[1].includes('CONSTRAINT:'), '已钉住的 Key Facts 不应再喂给摘要器');
  assertToolCallsHaveProducers(history);
});

test('压缩后必须仍有一条非空 user(否则下一步 chat 被 transport 守卫拒)', async () => {
  // 长回合里保留区可能全是 assistant+tool 组:user 只有一个、在很前面,而保留区从尾部
  // 累积,一旦最近的若干组就吃满 keepBudget,user 会全落进旧区被摘要掉。
  // 后果:重建后 history 无 user → chatOnce 的 hasNonEmptyUser 直接抛。
  const history: ChatMessage[] = [system()];
  history.push({ role: 'user', content: 'fix the bug in a.ts' } as ChatMessage);
  appendTool(history, 'read_file', 'big-1', { path: 'a.ts' }, 'x'.repeat(8_000));
  appendTool(history, 'read_file', 'big-2', { path: 'b.ts' }, 'y'.repeat(8_000));
  const result = await compactHistory(history, {
    window: 8_000, // keepBudget = 1200 token:两个 8000 字符的工具组放不下
    threshold: 100,
    contextState: createContextState(),
    summarize: async () => '## Completed\n读了 a.ts 与 b.ts',
  });
  assert.equal(result.reason, 'summarize');
  assert.ok(
    history.some((m) => m.role === 'user' && String((m as { content?: unknown }).content ?? '').trim().length > 0),
    '压缩后必须仍有非空 user 消息',
  );
  assertToolCallsHaveProducers(history);
});

test('compactHistory 原地摘要并保持尾部 tool-call group 完整', async () => {
  const { history } = compactableHistory();
  const originalRef = history;
  let summarizedIds: string[] = [];
  const state = createContextState();
  const result = await compactHistory(history, {
    window: 100,
    threshold: 100,
    contextState: state,
    summarize: async (older) => {
      summarizedIds = older
        .filter((message) => message.role === 'tool')
        .map((message) => (message as { tool_call_id?: string }).tool_call_id ?? '');
      return 'old work summary';
    },
  });

  assert.equal(history, originalRef);
  assert.equal(result.compacted, true);
  assert.equal(result.summarized, true);
  assert.equal(result.historyRebuilt, true);
  assert.deepEqual(summarizedIds, ['old-read']);
  assert.equal(history[0].role, 'system');
  assert.match(contentAt(history, 1), /^# 会话摘要/);
  assert.ok(history.some((message) => (message as { tool_call_id?: string }).tool_call_id === 'latest'));
  assert.ok(!history.some((message) => (message as { tool_call_id?: string }).tool_call_id === 'old-read'));
  assertToolCallsHaveProducers(history);
  assert.equal(state.correction, 1);
});

test('automatic and manual compaction use the injected runtime config and transport', async () => {
  const calls: Array<{ signal: AbortSignal | undefined; tools: unknown }> = [];
  const transport: ChatTransport = async (_messages, _handlers, signal, tools) => {
    calls.push({ signal, tools });
    return { content: '## Completed\nruntime-local summary', toolCalls: [] };
  };
  const runtime: CompactionRuntime = {
    config: {
      contextWindowTokens: 100,
      autoCompact: true,
      contextBudget: true,
      contextRelprune: false,
      contextOptimize: false,
      lowPressureRatio: 0.6,
      toolClearing: true,
    },
    modelTransport: transport,
  };
  const controller = new AbortController();

  const automatic = compactableHistory();
  const automaticState = createContextState();
  const automaticResult = await maybeCompact(
    automatic.history,
    {
      totalOver: true,
      rawTotal: 100,
      window: 100,
    },
    undefined,
    automaticState,
    [],
    controller.signal,
    runtime,
  );
  assert.equal(automaticResult?.reason, 'summarize');

  const manual = compactableHistory();
  const manualState = createContextState();
  const manualResult = await manualCompact(manual.history, undefined, {
    force: true,
    signal: controller.signal,
    contextState: manualState,
    activeTools: [],
    runtime,
  });
  assert.equal(manualResult.compactDetail?.reason, 'summarize');
  assert.equal(manualState.schedulerLog, manualResult);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.signal, controller.signal);
    assert.deepEqual(call.tools, [], 'summary transport must never inherit the main request tool schemas');
  }
});

test('压缩中 Ctrl+C:signal 透传摘要器,AbortError 冒泡而非降级微压缩', async () => {
  // 摘要是几十秒的 LLM 调用。旧实现把 signal 丢了(chat(..., undefined, [])),
  // 且 catch 掉一切异常降级成微压缩——Ctrl+C 后用户还得干等它跑完,然后又被"压缩"一遍。
  const { history } = compactableHistory();
  const snapshot = JSON.stringify(history);
  const ac = new AbortController();
  let seenSignal: AbortSignal | undefined;
  const outcome = await compactHistory(history, {
    window: 100,
    threshold: 100,
    contextState: createContextState(),
    signal: ac.signal,
    summarize: async (_older, _focus, signal) => {
      seenSignal = signal;
      throw new DOMException('This operation was aborted', 'AbortError');
    },
  }).then(
    () => 'resolved',
    (e: unknown) => (e as { name?: string }).name ?? 'unknown',
  );

  assert.equal(seenSignal, ac.signal, 'signal 必须透传给摘要器');
  assert.equal(outcome, 'AbortError', '中断必须冒泡,让 runAgentCore 走 abortRestore');
  // 重建发生在摘要成功之后,中断时 history 必须原样未动(否则 abortRestore 还原不干净)
  assert.equal(JSON.stringify(history), snapshot, '中断后 history 不得被改动');
});

test('压缩前已中断:直接抛,不降级微压缩', async () => {
  // signal 在调用前就 aborted(用户在上一步末尾按的 Ctrl+C)。
  const { history } = compactableHistory();
  const snapshot = JSON.stringify(history);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    compactHistory(history, {
      window: 100,
      threshold: 100,
      contextState: createContextState(),
      signal: ac.signal,
      summarize: async () => '不该被调用',
    }),
    (e: unknown) => (e as { name?: string }).name === 'AbortError',
  );
  assert.equal(JSON.stringify(history), snapshot);
});

test('compactHistory 摘要失败时安全回退微压缩且不改结构', async () => {
  const { history, oldIdx } = compactableHistory();
  const rolesBefore = history.map((message) => message.role);
  const result = await compactHistory(history, {
    window: 100,
    threshold: 100,
    contextState: createContextState(),
    summarize: async () => null,
  });

  assert.equal(result.compacted, true);
  assert.equal(result.summarized, false);
  assert.equal(result.reason, 'microcompact');
  assert.deepEqual(
    history.map((message) => message.role),
    rolesBefore,
  );
  assert.ok(contentAt(history, oldIdx).length < 2_000);
  assertToolCallsHaveProducers(history);
});

test('compactHistory 对全保护区返回 noop 且不调用摘要器', async () => {
  const history: ChatMessage[] = [system(), { role: 'user', content: 'current turn' } as ChatMessage];
  let called = false;
  const result = await compactHistory(history, {
    window: 100_000,
    threshold: 100,
    contextState: createContextState(),
    summarize: async () => {
      called = true;
      return 'unexpected';
    },
  });
  assert.equal(result.compacted, false);
  assert.equal(result.reason, 'noop-protected');
  assert.equal(called, false);
});

test('compactHistory force: 单 user + 单 tool 组时保 user 不压(noop)', async () => {
  // 首轮形态:user + assistant(tool_calls) + tool;窗口给大,常规切分全进保护区。
  // force 旧实现把 user 丢进摘要 → 重建后 history 无 user → 下一轮 400。
  // 修复后:force 保留最早 user,此时无中间旧区可压 → noop-protected(不丢 user)。
  const history: ChatMessage[] = [system(), { role: 'user', content: 'fix the bug' } as ChatMessage];
  appendTool(history, 'read_file', 'big-read', { path: 'src/a.ts' }, 'x'.repeat(30_000));
  let summarizeCalled = false;
  await compactHistory(history, {
    window: 1_000_000,
    threshold: 100,
    force: true,
    contextState: createContextState(),
    summarize: async () => {
      summarizeCalled = true;
      return 'should not be called';
    },
  });
  // 只有 2 组(user + tool),保留 user 后无旧区 → noop,不调摘要器
  assert.equal(summarizeCalled, false);
  // user 必须还在 history 中
  assert.ok(
    history.some((m) => m.role === 'user' && (m as { content?: unknown }).content === 'fix the bug'),
    'earliest user message must survive force compaction',
  );
  // tool 也在
  assert.ok(history.some((message) => (message as { tool_call_id?: string }).tool_call_id === 'big-read'));
  assertToolCallsHaveProducers(history);
});

test('compactHistory force: 多轮 history 必须保留最早 user 所在 group(防 400)', async () => {
  // 多轮 history:user1 + tool1 + user2 + tool2;窗口给大,常规切分全进保护区。
  // force 旧实现把所有 user 丢进摘要 → 重建后 history 无 user → LLM API 报 400。
  // 修复后 force 必须保留最早 user 所在 group。
  const history: ChatMessage[] = [system()];
  history.push({ role: 'user', content: 'first request' } as ChatMessage);
  appendTool(history, 'read_file', 'read-1', { path: 'a.ts' }, 'content-a');
  history.push({ role: 'user', content: 'second request' } as ChatMessage);
  appendTool(history, 'read_file', 'read-2', { path: 'b.ts' }, 'content-b');
  const result = await compactHistory(history, {
    window: 1_000_000,
    threshold: 100,
    force: true,
    contextState: createContextState(),
    summarize: async () => 'multi-turn summary',
  });
  assert.equal(result.compacted, true);
  assert.equal(result.summarized, true);
  assert.equal(result.historyRebuilt, true);
  // 最早 user (first request) 必须保留在重建后的 history 中
  assert.ok(
    history.some((m) => m.role === 'user' && (m as { content?: unknown }).content === 'first request'),
    'earliest user message must survive force compaction',
  );
  // 最后一组 tool 也必须保留
  assert.ok(history.some((message) => (message as { tool_call_id?: string }).tool_call_id === 'read-2'));
  assertToolCallsHaveProducers(history);
});

// ── P2:压缩进度快照固结 ──────────────────────────────────────────────────

test('extractProgressSnapshot 只取 Objective/In Progress/Next Steps 段', () => {
  const rest = [
    '## Objective',
    '完成 P1+P2 缓解',
    '## Completed',
    '改了 src/a.ts 和 src/b.ts',
    '## In Progress',
    '正在写测试',
    '## Next Steps',
    '跑 typecheck',
    '## Key Facts',
    '- src/a.ts:42 是入口',
  ].join('\n');
  const snap = extractProgressSnapshot(rest);
  assert.ok(snap, '应提取到快照');
  assert.ok(snap!.includes('## Objective'), '含 Objective');
  assert.ok(snap!.includes('## In Progress'), '含 In Progress');
  assert.ok(snap!.includes('## Next Steps'), '含 Next Steps');
  assert.ok(!snap!.includes('## Completed'), '不含 Completed(不属进度快照)');
  assert.ok(!snap!.includes('## Key Facts'), '不含 Key Facts(已钉住,不进快照)');
});

test('extractProgressSnapshot 标题带 "— 说明" 后缀也识别;无目标段返 null', () => {
  const rest = '## Objective — 用户的核心诉求\n做 X\n## Completed\ndid Y';
  const snap = extractProgressSnapshot(rest);
  assert.ok(snap!.includes('做 X'), 'Objective(带 — 后缀)仍被识别');
  assert.ok(!snap!.includes('did Y'));
  assert.equal(extractProgressSnapshot('## Completed\nonly done'), null, '无目标段时返 null');
});

test('compactHistory 摘要成功后把进度快照固结进 notes.md(仅主 agent contextState)', async () => {
  // 模拟主 agent 压缩:contextState 缺省(共享) → 应写 notes.md。
  // 用一个全新 createContextState() 的子 agent 路径对照 → 不应写。
  const { getNotesFilePath, readActivePlanTitle } = await import('../../src/session/notes.js');
  const { setCurrentSessionId } = await import('../../src/session/state.js');
  const { setSandboxRoot } = await import('../../src/sandbox/root.js');
  const { config } = await import('../../src/config/index.js');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const os = await import('node:os');

  // 隔离临时 sandbox root:notes.md 落到 <tmp>/.mocode/sessions/<sid>/notes.md,
  // 不污染真实工作区。归档走默认 SessionStore 的 config.sessionDir(不看 sandbox root),
  // 一并指到 tmp,避免 compacted/ 写进真实仓库。
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mocode-compact-snap-'));
  const sid = `snap-${Date.now()}`;
  const prevRoot = setSandboxRoot(tmpRoot);
  const prevSessionDir = config.sessionDir;
  config.sessionDir = path.join(tmpRoot, '.mocode', 'sessions');
  setCurrentSessionId(sid, tmpRoot);
  const notesPath = getNotesFilePath(sid)!;

  const summaryBody =
    '## Objective\n做 P1+P2\n## Completed\n改完代码\n## In Progress\n写测试\n## Next Steps\n跑验证\n## Key Facts\n- fact';
  const summarize = async () => summaryBody;

  // 主 agent:共享 contextState(缺省 opts.contextState)→ 快照应写入 notes.md。
  // history 构造:旧区须含非 user 组(old-read),否则 user 兜底把唯一旧区组捞回
  // 保留区 → oldGroups 空 → noop-protected,根本走不到摘要。
  const mainHistory: ChatMessage[] = [system('sys')];
  mainHistory.push({ role: 'user', content: 'task' } as ChatMessage);
  appendTool(mainHistory, 'read_file', 'r1', { path: 'a.ts' }, 'x'.repeat(2_000));
  mainHistory.push({ role: 'user', content: 'continue' } as ChatMessage);
  appendTool(mainHistory, 'run_command', 'r2', { command: 'echo ok' }, 'ok');
  const mainResult = await compactHistory(mainHistory, {
    window: 1_200,
    threshold: 100,
    summarize,
  });
  assert.equal(mainResult.reason, 'summarize');
  const notes = fs.readFileSync(notesPath, 'utf8');
  assert.ok(notes.includes('## Compaction Snapshot'), 'notes.md 应出现快照段');
  assert.ok(notes.includes('## In Progress'), '快照含 In Progress');
  assert.ok(notes.includes('写测试'), '快照含进度内容');
  assert.ok(!notes.includes('## Completed'), '快照不含 Completed 段');
  // 不应覆盖出活跃 plan
  assert.equal(readActivePlanTitle(sid), null, '本场景无活跃 plan');

  // 再次压缩:旧快照被整段替换,不累积。
  mainHistory.push({ role: 'user', content: 'again' } as ChatMessage);
  appendTool(mainHistory, 'read_file', 'r2', { path: 'b.ts' }, 'y'.repeat(2_000));
  mainHistory.push({ role: 'user', content: 'continue-2' } as ChatMessage);
  appendTool(mainHistory, 'run_command', 'r2b', { command: 'echo ok2' }, 'ok2');
  await compactHistory(mainHistory, { window: 1_200, threshold: 100, summarize });
  const notes2 = fs.readFileSync(notesPath, 'utf8');
  assert.equal(notes2.split('## Compaction Snapshot').length - 1, 1, '快照段唯一,不累积');

  // 子 agent:独立 contextState → 不写主会话 notes.md。
  fs.writeFileSync(notesPath, '', 'utf8');
  const subHistory: ChatMessage[] = [system('sys')];
  subHistory.push({ role: 'user', content: 'task' } as ChatMessage);
  appendTool(subHistory, 'read_file', 'r3', { path: 'c.ts' }, 'z'.repeat(2_000));
  subHistory.push({ role: 'user', content: 'continue' } as ChatMessage);
  appendTool(subHistory, 'run_command', 'r4', { command: 'echo ok' }, 'ok');
  await compactHistory(subHistory, {
    window: 1_200,
    threshold: 100,
    contextState: createContextState(),
    summarize,
  });
  assert.equal(fs.readFileSync(notesPath, 'utf8'), '', '子 agent 不应写主会话 notes.md');

  setCurrentSessionId(undefined, tmpRoot);
  setSandboxRoot(prevRoot);
  config.sessionDir = prevSessionDir;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ── user 意图结构化保护:逐字通道 + 意图/约束账本 ──────────────────────────

test('extractUserDirectives:意图行/约束行/平凡过滤/fence 与引用跳过', () => {
  const older: ChatMessage[] = [
    { role: 'user', content: '帮我修复登录 bug' } as ChatMessage,
    { role: 'user', content: '继续' } as ChatMessage, // 平凡迭代噪音:过滤
    {
      role: 'user',
      content: '重构解析器\n```\n必须不出现在 fence 里\n```\n> 引用里的不要动配置\n另外:删除前必须先确认',
    } as ChatMessage,
    { role: 'assistant', content: '必须 保持' } as ChatMessage, // 非 user:忽略
    { role: 'user', content: 'Never delete the migrations folder' } as ChatMessage, // 英文约束
  ];
  assert.deepEqual(extractUserDirectives(older), [
    '用户请求: 帮我修复登录 bug',
    '用户请求: 重构解析器',
    '用户约束: 另外:删除前必须先确认',
    '用户约束: Never delete the migrations folder',
  ]);
});

test('extractUserDirectives:约束在首行时以约束行钉住(不重复出意图行)', () => {
  const older: ChatMessage[] = [{ role: 'user', content: '帮我重构 X。另外不要动 tests/ 目录' } as ChatMessage];
  const lines = extractUserDirectives(older);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^用户约束: 帮我重构 X/);
  assert.ok(lines[0]!.includes('不要动 tests/'));
});

test('mergeKeyFacts 三路合并:超预算时按 钉住段 > 账本 > 摘要器新写 的顺序牺牲', () => {
  const pinned = '- 首轮约束:不要用 Any';
  const ledger = '用户约束: 未经确认不得删除文件';
  const model = '- src/a.ts:42 是入口\n- 模型新写的技术事实';
  // 预算只容得下 pinned + ledger:摘要器写的整段牺牲
  const cap = pinned.length + ledger.length + 2;
  const merged = mergeKeyFacts(pinned, ledger, model, cap);
  assert.ok(merged.includes('不要用 Any'), '钉住段(最老)优先保留');
  assert.ok(merged.includes('未经确认不得删除'), '账本行次优先保留');
  assert.ok(!merged.includes('模型新写的技术事实'), '摘要器新写的先被牺牲');
});

test('user 逐字通道:预算内 user 原文绕过摘要器进保留区', async () => {
  // 旧区混排:老约束 user + 大 tool 结果 + 新请求 user;keepBudget 小,尾部只保得住最后一组。
  // 直字通道应把两条 user 原文捞进保留区,摘要器只看得到 tool 组。
  const history: ChatMessage[] = [system()];
  history.push({ role: 'user', content: '不要动 tests/ 目录' } as ChatMessage);
  appendTool(history, 'read_file', 'old-1', { path: 'a.ts' }, 'x'.repeat(8_000));
  history.push({ role: 'user', content: '帮我重构 src/compact.ts' } as ChatMessage);
  appendTool(history, 'read_file', 'old-2', { path: 'b.ts' }, 'y'.repeat(8_000));
  appendTool(history, 'read_file', 'latest', { path: 'c.ts' }, 'ok');
  let olderText = '';
  const result = await compactHistory(history, {
    window: 8_000, // keepBudget=1200(尾部只保 latest 组);verbatim 预算=800
    threshold: 100,
    contextState: createContextState(),
    summarize: async (older) => {
      olderText = older.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
      return '## Completed\n读文件';
    },
  });
  assert.equal(result.reason, 'summarize');
  assert.ok((result.userVerbatimCount ?? 0) >= 1, '至少一条 user 经逐字通道捞回');
  // 两条 user 原文必须逐字在重建后的 history 里(保留区),而不是只活在摘要转述里
  assert.ok(history.some((m) => m.role === 'user' && (m as { content?: unknown }).content === '不要动 tests/ 目录'));
  assert.ok(
    history.some((m) => m.role === 'user' && (m as { content?: unknown }).content === '帮我重构 src/compact.ts'),
  );
  // 摘要器看不到被捞走的 user 原文(绕过摘要 = 结构保证,不依赖 prompt 自觉)
  assert.ok(!olderText.includes('不要动 tests/'));
  assert.ok(!olderText.includes('帮我重构'));
  assertToolCallsHaveProducers(history);
});

test('user 逐字通道:旧区全 user 时整体还原走摘要(不误判 noop)', async () => {
  // 旧区只剩 user 组(尾部被超长 user 吃满 keepBudget):全捞走会让 oldGroups 空 →
  // 上层误判"无可压"。捞空保护应把 user 还原进旧区,照常摘要。
  const history: ChatMessage[] = [system()];
  history.push({ role: 'user', content: '第一个请求' } as ChatMessage);
  history.push({ role: 'user', content: '第二个请求' } as ChatMessage);
  history.push({ role: 'user', content: '第三个请求' } as ChatMessage);
  history.push({ role: 'user', content: 'z'.repeat(4_000) } as ChatMessage); // 超长:吃满 keepBudget
  let olderRoles: string[] = [];
  const result = await compactHistory(history, {
    window: 6_000,
    threshold: 100,
    contextState: createContextState(),
    summarize: async (older) => {
      olderRoles = older.map((m) => m.role);
      return '## Completed\n合并请求';
    },
  });
  assert.equal(result.reason, 'summarize', '旧区全 user 被还原后必须仍走摘要');
  assert.equal(result.userVerbatimCount, 0);
  assert.ok(olderRoles.filter((r) => r === 'user').length >= 3, 'user 原文进入摘要转录');
});

test('user 逐字通道:user 与它那一轮的回答成对进入保留区', async () => {
  // 只捞 user 会让保留区变成「有提问、没回答」,回答原文随旧区被摘要覆盖 ——
  // 会话回放 / 分叉 / 回滚就只剩一串无头提问(桌面端分叉出的副本只有用户消息)。
  const history: ChatMessage[] = [system()];
  history.push({ role: 'user', content: '不要动 tests/ 目录' } as ChatMessage);
  history.push({ role: 'assistant', content: '收到,已确认这条约束。' } as ChatMessage);
  appendTool(history, 'read_file', 'old-1', { path: 'a.ts' }, 'x'.repeat(8_000));
  history.push({ role: 'user', content: '帮我重构 src/compact.ts' } as ChatMessage);
  history.push({ role: 'assistant', content: '已重构完成,见 src/compact.ts。' } as ChatMessage);
  appendTool(history, 'read_file', 'old-2', { path: 'b.ts' }, 'y'.repeat(8_000));
  appendTool(history, 'read_file', 'latest', { path: 'c.ts' }, 'ok');
  let olderText = '';
  const result = await compactHistory(history, {
    window: 8_000, // keepBudget=1200:尾部只保得住 latest 组;逐字预算=800
    threshold: 100,
    contextState: createContextState(),
    summarize: async (older) => {
      olderText = older.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
      return '## Completed\n读文件';
    },
  });
  assert.equal(result.reason, 'summarize');
  // 第一轮的提问在旧区(经逐字通道捞回),第二轮提问本来就在保留区尾部;
  // 两轮的回答都从旧区捞回并与提问配对。
  assert.equal(result.answerVerbatimCount, 2);
  const texts = history.map((m) => (typeof m.content === 'string' ? m.content : ''));
  const user2 = texts.indexOf('帮我重构 src/compact.ts');
  const answer2 = texts.indexOf('已重构完成,见 src/compact.ts。');
  const user1 = texts.indexOf('不要动 tests/ 目录');
  const answer1 = texts.indexOf('收到,已确认这条约束。');
  assert.ok(user1 >= 0 && answer1 >= 0, '第一轮的提问与回答都逐字保留');
  assert.ok(user2 >= 0 && answer2 >= 0, '第二轮的提问与回答都逐字保留');
  assert.ok(user1 < answer1 && answer1 < user2 && user2 < answer2, '配对保持时间顺序');
  // 回答原文绕过摘要器:摘要只看得到 tool 组
  assert.ok(!olderText.includes('已重构完成'));
  assert.ok(!olderText.includes('已确认这条约束'));
  assertToolCallsHaveProducers(history);
});

test('user 逐字通道:超长回答截断后仍与提问成对保留', async () => {
  const longAnswer = `结论:已按方案改完。\n${'细节说明。'.repeat(3_000)}`;
  const history: ChatMessage[] = [system()];
  history.push({ role: 'user', content: '把整个过程说明一下' } as ChatMessage);
  history.push({ role: 'assistant', content: longAnswer } as ChatMessage);
  appendTool(history, 'read_file', 'old-1', { path: 'a.ts' }, 'x'.repeat(8_000));
  appendTool(history, 'read_file', 'latest', { path: 'c.ts' }, 'ok');
  const result = await compactHistory(history, {
    window: 8_000,
    threshold: 100,
    contextState: createContextState(),
    summarize: async () => '## Completed\n读文件',
  });
  assert.equal(result.reason, 'summarize');
  // 提问本来就在保留区尾部,只有回答落在旧区 → 走反向补齐,配对条数记在 answerVerbatimCount。
  assert.equal(result.answerVerbatimCount, 1);
  const kept = history.find(
    (m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('结论:已按方案改完'),
  );
  assert.ok(kept, '回答截断后仍保留(保头保尾)');
  assert.ok((kept!.content as string).length < longAnswer.length, '超长回答被截断');
  assert.ok((kept!.content as string).includes('已截断'), '截断点带标记');
  assertToolCallsHaveProducers(history);
});

test('意图/约束账本:摘要器漏写 Key Facts 时用户请求/约束仍被钉住', async () => {
  // 模拟最差摘要器:完全不写 Key Facts 段(COMPINT 实测摘要器平均只保留 17% 用户约束)。
  // 第一条 user 是贴了长文档的消息(超逐字预算,留旧区)——意图/约束只能靠账本兜底。
  const longBody = 'x'.repeat(3_000);
  const history: ChatMessage[] = [system()];
  history.push({
    role: 'user',
    content: `帮我重构压缩模块\n${longBody}\n不要动 tests/ 目录\n必须保持公开 API 不变`,
  } as ChatMessage);
  appendTool(history, 'read_file', 'r1', { path: 'a.ts' }, 'x'.repeat(6_000));
  history.push({ role: 'user', content: '跑一下测试看看' } as ChatMessage);
  appendTool(history, 'read_file', 'r2', { path: 'b.ts' }, 'y'.repeat(6_000));
  const result = await compactHistory(history, {
    window: 6_000,
    threshold: 100,
    contextState: createContextState(),
    summarize: async () => '## Completed\n读文件', // 无 Key Facts 段:模拟摘要器漏写
  });
  assert.equal(result.reason, 'summarize');
  const summaryText = contentAt(history, 1);
  assert.ok(summaryText.includes('用户请求: 帮我重构压缩模块'), '意图行由抽取器钉住');
  assert.ok(summaryText.includes('用户约束: 不要动 tests/ 目录'), '约束行由抽取器钉住');
  assert.ok(summaryText.includes('必须保持公开 API 不变'), '第二条约束也钉住');
  // 短 user 走逐字通道:原文进保留区,不依赖账本
  assert.ok(history.some((m) => m.role === 'user' && (m as { content?: unknown }).content === '跑一下测试看看'));
});

test('意图/约束账本:跨代钉住,抽取行不再进摘要器', async () => {
  // 连续两代压缩:第一代账本钉住的约束行,第二代不得被再摘要(否则又回到递归衰减)。
  // 首条约束消息贴长文档(超逐字预算 600 token)→ 留旧区,只能靠账本行钉住。
  const longBody = 'x'.repeat(3_000);
  const history: ChatMessage[] = [system()];
  history.push({ role: 'user', content: `未经确认不得删除任何文件\n${longBody}` } as ChatMessage);
  appendTool(history, 'read_file', 'r1', { path: 'a.ts' }, 'x'.repeat(5_000));
  const transcripts: string[] = [];
  for (let gen = 1; gen <= 2; gen++) {
    history.push({ role: 'user', content: `round ${gen}` } as ChatMessage);
    appendTool(history, 'read_file', `r-${gen}`, { path: `f${gen}.ts` }, 'y'.repeat(5_000));
    const result = await compactHistory(history, {
      window: 6_000,
      threshold: 100,
      contextState: createContextState(),
      summarize: async (older) => {
        transcripts.push(older.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n'));
        return '## Completed\nwork'; // 每代都不写 Key Facts:全靠账本
      },
    });
    assert.equal(result.reason, 'summarize', `第 ${gen} 代走摘要`);
    assertToolCallsHaveProducers(history);
  }
  const summaryText = contentAt(history, 1);
  assert.ok(summaryText.includes('未经确认不得删除任何文件'), '约束行两代后仍钉在 Key Facts');
  assert.ok(!transcripts[1]!.includes('未经确认'), '已钉住的抽取行不再喂给摘要器');
});

test('压缩进度事件:start → done 带前后占用,供宿主渲染「已压缩」', async () => {
  const { history } = compactableHistory();
  const events: CompactProgressEvent[] = [];
  const result = await compactHistory(history, {
    window: 100,
    threshold: 100,
    contextState: createContextState(),
    summarize: async () => 'old work summary',
    runtime: { ...defaultCompactionRuntime, onCompactProgress: (event) => events.push(event) },
  });

  assert.equal(result.reason, 'summarize');
  assert.equal(events.length, 2, 'start + done 各一条');
  assert.deepEqual(events[0], { phase: 'start', manual: false, force: false });
  const done = events[1]!;
  assert.equal(done.phase, 'done');
  assert.equal(done.compacted, true);
  assert.equal(done.summarized, true);
  assert.equal(done.reason, 'summarize');
  assert.equal(done.historyRebuilt, true);
  assert.equal(done.estimateBefore, result.estimateBefore);
  assert.equal(done.estimateAfter, result.estimateAfter);
});

test('压缩进度事件:摘要抛错也发 done(failed),否则宿主状态行永远挂着', async () => {
  const { history } = compactableHistory();
  const events: CompactProgressEvent[] = [];
  await assert.rejects(
    compactHistory(history, {
      window: 100,
      threshold: 100,
      contextState: createContextState(),
      summarize: async () => {
        throw new DOMException('This operation was aborted', 'AbortError');
      },
      runtime: { ...defaultCompactionRuntime, onCompactProgress: (event) => events.push(event) },
    }),
    (error: unknown) => (error as { name?: string }).name === 'AbortError',
  );
  assert.equal(events.length, 2);
  const done = events[1]!;
  assert.equal(done.phase, 'done');
  assert.equal(done.failed, true);
  assert.equal(done.aborted, true);
  assert.equal(done.compacted, false);
});

test('压缩进度事件:noop 也发 done 但 compacted=false(宿主据此不留系统行)', async () => {
  const history: ChatMessage[] = [system(), { role: 'user', content: 'current turn' } as ChatMessage];
  const events: CompactProgressEvent[] = [];
  await compactHistory(history, {
    window: 100,
    threshold: 100,
    contextState: createContextState(),
    runtime: { ...defaultCompactionRuntime, onCompactProgress: (event) => events.push(event) },
  });
  assert.equal(events.length, 2);
  const done = events[1]!;
  assert.equal(done.phase, 'done');
  assert.equal(done.compacted, false);
  assert.equal(done.failed, undefined);
});
