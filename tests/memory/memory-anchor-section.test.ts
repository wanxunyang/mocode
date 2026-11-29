/**
 * R7.5 Markdown 小节级锚点。
 *
 * 为什么需要它:整篇文档一个 contentHash,文档一改就整条标脏。`design-notes/` 这类
 * 真源一天改十次,于是锚点永远亮着 STALE-CODE——**常年亮着的标记等于没有标记**,
 * 模型会学会无视它。锚到小节之后,「别的章节改了」不再算脏。
 *
 * 这份测试钉的是四条边界:
 *  1. 改别的章节 → **fresh**(这是本特性的全部价值,必须钉死);
 *  2. 改本节正文 / 本节标题改名 → **stale / missing**,不能被上一档的宽松吃掉;
 *  3. 找不到小节 → **拒绝写入**,绝不退化成整篇(退化看起来正常,但语义已被换掉);
 *  4. 同文件多小节可共存、嵌套路径能定位、超长小节拒绝而非截断。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_SECTION_LINES,
  anchorLabel,
  buildAnchor,
  buildAnchors,
  evaluateAnchor,
  evaluateAnchorsAgainst,
  extractSectionFragment,
  __resetAnchorCacheForTests,
  type MemoryAnchor,
} from '../../src/memory/anchor.js';
import { extractAnchorPaths, looksLikePath } from '../../src/memory/anchor-backfill.js';
import { loadAll, loadAnchorStaleMap, saveEntry } from '../../src/memory/store.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';

/** 与 memory-anchor.test.ts 同款隔离:home 与 cwd 必须分离,沙箱根是共享单例。 */
function isolated(fn: () => void | Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'mocode-anchor-section-'));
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
    process.chdir(projDir);
    process.env.MEMORY_ENABLED = 'true';
    const prevRoot = setSandboxRoot(projDir);
    __resetAnchorCacheForTests();
    try {
      await fn();
    } finally {
      __resetAnchorCacheForTests();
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

function write(rel: string, text: string): void {
  const abs = join(process.cwd(), rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, text, 'utf8');
  __resetAnchorCacheForTests(); // mtime 粒度可能不够细,写后必须让缓存失效
}

const DOC = `# 记忆系统文档

开头总述,不属于任何二级小节。

## 2. 现状对账

对账的正文。

## 3. 路线图

路线的正文。

### 3.1 R2 代码锚点

锚点小节正文。

## 4. 风险

风险正文。
`;

const anchorOf = (r: ReturnType<typeof buildAnchor>): MemoryAnchor => {
  assert.ok(r.ok, `buildAnchor 应成功: ${r.ok ? '' : r.reason}`);
  return (r as { ok: true; anchor: MemoryAnchor }).anchor;
};

// ── 1. 核心价值:改别的章节不算脏 ─────────────────────────────────────────

test(
  'R7.5 改别的章节 → fresh(整篇锚点会判 stale,这正是本节要消除的误报)',
  isolated(() => {
    write('docs/memory.md', DOC);
    const anchor = anchorOf(buildAnchor({ path: 'docs/memory.md', section: '2. 现状对账' }));
    assert.equal(anchor.section, '2. 现状对账');
    assert.equal(evaluateAnchor(anchor).status, 'fresh');

    // 改「风险」那一节。
    write('docs/memory.md', DOC.replace('风险正文。', '风险正文,全部重写。'));
    assert.equal(evaluateAnchor(anchor).status, 'fresh', '别的章节改了不该让这一节变脏');

    // 改「路线图」与它的子小节。
    write('docs/memory.md', DOC.replace('路线的正文。', '路线完全重写。').replace('锚点小节正文。', '新内容。'));
    assert.equal(evaluateAnchor(anchor).status, 'fresh');
  }),
);

test(
  'R7.5 改本节正文 → stale(宽松不能吃掉真正该报的)',
  isolated(() => {
    write('docs/memory.md', DOC);
    const anchor = anchorOf(buildAnchor({ path: 'docs/memory.md', section: '2. 现状对账' }));
    write('docs/memory.md', DOC.replace('对账的正文。', '对账的正文,但结论变了。'));
    const ev = evaluateAnchor(anchor);
    assert.equal(ev.status, 'stale');
    assert.equal(ev.detail, '内容已变更');
  }),
);

test(
  'R7.5 本节标题改名 → missing,不是 fresh 也不是 stale',
  isolated(() => {
    write('docs/memory.md', DOC);
    const anchor = anchorOf(buildAnchor({ path: 'docs/memory.md', section: '2. 现状对账' }));
    // 只改标题、正文一字不动。若标题行没算进片段,这里会误判 fresh。
    write('docs/memory.md', DOC.replace('## 2. 现状对账', '## 2. 现状核对'));
    assert.equal(evaluateAnchor(anchor).status, 'missing');
  }),
);

// ── 2. 切片本身的边界 ─────────────────────────────────────────────────────

test(
  'R7.5 片段含标题行、到下一个同级标题为止、不含下一节',
  isolated(() => {
    const frag = extractSectionFragment(DOC, '2. 现状对账');
    assert.ok(frag);
    assert.ok(frag!.startsWith('## 2. 现状对账'), '标题行必须在片段里');
    assert.ok(frag!.includes('对账的正文。'));
    assert.ok(!frag!.includes('路线的正文。'), '不该吃到下一节');
  }),
);

test(
  'R7.5 嵌套路径 `3. 路线图 > 3.1 R2 代码锚点` 能定位,且父节其它位置改动不影响子节',
  isolated(() => {
    write('docs/memory.md', DOC);
    const anchor = anchorOf(buildAnchor({ path: 'docs/memory.md', section: '3. 路线图 > 3.1 R2 代码锚点' }));
    const frag = extractSectionFragment(DOC, '3. 路线图 > 3.1 R2 代码锚点');
    assert.ok(frag);
    assert.ok(frag!.includes('锚点小节正文。'));
    assert.ok(!frag!.includes('路线的正文。'), '子节不该包含父节自己的正文');

    // 改父节正文(不在子节范围里)→ 子节仍 fresh。
    write('docs/memory.md', DOC.replace('路线的正文。', '父节正文改了。'));
    assert.equal(evaluateAnchor(anchor).status, 'fresh');

    // 改子节正文 → stale。
    write('docs/memory.md', DOC.replace('锚点小节正文。', '子节正文改了。'));
    assert.equal(evaluateAnchor(anchor).status, 'stale');
  }),
);

test(
  'R7.5 围栏代码块里的 `# foo` 不是标题,不能把小节截断在代码块中间',
  isolated(() => {
    const doc = `# 总览

## 安装

\`\`\`bash
# 这不是标题,是注释
npm install
\`\`\`

安装小节剩下的正文。

## 用法

用法正文。
`;
    const frag = extractSectionFragment(doc, '安装');
    assert.ok(frag);
    assert.ok(!frag!.includes('用法正文'), '不该越过下一节');
    assert.ok(frag!.includes('安装小节剩下的正文。'), '代码块里的 # 不能当标题把这一节截断');

    write('docs/install.md', doc);
    const anchor = anchorOf(buildAnchor({ path: 'docs/install.md', section: '安装' }));
    write('docs/install.md', doc.replace('用法正文。', '用法正文改了。'));
    assert.equal(evaluateAnchor(anchor).status, 'fresh');
  }),
);

test(
  'R7.5 小节不存在 → 拒绝写入,绝不退化成整篇',
  isolated(() => {
    write('docs/memory.md', DOC);
    const r = buildAnchor({ path: 'docs/memory.md', section: '9. 不存在的一节' });
    assert.equal(r.ok, false);
    assert.match((r as { ok: false; reason: string }).reason, /找不到小节/);

    // 批量构建时同样丢弃,不能悄悄变成整篇锚点。
    const built = buildAnchors([{ path: 'docs/memory.md', section: '9. 不存在的一节' }]);
    assert.equal(built.length, 0);
  }),
);

test(
  'R7.5 小节超长 → 拒绝(不截断:截断点之后的改动会判 fresh,那是假 fresh)',
  isolated(() => {
    const body = Array.from({ length: MAX_SECTION_LINES + 5 }, (_, i) => `第 ${i} 行正文`).join('\n');
    write('docs/long.md', `# 长文\n\n## 巨节\n\n${body}\n\n## 小结\n\n短。\n`);
    const r = buildAnchor({ path: 'docs/long.md', section: '巨节' });
    assert.equal(r.ok, false);
    assert.match((r as { ok: false; reason: string }).reason, /小节过大/);

    // 同一文档里的短小节照常可用——上限只卡住超长那一个,不是整篇禁用。
    const small = buildAnchor({ path: 'docs/long.md', section: '小结' });
    assert.ok(small.ok);
  }),
);

test(
  'R7.5 同文件两个不同小节可共存(去重键必须含 section)',
  isolated(() => {
    write('docs/memory.md', DOC);
    const built = buildAnchors([
      { path: 'docs/memory.md', section: '2. 现状对账' },
      { path: 'docs/memory.md', section: '3. 路线图' },
    ]);
    assert.equal(built.length, 2, '两个小节不是重复');
    assert.deepEqual(
      built.map((a) => a.section),
      ['2. 现状对账', '3. 路线图'],
    );
    // 同一个 section 重复给,才应该被折叠成一条。
    const dup = buildAnchors([
      { path: 'docs/memory.md', section: '2. 现状对账' },
      { path: 'docs/memory.md', section: '2. 现状对账' },
    ]);
    assert.equal(dup.length, 1);
  }),
);

test(
  'R7.5 symbol 与 section 同时给时以 symbol 为准,不造两条判定路径',
  isolated(() => {
    write('src/both.ts', 'export function alpha() {\n  return 1;\n}\n');
    const anchor = anchorOf(buildAnchor({ path: 'src/both.ts', symbol: 'alpha', section: '随便一节' }));
    assert.equal(anchor.symbol, 'alpha');
    assert.equal(anchor.section, undefined, 'section 应被静默忽略,而不是两个字段都写');
  }),
);

// ── 3. 其它消费者 ─────────────────────────────────────────────────────────

test(
  'R7.5 evaluateAnchorsAgainst(read_file 回注路径)对小节锚点同样正确',
  isolated(() => {
    write('docs/memory.md', DOC);
    const anchor = anchorOf(buildAnchor({ path: 'docs/memory.md', section: '2. 现状对账' }));

    const fresh = evaluateAnchorsAgainst([anchor], DOC, 'docs/memory.md');
    assert.equal(fresh.stale, false);

    const changed = evaluateAnchorsAgainst([anchor], DOC.replace('对账的正文。', '变了。'), 'docs/memory.md');
    assert.equal(changed.stale, true);
    assert.deepEqual(changed.changed, ['docs/memory.md§2. 现状对账']);

    // 标题被改名:文件在、位置没了 → missing。
    const renamed = evaluateAnchorsAgainst([anchor], DOC.replace('## 2. 现状对账', '## 2. 别处'), 'docs/memory.md');
    assert.equal(renamed.stale, true);
    assert.equal(renamed.missing.length, 1);
  }),
);

test(
  'R7.5 anchorLabel 用 § 区分小节与 #symbol',
  isolated(() => {
    write('docs/memory.md', DOC);
    write('src/lab.ts', 'export const k = 1;\n');
    const sec = anchorOf(buildAnchor({ path: 'docs/memory.md', section: '2. 现状对账' }));
    const sym = anchorOf(buildAnchor({ path: 'src/lab.ts', symbol: 'k' }));
    assert.equal(anchorLabel(sec), 'docs/memory.md§2. 现状对账');
    assert.equal(anchorLabel(sym), 'src/lab.ts#k');
  }),
);

test(
  'R7.5 存进条目后能落盘读回,evaluateAnchors 走同一条判定',
  isolated(() => {
    write('docs/memory.md', DOC);
    const saved = saveEntry({
      name: '对账那一节的做法',
      summary: '对账小节记录了什么',
      body: '与 docs/memory.md 的「2. 现状对账」一致。',
      type: 'reference',
      anchors: [{ path: 'docs/memory.md', section: '2. 现状对账' }],
    });
    assert.ok(saved.ok);
    const id = (saved as { ok: true; id: string }).id;

    const back = loadAll().find((e) => e.id === id)!;
    assert.equal(back.anchors?.length, 1);
    assert.equal(back.anchors![0].path, 'docs/memory.md');
    assert.equal(back.anchors![0].section, '2. 现状对账');
    assert.equal(back.anchors![0].symbol, undefined);
    assert.equal(loadAnchorStaleMap().get(id)?.stale, false);

    // 改别的章节 → 条目级仍 fresh。
    write('docs/memory.md', DOC.replace('风险正文。', '风险重写。'));
    assert.equal(loadAnchorStaleMap().get(id)?.stale, false);

    // 改本节 → 条目级 stale,标签用 § 而不是 #。
    write('docs/memory.md', DOC.replace('对账的正文。', '对账结论改了。'));
    const st = loadAnchorStaleMap().get(id);
    assert.equal(st?.stale, true);
    assert.deepEqual(st?.changed, ['docs/memory.md§2. 现状对账']);
  }),
);

// ── 4. 回填白名单 ─────────────────────────────────────────────────────────

test(
  'R7.5 csv/tsv 进扩展名白名单,能被回填候选抽到',
  isolated(() => {
    assert.equal(looksLikePath('data/metrics.csv'), true);
    assert.equal(looksLikePath('data/metrics.tsv'), true);
    write('data/metrics.csv', 'a,b\n1,2\n');
    const paths = extractAnchorPaths(
      { name: '指标表', summary: 'metrics 的列定义', body: '见 data/metrics.csv' },
      process.cwd(),
    );
    assert.ok(paths.includes('data/metrics.csv'), `应抽到 csv 路径,实际: ${paths.join(',')}`);
  }),
);
