/**
 * 图谱碎片化的两个根因与其修复(实体消解 + 主干锚定)。
 *
 * 为什么要单独一个文件:这里断言的不是"某个函数能跑",而是**图谱形状**。
 * 实测旧库 233 实体 / 157 边里 72% 的边两端都是该边新建的实体,83 个连通块、
 * 最大块只占 6.9% —— 图上就是一堆碎点。修复点分散在三处(查找阶梯、跨 scope 复用、
 * 项目根锚定),但验收标准只有一个:同一批写入之后图是不是连成片。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setChatCreateImpl } from '../../src/llm/index.js';
import {
  addTriple,
  canonicalKey,
  ensurePrimaryPerson,
  ensureProjectRoot,
  findEntity,
  graphStats,
  loadScopeGraph,
  PROJECT_ROOT_ID,
  PRIMARY_PERSON_ID,
  upsertEntity,
} from '../../src/memory/graph.js';
import { buildEntityVocabSection, runReflection } from '../../src/memory/reflect.js';

function isolated(fn: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'mocode-dedup-'));
    const homeDir = join(root, 'home');
    const projDir = join(root, 'proj');
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    const home = process.env.HOME;
    const up = process.env.USERPROFILE;
    const cwd = process.cwd();
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.chdir(projDir);
    try {
      await fn();
    } finally {
      __setChatCreateImpl(null);
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      if (up === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = up;
      process.chdir(cwd);
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function sse(content: string | null): AsyncIterable<unknown> {
  return {
    async *[Symbol.asyncIterator]() {
      yield { choices: [{ delta: { content } }] };
      yield { choices: [{ delta: {} }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    },
  };
}

test('canonicalKey: 分隔符与大小写不影响同一性', () => {
  assert.equal(canonicalKey('run_agent_core'), canonicalKey('runAgentCore'));
  assert.equal(canonicalKey('banner-lines'), canonicalKey('bannerlines'));
  assert.equal(canonicalKey('  LLM Adapter '), canonicalKey('llm-adapter'));
  // 不同概念不能被归一掉:少一个词就是另一个实体。
  assert.notEqual(canonicalKey('relation-vocab'), canonicalKey('relation'));
});

test(
  '规范键复用:同一概念的两种拼法只长出一个实体,边接在同一点上',
  isolated(() => {
    const a = upsertEntity('run_agent_core', { scope: 'project' });
    const b = upsertEntity('runAgentCore', { scope: 'project' });
    assert.equal(b.created, false, '第二种拼法应复用既有实体');
    assert.equal(b.id, a.id, '两种拼法必须落到同一个 id');
    assert.equal(loadScopeGraph('project').entities.length, 1);
  }),
);

test(
  '模糊匹配有门槛:短通用名不互相误并,长名同义才复用',
  isolated(() => {
    // 短名(state/notes)信息量不足 → 各建各的,绝不模糊合并。
    upsertEntity('state', { scope: 'project' });
    const notes = upsertEntity('notes', { scope: 'project' });
    assert.equal(notes.created, true, '短通用名不得被模糊合并');
    assert.equal(loadScopeGraph('project').entities.length, 2);

    // 长名 + 同 token 集合 → token Jaccard = 1,复用。
    const long = upsertEntity('memory graph simulation', { scope: 'project' });
    const variant = upsertEntity('simulation memory graph', { scope: 'project' });
    assert.equal(variant.id, long.id, '同 token 集合应复用同一实体');
  }),
);

test(
  '跨 scope 不建副本:同一概念在两张图里只留一份实体',
  isolated(() => {
    // 真 bug 剧本：实体 id 只由名字 slug 得来、与 scope 无关，于是同一概念在两图各存一份，
    // 合并后渲染层按 id 建 Map 互相覆盖 → 永久冻结的假孤点。
    const project = upsertEntity('hangzhou', { scope: 'project' });
    const global = upsertEntity('hangzhou', { scope: 'global' });
    assert.equal(global.created, false, '另一个 scope 已有同一实体时不该再建副本');
    assert.equal(global.id, project.id);
    assert.equal(global.reusedScope, 'project');
    assert.equal(loadScopeGraph('project').entities.filter((e) => e.id === 'hangzhou').length, 1);
    assert.equal(loadScopeGraph('global').entities.filter((e) => e.id === 'hangzhou').length, 0);
    assert.equal(graphStats().duplicateIds, 0, '跨 scope 同 id 副本应为 0');
  }),
);

test(
  'addTriple 标记 orphan:两端都新建 vs 一端已存在',
  isolated(() => {
    ensurePrimaryPerson('万');
    const first = addTriple({ src: 'alpha', relation: 'depends_on', dst: 'beta', scope: 'project' });
    assert.ok(first.ok && first.orphan === true, '两端全新 → 孤岛边');

    // 一端已存在（alpha）：即使 dst 是新的，也不算孤岛。
    const second = addTriple({ src: 'alpha', relation: 'depends_on', dst: 'gamma', scope: 'project' });
    assert.ok(second.ok && second.orphan === undefined, '一端已锚定 → 不是孤岛边');
  }),
);

test(
  'ensureProjectRoot: 固定 id 幂等,并挂到 person-primary 名下',
  isolated(() => {
    ensurePrimaryPerson('万');
    const first = ensureProjectRoot();
    assert.equal(first.id, PROJECT_ROOT_ID);
    assert.equal(first.created, true);
    assert.equal(first.linked, true, '应建出 project-root --part_of--> person-primary');

    const second = ensureProjectRoot();
    assert.equal(second.created, false, '重复调用不新建实体');
    assert.equal(second.linked, false, '重复调用不重复建边');

    const project = loadScopeGraph('project');
    assert.equal(project.entities.filter((e) => e.id === PROJECT_ROOT_ID).length, 1);
    const link = project.edges.find(
      (e) => !e.invalidAt && e.src === PROJECT_ROOT_ID && e.dst === PRIMARY_PERSON_ID && e.relation === 'part_of',
    );
    assert.ok(link, 'project-root 必须与 person-primary 相连');
  }),
);

test(
  'ensureProjectRoot: 没有 person-primary 时不造悬空端点',
  isolated(() => {
    const r = ensureProjectRoot();
    assert.equal(r.created, true);
    assert.equal(r.linked, false, '目标不存在时不建边');
    assert.equal(loadScopeGraph('project').edges.length, 0);
  }),
);

test(
  '实体词表:把既有实体名摆给模型,含项目根与高连接度实体',
  isolated(() => {
    ensurePrimaryPerson('万');
    ensureProjectRoot();
    addTriple({ src: PROJECT_ROOT_ID, relation: 'uses', dst: 'zod', scope: 'project' });
    addTriple({ src: 'zod', relation: 'used_by', dst: 'tool-schema', scope: 'project' });

    const section = buildEntityVocabSection('user: 我们讨论 zod 的 schema 生成', 10);
    // 词表列的是**实体名**（模型在 triples 里要复用的就是它），项目根的显示名取自目录名。
    const rootName = loadScopeGraph('project').entities.find((e) => e.id === PROJECT_ROOT_ID)!.name;
    assert.match(
      section,
      new RegExp(rootName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      '项目根必须在词表里(否则模型不知道能往哪挂)',
    );
    assert.match(section, /zod/, '转录里提到的实体必须出现');
    // 被提及的实体排序优先于只靠度数的——模型正要写它。
    const zodLine = section.indexOf('- zod');
    const rootLine = section.indexOf(`- ${rootName}`);
    assert.ok(zodLine >= 0 && rootLine >= 0);
    assert.ok(zodLine < rootLine, '转录提及的实体应排在前面');
  }),
);

test(
  '实体词表:空图给出明确提示而非空串',
  isolated(() => {
    // 空串会让 prompt 里出现一个空段落,模型无从判断是"没有"还是"没给"。
    const section = buildEntityVocabSection('user: hi');
    assert.match(section, /empty/i);
  }),
);

test(
  '反思用词表锚定后孤岛率显著下降(端到端)',
  isolated(async () => {
    ensurePrimaryPerson('万');
    // 先造一条主干。
    addTriple({ src: PROJECT_ROOT_ID, relation: 'uses', dst: 'mocode', scope: 'project' });

    const plan = JSON.stringify({
      saves: [],
      updates: [],
      forgets: [],
      triples: [
        // 复用已有实体名 → 接进主干,不是孤岛。
        { src: 'project-root', relation: 'uses', dst: 'vitest', fact: '项目使用 vitest' },
        // 两端全新 → 孤岛(保留但计数)。
        { src: 'sandbox-a', relation: 'depends_on', dst: 'sandbox-b', fact: '互相依赖' },
      ],
      profile: [],
    });
    __setChatCreateImpl(async () => sse(plan));
    const r = await runReflection('user: 我们在讨论 vitest 与 sandbox');
    assert.equal(r.error, undefined);
    assert.equal(r.triples, 2);
    assert.equal(r.orphanTriples, 1, '只有两端全新的那条计为孤岛');
    assert.equal(r.orphanTriples! < r.triples!, true, '锚定确实生效');

    // 端到端形状:vitest 应该与 project-root 相连,而不是自成一块。
    const vitest = findEntity('vitest');
    assert.ok(vitest, 'vitest 实体应存在');
    const project = loadScopeGraph('project');
    const attached = project.edges.some(
      (e) => !e.invalidAt && (e.src === vitest!.id || e.dst === vitest!.id) && e.src === PROJECT_ROOT_ID,
    );
    assert.ok(attached, 'vitest 应接在 project-root 上(复用词表名而非新起一个点)');
  }),
);

test(
  '结构指标:连通块 / 最大块 / 孤立点 / 纯孤岛边',
  isolated(() => {
    ensurePrimaryPerson('万');
    ensureProjectRoot();
    // 一根主干：project-root → a → b
    addTriple({ src: PROJECT_ROOT_ID, relation: 'uses', dst: 'a', scope: 'project' });
    addTriple({ src: 'a', relation: 'depends_on', dst: 'b', scope: 'project' });
    // 一条纯孤岛边：x ↔ y
    addTriple({ src: 'x', relation: 'related_to', dst: 'y', scope: 'project' });

    const s = graphStats().structure;
    const project = loadScopeGraph('project');
    // global 侧有 person-primary（孤立点），project 侧有 5 个实体。
    assert.equal(project.entities.length, 5);
    assert.equal(s.orphanEdges, 1, '只有 x-y 这条两端度数都是 1');
    assert.ok(s.components >= 2, '主干与孤岛至少两块');
    // 主干是 person-primary + project-root + a + b：project-root --part_of--> person-primary
    // 这条边本身就跨 scope，所以合并后的连通块是 4 个点 —— 正是「人 → 项目 → 模块」这条脊。
    assert.equal(s.largestComponent, 4, '主干是 person-primary/project-root/a/b');
    assert.ok(s.largestComponentRatio > 0 && s.largestComponentRatio < 1);
  }),
);
