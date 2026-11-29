/**
 * M0 反思止血护栏:
 *  - parsePlan:代码围栏(多块取最后)、尾逗号容错、null/非法返 null
 *  - runReflection:首轮不可解析 → 一次修复式重试;重试成功则正常落地;两轮都坏 →
 *    parse-failed 且带 rawParseFailure(不再无声丢整轮)
 * 隔离:chdir + 临时 HOME/USERPROFILE,使 global/project memory 与 memory.log 都落在 tmp,
 * 绝不让 gcMemories 触碰开发者真实记忆库。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setChatCreateImpl, type ChatMessage } from '../../src/llm/index.js';
import { withCurrentSessionIdProvider } from '../../src/session/state.js';
import {
  runReflection,
  parsePlan,
  reflectOnExit,
  formatReflectResult,
  __resetReflectThrottleForTests,
} from '../../src/memory/reflect.js';
import { appendPendingCandidates } from '../../src/memory/pending.js';
import { saveEntry } from '../../src/memory/store.js';
import { __resetAdoptionFeedbackCacheForTests } from '../../src/memory/adoption-feedback.js';
import { adoptionStats, recordMemoryDelivery } from '../../src/memory/adoption.js';
import { ensureProjectRoot, importGraphPart, loadScopeGraph, projectSpineIds } from '../../src/memory/graph.js';
import { readAudit } from '../../src/memory/audit.js';

function sse(content: string | null): AsyncIterable<unknown> {
  return {
    async *[Symbol.asyncIterator]() {
      yield { choices: [{ delta: { content } }] };
      yield { choices: [{ delta: {} }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    },
  };
}

function isolated<T>(fn: () => Promise<T>): () => Promise<T> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'mocode-reflect-'));
    const cwd = process.cwd();
    const home = process.env.HOME;
    const up = process.env.USERPROFILE;
    process.chdir(root);
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    try {
      return await fn();
    } finally {
      __setChatCreateImpl(null);
      process.chdir(cwd);
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      if (up === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = up;
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('parsePlan: 多围栏取最后块、剥尾逗号、正常 JSON', () => {
  assert.ok(parsePlan('```json\n{"saves":[]}\n```'));
  const multi = '前文\n```json\n{"saves":[{"name":"old"}]}\n```\n后文\n```\n{"saves":[],"triples":[],}\n```';
  const p = parsePlan(multi);
  assert.ok(p);
  assert.deepEqual(p!.saves, []);
  assert.ok(parsePlan('前缀 {"updates":[]} 后缀'));
  assert.equal(parsePlan(null), null);
  assert.equal(parsePlan('完全不是 JSON'), null);
});

test(
  'runReflection: 首轮坏 JSON 触发一次修复重试,重试返回空计划 → 成功不报错',
  isolated(async () => {
    let calls = 0;
    __setChatCreateImpl(async () => {
      calls++;
      return calls === 1 ? sse('我先想想……(无 JSON)') : sse('{"saves":[],"updates":[],"forgets":[],"triples":[]}');
    });
    const r = await runReflection('user: hi');
    assert.equal(calls, 2, '应恰好重试一次');
    assert.equal(r.error, undefined);
    assert.equal(r.repairAttempted, true);
    assert.equal(r.saves, 0);
  }),
);

test(
  'runReflection: 首轮合法不重试',
  isolated(async () => {
    let calls = 0;
    __setChatCreateImpl(async () => {
      calls++;
      return sse('{"saves":[],"updates":[],"forgets":[],"triples":[]}');
    });
    const r = await runReflection('user: hi');
    assert.equal(calls, 1);
    assert.equal(r.repairAttempted, undefined);
    assert.equal(r.error, undefined);
  }),
);

test(
  '反思用真实静态引用和文件归属接回相关旧组件，保留旧边且可重复运行',
  isolated(async () => {
    const ts = '2026-11-25T00:00:00.000Z';
    const scope = 'project' as const;
    const entity = (id: string, name: string) => ({
      id,
      name,
      scope,
      aliases: [],
      summary: '',
      createdAt: ts,
      updatedAt: ts,
    });
    const edge = (id: string, src: string, dst: string, relation: string) => ({
      id,
      src,
      dst,
      relation,
      scope,
      fact: '历史事实',
      validAt: ts,
      invalidAt: null,
      sourceEntry: null,
    });
    mkdirSync('src');
    mkdirSync('docs');
    writeFileSync(
      'src/entry.ts',
      [
        "export * from './legacy.js';",
        "// import './commented.js';",
        'const sample = "import \'./commented.js\';";',
        "import './ambiguous.js';",
      ].join('\n'),
    );
    writeFileSync('src/js-entry.js', "import './ts-only.js';");
    for (const file of [
      'src/legacy.ts',
      'src/commented.ts',
      'src/ambiguous.ts',
      'src/ambiguous.js',
      'src/ts-only.ts',
      'docs/release.md',
    ]) {
      writeFileSync(file, '');
    }
    ensureProjectRoot();
    const legacy = [
      edge('entry-root', 'entry', 'project-root', 'part_of'),
      edge('js-entry-root', 'js-entry', 'project-root', 'part_of'),
      edge('legacy-fact', 'legacy-module', 'legacy', 'implemented_in'),
      edge('comment-fact', 'comment-module', 'comment-file', 'implemented_in'),
      edge('ambiguous-fact', 'ambiguous-module', 'ambiguous-file', 'implemented_in'),
      edge('ts-only-fact', 'ts-only-module', 'ts-only-file', 'implemented_in'),
      edge('doc-fact', 'release-notes', 'release-doc', 'documented_in'),
      edge('missing-fact', 'missing-module', 'missing-file', 'implemented_in'),
    ];
    importGraphPart(
      [
        entity('entry', 'src/entry.ts'),
        entity('js-entry', 'src/js-entry.js'),
        entity('legacy-module', 'legacy-module'),
        entity('legacy', 'src/legacy.ts'),
        entity('comment-module', 'comment-module'),
        entity('comment-file', 'src/commented.ts'),
        entity('ambiguous-module', 'ambiguous-module'),
        entity('ambiguous-file', 'src/ambiguous.ts'),
        entity('ts-only-module', 'ts-only-module'),
        entity('ts-only-file', 'src/ts-only.ts'),
        entity('release-notes', 'release-notes'),
        entity('release-doc', 'docs/release.md'),
        entity('missing-module', 'missing-module'),
        entity('missing-file', 'src/missing.ts'),
      ],
      legacy,
    );
    let calls = 0;
    __setChatCreateImpl(async () => {
      calls++;
      return sse('{"triples":[]}');
    });
    const transcript = 'user: 核对 src/entry.ts 和 src/js-entry.js，并看看 release-notes 和 missing-module。';
    const first = await withCurrentSessionIdProvider(
      () => 'revisit-session',
      () => runReflection(transcript),
    );
    assert.equal(first.revisitedGraphLinks, 2);
    assert.match(formatReflectResult(first), /接回图谱2/);
    assert.equal(calls, 1);
    const graph = loadScopeGraph(scope);
    assert.deepEqual(
      graph.edges.filter((item) => legacy.some(({ id }) => id === item.id)),
      legacy,
    );
    const observed = graph.edges.find(
      (item) => item.src === 'entry' && item.dst === 'legacy' && item.relation === 'depends_on',
    );
    assert.equal(observed?.prov, 'tool_observed');
    assert.equal(observed?.sourceSession, 'revisit-session');
    assert.match(observed!.fact, /src\/entry\.ts.*src\/legacy\.ts/);
    const rooted = projectSpineIds(graph);
    assert.ok(rooted.has('legacy-module') && rooted.has('release-notes'));
    assert.ok(!rooted.has('comment-module') && !rooted.has('ambiguous-module') && !rooted.has('missing-module'));
    assert.ok(!rooted.has('ts-only-module'));
    assert.ok(readAudit().some((event) => event.ids?.includes(observed!.id)));

    const second = await runReflection(transcript);
    assert.equal(second.revisitedGraphLinks, undefined);
    assert.deepEqual(loadScopeGraph(scope), graph);
  }),
);

test(
  'runReflection: 两轮都不可解析 → parse-failed 且 rawParseFailure 留证',
  isolated(async () => {
    __setChatCreateImpl(async () => sse('依然没有结构化输出'));
    const r = await runReflection('user: hi');
    assert.equal(r.error, 'parse-failed');
    assert.equal(r.repairAttempted, true);
    assert.ok(r.rawParseFailure && r.rawParseFailure.length > 0);
  }),
);

test(
  'runReflection: content=null(推理模型只吐 reasoning)→ 重试,仍 null 时指纹写明 content=null',
  isolated(async () => {
    __setChatCreateImpl(async () => sse(null));
    const r = await runReflection('user: hi');
    assert.equal(r.error, 'parse-failed');
    assert.match(r.rawParseFailure ?? '', /content=null/);
  }),
);

test(
  'runReflection: 后台重试预算收紧到 3 次——后端持续失败不再打满 60s 超时',
  isolated(async () => {
    // 回归:默认交互式预算 10 次、退避累计 ≈61s,恰好打满反思 60s 超时,状态栏只剩
    // 含义不明的 AbortError。连接类错误首次重试零等待,3 次预算应在毫秒级耗尽。
    let calls = 0;
    __setChatCreateImpl(async () => {
      calls++;
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      });
    });
    const startedAt = Date.now();
    const r = await runReflection('user: hi');
    assert.equal(calls, 3, '反思只允许 1 次初始 + 2 次重试');
    assert.ok(Date.now() - startedAt < 5_000, '远小于 60s 超时');
    assert.ok(r.error, '持续失败仍以错误收尾,但不再是裸 AbortError');
    assert.doesNotMatch(r.error ?? '', /AbortError|This operation was aborted/);
  }),
);

test(
  'runReflection: 外部 signal 中断 → 归类为可读的反思超时,而非 AbortError 文案',
  isolated(async () => {
    __setChatCreateImpl((_body, opts) => {
      // 模拟一个挂住的请求:signal 到期时底层 fetch 抛裸 AbortError。
      return new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('This operation was aborted', 'AbortError')),
          { once: true },
        );
      });
    });
    // 必须用**被引用的** timer 驱动 abort,不能用 AbortSignal.timeout:后者的底层定时器是
    // unref() 的,事件循环一旦没有别的东西撑着(CI 全量单进程跑到这里就是这种情况)它永远
    // 不触发,测试以「Promise resolution is still pending but the event loop has already
    // resolved」挂死,并把其后 500 个用例一并 cancelled(exit code 1)。
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 50);
    try {
      const r = await runReflection('user: hi', ac.signal);
      assert.match(r.error ?? '', /^反思超时/, `应归类为反思超时,实际: ${r.error}`);
    } finally {
      clearTimeout(timer);
    }
  }),
);
// ── 退出兜底反思 ────────────────────────────────────────────────────────────
//
// 背景:自动反思挂在下轮 cadence 上(turnCount % reflectEveryN),实测真实用法是
// 一次会话 1–2 个用户轮 → 永远到不了 cadence,记忆写入整体停摆。退出是短会话唯一
// 能确保发生的边界,故补 reflectOnExit。

const LONG_TRANSCRIPT = 'user: ' + '我们来讨论一下记忆系统到底应该怎么做比较合适'.repeat(2) + '\nassistant: 好';

/** 临时打开记忆开关:reflectOnExit 与 kickoffReflection 共用同一套门控。 */
async function withMemoryEnabled<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.MEMORY_ENABLED;
  process.env.MEMORY_ENABLED = 'true';
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.MEMORY_ENABLED;
    else process.env.MEMORY_ENABLED = prev;
  }
}

test(
  'reflectOnExit: 本会话从未反思过 → 退出时同步补跑一次',
  isolated(async () => {
    const prevAuto = process.env.AUTO_REFLECT;
    delete process.env.AUTO_REFLECT;
    await withMemoryEnabled(async () => {
      let calls = 0;
      __setChatCreateImpl(async () => {
        calls++;
        return sse('{"saves":[],"updates":[],"forgets":[],"triples":[]}');
      });
      try {
        __resetReflectThrottleForTests();
        await reflectOnExit(LONG_TRANSCRIPT);
        assert.equal(calls, 1, '短会话退出应补一次反思');
      } finally {
        __resetReflectThrottleForTests();
        if (prevAuto === undefined) delete process.env.AUTO_REFLECT;
        else process.env.AUTO_REFLECT = prevAuto;
      }
    });
  }),
);

test(
  'reflectOnExit: 已反思过(含自动触发) → 不重复花第二次调用',
  isolated(async () => {
    await withMemoryEnabled(async () => {
      let calls = 0;
      __setChatCreateImpl(async () => {
        calls++;
        return sse('{"saves":[],"updates":[],"forgets":[],"triples":[]}');
      });
      try {
        __resetReflectThrottleForTests();
        await reflectOnExit(LONG_TRANSCRIPT); // 第一次:补跑
        await reflectOnExit(LONG_TRANSCRIPT); // 第二次:已被标记,不再发起
        assert.equal(calls, 1, '同一会话只补一次');
      } finally {
        __resetReflectThrottleForTests();
      }
    });
  }),
);

test(
  'reflectOnExit: 用户原话不足阈值 → 不发起请求',
  isolated(async () => {
    await withMemoryEnabled(async () => {
      let calls = 0;
      __setChatCreateImpl(async () => {
        calls++;
        return sse('{"saves":[],"updates":[],"forgets":[],"triples":[]}');
      });
      try {
        __resetReflectThrottleForTests();
        await reflectOnExit('assistant: [tool_call]\nuser: 嗯');
        assert.equal(calls, 0, '纯工具轮/一句话轮没有可记的东西');
      } finally {
        __resetReflectThrottleForTests();
      }
    });
  }),
);
test(
  'reflectOnExit: 后端挂住时按退出预算掐断,不把 Ctrl+C 卡满 60s 反思超时',
  isolated(async () => {
    // 退出路径必须自带上限:反思默认预算是 60s(REFLECT_TIMEOUT_MS),那是给后台用的,
    // 用户在终端前等着退出时等于卡死。这里把预算调到最小 1s,验证确实按它掐断。
    const prevWait = process.env.MOCODE_EXIT_REFLECT_WAIT_MS;
    process.env.MOCODE_EXIT_REFLECT_WAIT_MS = '1000';
    await withMemoryEnabled(async () => {
      __setChatCreateImpl((_body, opts) => {
        // 模拟一个没有响应的后端:只有 abort 才会让它结束。
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('This operation was aborted', 'AbortError')),
            { once: true },
          );
        });
      });
      try {
        __resetReflectThrottleForTests();
        const startedAt = Date.now();
        await reflectOnExit(LONG_TRANSCRIPT);
        const elapsed = Date.now() - startedAt;
        assert.ok(elapsed >= 900, `应当真的等过预算,实际只用了 ${elapsed}ms`);
        assert.ok(elapsed < 5_000, `不得被 60s 反思超时拖住,实际 ${elapsed}ms`);
      } finally {
        __resetReflectThrottleForTests();
        if (prevWait === undefined) delete process.env.MOCODE_EXIT_REFLECT_WAIT_MS;
        else process.env.MOCODE_EXIT_REFLECT_WAIT_MS = prevWait;
      }
    });
  }),
);

test(
  'R19:反思复用既有调用裁决真实送达，伪造 id 不会入账',
  isolated(async () => {
    const delivery = recordMemoryDelivery('reflection-memory', 'turn_recall');
    assert.ok(delivery);
    let calls = 0;
    let prompt = '';
    __setChatCreateImpl(async (params) => {
      calls++;
      const messages = (params as unknown as { messages: ChatMessage[] }).messages;
      prompt = messages.map((message) => String(message.content ?? '')).join('\n');
      return sse(
        JSON.stringify({
          saves: [],
          updates: [],
          forgets: [],
          triples: [],
          adoptions: [
            { deliveryId: delivery, verdict: 'adopted', reason: '后续工具动作遵循了提醒' },
            { deliveryId: 'forged', verdict: 'adopted' },
          ],
        }),
      );
    });

    const result = await runReflection('user: 后续调用已经按提醒执行');
    assert.equal(calls, 1, '采纳评估不得额外发起模型调用');
    assert.match(prompt, new RegExp(`deliveryId=${delivery}`));
    assert.equal(result.adoptionsEvaluated, 1);
    assert.equal(adoptionStats().adopted, 1);
    assert.equal(adoptionStats().pending, 0);
  }),
);

test(
  'R13:反思摘要报出压缩候选消费量，未消费时不出现该字段',
  isolated(async () => {
    // 未消费(pendingConsumed undefined)→ 不输出,避免常态多一个恒为 0 的噪声字段。
    const quiet = formatReflectResult({
      ts: new Date().toISOString(),
      saves: 0,
      updates: 0,
      forgets: 0,
      triples: 0,
      gcDecayed: 0,
      gcCapped: 0,
      gcGced: 0,
    });
    assert.doesNotMatch(quiet, /压缩候选/);

    // 真实消费一轮:摘要必须带上条数,否则日志里「队列空」与「通道没产出」无法区分
    // (实测就是这样把一条正常运转的通道误判成没通电的)。
    appendPendingCandidates([
      { kind: 'pitfall', text: 'R13 观测缺口:看不到消费量' },
      { kind: 'decision', text: '候选消费量进反思摘要' },
    ]);
    __setChatCreateImpl(async () => sse('{"saves":[],"updates":[],"forgets":[],"triples":[]}'));
    const r = await runReflection('user: hi');
    assert.equal(r.pendingConsumed, 2);
    assert.match(formatReflectResult(r), /压缩候选2/);
  }),
);
// ── R1.5.4 补 trigger 的驱动信号 ────────────────────────────────────────────
//
// 背景:提示词⑪从 R1.5 起就允许「事后用 updates 补 trigger」,但真实库 58/95 条带
// trigger 之后就不再增长——因为样本里只写「(缺,可借 updates 补)」,模型没有任何证据
// 说明这条记忆真的会在某个场景反复出现,于是永远不去补。
//
// 采纳账本恰好有这份证据:同一条被投递 N 次 = 它多次被判定与本轮问题相关。
// 这里钉三件事:高投递的缺 trigger 条目会被捞进样本且写出次数、投递不足门槛的不提、
// 已有 trigger 的不出现该提示。

test(
  'R1.5.4:被反复投递却缺 trigger 的条目进反思样本并带投递次数',
  isolated(async () => {
    const gap = saveEntry({
      name: 'gap-note',
      summary: '压缩前必须先切候选再封顶',
      body: '顺序反了会整段被截掉',
      type: 'pitfall',
    });
    assert.ok(gap.ok);
    const gapId = (gap as { ok: true; id: string }).id;

    const covered = saveEntry({
      name: 'covered-note',
      summary: '已有条件的坑',
      body: '正文',
      type: 'pitfall',
      trigger: '构造工具 schema 发给 dashscope 时',
    });
    assert.ok(covered.ok);
    const coveredId = (covered as { ok: true; id: string }).id;

    // 账本:gap 投递 3 次(达到门槛),covered 也投递 3 次但已有 trigger。
    mkdirSync(join(process.cwd(), '.mocode'), { recursive: true });
    const rows = [gapId, gapId, gapId, coveredId, coveredId, coveredId].map((id, i) => ({
      id: `row-${i}`,
      at: new Date().toISOString(),
      memoryId: id,
      channel: 'turn_recall',
      kind: 'delivered',
    }));
    writeFileSync(
      join(process.cwd(), '.mocode', 'memory-adoption.jsonl'),
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );
    __resetAdoptionFeedbackCacheForTests();

    let prompt = '';
    __setChatCreateImpl(async (params) => {
      const messages = (params as unknown as { messages: ChatMessage[] }).messages;
      prompt = messages.map((m) => String(m.content ?? '')).join('\n');
      return sse('{"saves":[],"updates":[],"forgets":[],"triples":[]}');
    });
    await runReflection('user: 这次又碰到了压缩候选被截断的问题');

    assert.ok(prompt.includes(gapId), '缺 trigger 的条目必须进样本');
    assert.match(prompt, /已被投递 3 次/, `应写出投递次数当证据,实际片段: ${prompt.slice(0, 800)}`);
    assert.ok(
      !new RegExp(`${coveredId}[^\\n]*\\n[\\s\\S]{0,200}已被投递`).test(prompt),
      '已有 trigger 的条目不应再出现「缺 trigger」提示',
    );
  }),
);

test(
  'R1.5.4:投递次数不到门槛(1–2 次)不提「反复相关」,只保留可补提示',
  isolated(async () => {
    const thin = saveEntry({
      name: 'thin-note',
      summary: '只碰到过一次的条件',
      body: '正文',
      type: 'decision',
    });
    assert.ok(thin.ok);
    const thinId = (thin as { ok: true; id: string }).id;

    mkdirSync(join(process.cwd(), '.mocode'), { recursive: true });
    const rows = [thinId, thinId].map((id, i) => ({
      id: `thin-${i}`,
      at: new Date().toISOString(),
      memoryId: id,
      channel: 'turn_recall',
      kind: 'delivered',
    }));
    writeFileSync(
      join(process.cwd(), '.mocode', 'memory-adoption.jsonl'),
      rows.map((r) => JSON.stringify(r)).join('\n') + '\n',
      'utf8',
    );
    __resetAdoptionFeedbackCacheForTests();

    let prompt = '';
    __setChatCreateImpl(async (params) => {
      const messages = (params as unknown as { messages: ChatMessage[] }).messages;
      prompt = messages.map((m) => String(m.content ?? '')).join('\n');
      return sse('{"saves":[],"updates":[],"forgets":[],"triples":[]}');
    });
    await runReflection('user: 一次普通的会话');

    assert.ok(prompt.includes(thinId), '2 次投递的条目仍按原有取样规则在第 3 桶外,但可在前两桶出现');
    assert.ok(!/已被投递 \d+ 次/.test(prompt), `2 次不足以说「反复相关」: ${prompt.slice(0, 600)}`);
  }),
);
