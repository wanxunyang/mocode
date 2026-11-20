/**
 * R1.2 / R1.4:global 条目 → 画像边的双向通道。
 *
 * 这条通道补的是一个真实存在的断层:global 条目与画像边本来是两条互不相通的轨道——
 * 条目进 Memory Index(可检索、会衰减),画像边进 About you(每轮常驻)。真实库长期
 * 停在「13 条 active global 条目,其中 0 条进 About you」,于是用户说了十次的事仍然
 * 只算「一条记录」。
 *
 * 这里钉四件事:
 *  1. 只有 global 的 fact/feedback 可提升(project 会污染人设);
 *  2. 提升走 `prov:'user_said'` → 立刻达到 L2,进入 About you,并带 `sourceEntry` 出处;
 *  3. 提升后该条目从「可提升」列表消失(重复提议会让用户以为没生效);
 *  4. 降级(devote)只是退回候选:边仍 active、仍可翻案,必须同时清 evidence——
 *     否则靠 3 次印证自动转正的边单改 prov 后仍判内化,降级等于没发生。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveEntry, __resetPendingRecallForTests } from '../../src/memory/store.js';
import {
  buildAboutYouSection,
  listInternalizedProfile,
  listProfileCandidates,
  listPromotableEntries,
  promoteEntryToProfile,
  __resetPersonaInitForTests,
} from '../../src/memory/persona.js';
import {
  addTriple,
  voteEdge,
  demoteProfileEdge,
  ensurePrimaryPerson,
  PRIMARY_PERSON_ID,
  loadScopeGraph,
} from '../../src/memory/graph.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';

/** home 与 cwd 必须分离,否则 loadAll 会把同一个文件当 global 和 project 读两遍。 */
function isolated(fn: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'mocode-promote-'));
    const homeDir = join(root, 'home');
    const projDir = join(root, 'proj');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    const home = process.env.HOME;
    const up = process.env.USERPROFILE;
    const cwd = process.cwd();
    const memEnv = process.env.MEMORY_ENABLED;
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.MEMORY_ENABLED = 'true';
    process.chdir(projDir);
    const prevRoot = setSandboxRoot(projDir);
    __resetPersonaInitForTests();
    try {
      await fn();
    } finally {
      __resetPendingRecallForTests();
      __resetPersonaInitForTests();
      setSandboxRoot(prevRoot);
      process.chdir(cwd);
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      if (up === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = up;
      if (memEnv === undefined) delete process.env.MEMORY_ENABLED;
      else process.env.MEMORY_ENABLED = memEnv;
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function seed(
  name: string,
  opts: { type?: 'fact' | 'feedback' | 'reference'; scope?: 'global' | 'project' } = {},
): string {
  const r = saveEntry({
    name,
    summary: `${name} 的摘要`,
    body: `${name} 的正文`,
    type: opts.type ?? 'fact',
    scope: opts.scope ?? 'global',
  });
  assert.ok(r.ok, `fixture 写入失败:${JSON.stringify(r)}`);
  return (r as { ok: true; id: string }).id;
}

test(
  'listPromotableEntries: 只列 global 的 fact/feedback,project 与 reference 不列',
  isolated(() => {
    ensurePrimaryPerson('万');
    seed('global-fact-one');
    seed('global-feedback-one', { type: 'feedback' });
    seed('global-reference-one', { type: 'reference' });
    seed('project-fact-one', { scope: 'project' });

    const got = listPromotableEntries(10)
      .map((p) => p.entry.name)
      .sort();
    assert.deepEqual(got, ['global-fact-one', 'global-feedback-one']);
    // 建议关系按类型推导:feedback 是硬性要求 → constraint。
    const fb = listPromotableEntries(10).find((p) => p.entry.name === 'global-feedback-one');
    assert.equal(fb?.suggestedRelation, 'constraint');
  }),
);

test(
  'promoteEntryToProfile: 以 user_said 落库 → 立刻进 About you,并带 sourceEntry 出处',
  isolated(() => {
    ensurePrimaryPerson('万');
    const id = seed('user-speaks-chinese');
    const r = promoteEntryToProfile(id);
    assert.ok(r.ok, `提升失败:${JSON.stringify(r)}`);

    // 直接内化(用户显式动作 = 亲述),不等印证。
    const section = buildAboutYouSection(true);
    assert.match(section, /user-speaks-chinese 的摘要/, '提升后应常驻 About you');
    const internalized = listInternalizedProfile();
    assert.equal(internalized.length, 1);

    // 出处必须落在边上:删了条目就再也回答不了「凭什么是这条进了人设」。
    const g = loadScopeGraph('global');
    const edge = g.edges.find((e) => e.id === (r as { edgeId: string }).edgeId);
    assert.equal(edge?.sourceEntry, id);
    assert.equal(edge?.prov, 'user_said');
    assert.equal(edge?.src, PRIMARY_PERSON_ID);
  }),
);

test(
  'promoteEntryToProfile: 提升后不再出现在可提升列表(否则用户以为没生效)',
  isolated(() => {
    ensurePrimaryPerson('万');
    const id = seed('only-once');
    assert.equal(listPromotableEntries(10).length, 1);
    assert.ok(promoteEntryToProfile(id).ok);
    assert.equal(listPromotableEntries(10).length, 0);
  }),
);

test(
  'promoteEntryToProfile: project 条目 / episode 外的一切非 global 一律拒绝',
  isolated(() => {
    ensurePrimaryPerson('万');
    const projId = seed('project-only', { scope: 'project' });
    const r = promoteEntryToProfile(projId);
    assert.equal(r.ok, false);
    assert.equal((r as { reason: string }).reason, 'project-entry');
    assert.equal(promoteEntryToProfile('does-not-exist').ok, false);
  }),
);

test(
  'demoteProfileEdge: 退回候选而非失效,About you 消失但仍可翻案',
  isolated(() => {
    ensurePrimaryPerson('万');
    const id = seed('user-has-hobby-hiking');
    const promoted = promoteEntryToProfile(id);
    assert.ok(promoted.ok);
    const edgeId = (promoted as { edgeId: string }).edgeId;
    assert.match(buildAboutYouSection(true), /user-has-hobby-hiking 的摘要/);

    const d = demoteProfileEdge(edgeId);
    assert.ok(d.ok, `降级失败:${JSON.stringify(d)}`);
    assert.equal(buildAboutYouSection(true), '');
    // 关键:边仍 active,所以它出现在候选列表里(与 /memory drop 的失效不同)。
    const cands = listProfileCandidates();
    assert.equal(cands.length, 1);
    assert.equal(cands[0]!.edge.id, edgeId);
    const g = loadScopeGraph('global');
    assert.equal(g.edges.find((e) => e.id === edgeId)?.invalidAt, null, '降级不是删除');
  }),
);

test(
  'demoteProfileEdge: 归零 evidence(否则靠 3 次印证自动转正的边降级无效)',
  isolated(() => {
    ensurePrimaryPerson('万');
    // 造一条「靠行为印证自动转正」的边:prov=reflection 但 confirmed=3。
    const r = addTriple({
      src: PRIMARY_PERSON_ID,
      relation: 'prefers',
      dst: 'short-answers',
      fact: '偏好简短回复',
      scope: 'global',
      prov: 'reflection',
      confidence: 0.4,
    });
    assert.ok(r.ok);
    const edgeId = (r as { edgeId: string }).edgeId;
    voteEdge(edgeId, 'confirm');
    voteEdge(edgeId, 'confirm');
    voteEdge(edgeId, 'confirm');
    assert.equal(listInternalizedProfile().length, 1, '前置:3 次印证已自动转正');

    assert.ok(demoteProfileEdge(edgeId).ok);
    assert.equal(listInternalizedProfile().length, 0, '降级必须同时清 evidence');
  }),
);
