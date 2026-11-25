import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addTriple,
  ensurePrimaryPerson,
  ensureProjectRoot,
  loadScopeGraph,
  projectSpineIds,
} from '../../src/memory/graph.js';
import { applyReviewedOrphan, orphanReviewReport } from '../../src/memory/graph-review.js';
import {
  ownerGraphSnapshot,
  ownerGraphSearchDocuments,
  readOwnerGraphRequest,
  searchOwnerGraph,
} from '../../src/memory/owner-graph.js';
import { __setWorkspaceRegistryPath, getWorkspaceRegistryPath } from '../../src/workspace/registry.js';
import { memorySearchTool } from '../../src/tools/builtins/memory-search.js';
import { MAX_GRAPH_EDGES } from '../../src/tools/constants.js';

async function fixture(run: (roots: string[], home: string) => void | Promise<void>): Promise<void> {
  const base = mkdtempSync(path.join(os.tmpdir(), 'mocode-owner-'));
  const home = path.join(base, 'home');
  const roots = ['repo-a', 'repo-b', 'repo-c'].map((name) => path.join(base, name));
  const env = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    MEMORY_ENABLED: process.env.MEMORY_ENABLED,
    TMP: process.env.TMP,
    TEMP: process.env.TEMP,
    TMPDIR: process.env.TMPDIR,
  };
  const cwd = process.cwd();
  const registry = getWorkspaceRegistryPath();
  try {
    mkdirSync(home);
    for (const root of roots) mkdirSync(path.join(root, 'src'), { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.MEMORY_ENABLED = 'true';
    await run(roots, home);
  } finally {
    __setWorkspaceRegistryPath(registry);
    process.chdir(cwd);
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true });
  }
}

test('机主总图不随当前项目切换，同名路径与项目根各自保留，当前项目的搜索命中优先', () =>
  fixture((roots) => {
    for (const root of roots.slice(0, 2)) {
      process.chdir(root);
      ensurePrimaryPerson('机主');
      writeFileSync('src/config.ts', '');
      const saved = addTriple({ src: 'settings', relation: 'implemented_in', dst: './src/config.ts' });
      assert.ok(saved.ok);
      const graph = loadScopeGraph('project');
      assert.ok(projectSpineIds(graph).has('settings'));
      assert.equal(graph.edges.filter((edge) => edge.dst === 'project-root' && edge.relation === 'part_of').length, 1);
      addTriple({ src: 'other-config', relation: 'implemented_in', dst: 'src/tool.ts' });
    }
    const workspaces = roots.map((root) => ({ root, name: path.basename(root) }));
    const a = ownerGraphSnapshot(workspaces, roots[0]);
    const b = ownerGraphSnapshot(workspaces, roots[1]);
    assert.deepEqual(a.nodes, b.nodes);
    assert.deepEqual(a.edges, b.edges);
    assert.equal(a.nodes.filter((node) => node.id === a.ownerId).length, 1);
    assert.equal(a.nodes.filter((node) => node.type === 'Project').length, 3);
    const files = a.nodes.filter((node) => node.name === 'src/config.ts');
    assert.equal(files.length, 2);
    assert.notEqual(files[0]!.id, files[1]!.id);
    assert.equal(searchOwnerGraph(a, 'src\\config.ts')[0]!.id, files[0]!.id);
    assert.equal(searchOwnerGraph(b, 'src/config.ts')[0]!.id, files[1]!.id);
    assert.deepEqual(
      new Set(searchOwnerGraph(b, 'src/config.ts').map((hit) => hit.id)),
      new Set(files.map((file) => file.id)),
    );
    const search = (query: string) => {
      const result = readOwnerGraphRequest({ workspaces, currentRoot: roots[1], query, semantic: true });
      assert.ok('results' in result);
      return result;
    };
    assert.equal(search('src\\config.ts').documents, undefined);
    const exactId = search(files[0]!.id);
    assert.equal(exactId.documents, undefined);
    assert.equal(exactId.results?.[0]?.id, files[0]!.id);
    assert.deepEqual(search('WHERE ARE THE SETTINGS IMPLEMENTED').documents, ownerGraphSearchDocuments(b));
  }));

test('跨项目经验聚合条件与动作相同的独立证据，第三个项目可通过 memory_search 召回', () =>
  fixture(async (roots, home) => {
    for (const [index, root] of roots.entries()) {
      process.chdir(root);
      const added = addTriple({
        src: 'build-cache',
        relation: 'related_to',
        dst: 'test-build',
        fact: '清理旧产物后测试通过',
        sourceSession: `session-${index}`,
        reusable: { trigger: index === 2 ? '运行打包测试时' : '已删除旧测试源码时', action: '清理旧产物再运行测试' },
      });
      assert.ok(added.ok);
    }
    const workspaces = roots.map((root) => ({ root, name: path.basename(root) }));
    const snapshot = ownerGraphSnapshot(workspaces, roots[2]);
    const shared = snapshot.nodes.filter((node) => node.shared);
    assert.equal(shared.length, 1);
    assert.deepEqual(
      shared[0]!.shared!.evidence.map((item) => item.sourceSession),
      ['session-0', 'session-1'],
    );
    assert.deepEqual(
      searchOwnerGraph(snapshot, '清理旧产物', 20, true).map((hit) => hit.id),
      [shared[0]!.id],
    );
    assert.deepEqual(
      ownerGraphSearchDocuments(snapshot).filter(({ id }) => id === shared[0]!.id),
      [
        {
          id: shared[0]!.id,
          text: '已删除旧测试源码时\n清理旧产物再运行测试',
          fact: '清理旧产物再运行测试',
        },
      ],
    );
    const registry = path.join(home, 'workspaces.jsonl');
    writeFileSync(registry, workspaces.map((item) => JSON.stringify({ ...item, lastSeen: '2026-11-25' })).join('\n'));
    __setWorkspaceRegistryPath(registry);
    process.env.TMP = home;
    process.env.TEMP = home;
    process.env.TMPDIR = home;
    const retrieved = await memorySearchTool.execute({ query: '清理旧产物' });
    assert.equal(typeof retrieved, 'string');
    assert.match(String(retrieved), /跨项目经验/);
    assert.match(String(retrieved), /已删除旧测试源码时/);
    assert.doesNotMatch(String(retrieved), /运行打包测试时/);
    const file = path.join(roots[0]!, '.mocode', 'memory-graph.json');
    const graph = JSON.parse(readFileSync(file, 'utf8'));
    graph.edges[0].invalidAt = '2026-10-01T00:00:00.000Z';
    writeFileSync(file, JSON.stringify(graph));
    assert.deepEqual(searchOwnerGraph(ownerGraphSnapshot(workspaces), '清理旧产物', 20, true), []);
  }));

test('存量复核覆盖完整组件，核验文件后批量接到主干并拒绝重复确认', () =>
  fixture(([root]) => {
    process.chdir(root!);
    ensurePrimaryPerson();
    ensureProjectRoot();
    addTriple({ src: 'legacy-component', dst: 'src/legacy.ts', relation: 'implemented_in', fact: '实现文件' });
    addTriple({ src: 'legacy-tests', dst: 'legacy-component', relation: 'tests', fact: '验证行为' });
    addTriple({ src: 'second-component', dst: 'src/second.ts', relation: 'implemented_in', fact: '另一实现文件' });
    const file = path.join('.mocode', 'memory-graph.json');
    const before = readFileSync(file, 'utf8');
    assert.equal(orphanReviewReport().components.find((item) => item.members.length === 3)?.token, undefined);
    writeFileSync('src/legacy.ts', '');
    const proposal = orphanReviewReport().components.find((item) => item.members.length === 3);
    assert.ok(proposal?.token);
    assert.equal(readFileSync(file, 'utf8'), before);
    writeFileSync('src/second.ts', '');
    const batch = orphanReviewReport().verifiedBatch;
    assert.ok(batch && batch.count === 2);
    assert.equal(applyReviewedOrphan(batch.id, batch.token).ok, true);
    assert.equal(applyReviewedOrphan(batch.id, batch.token).ok, false);
    assert.equal(applyReviewedOrphan(proposal.id, proposal.token).ok, false);
    const graph = loadScopeGraph('project');
    assert.equal(projectSpineIds(graph).size, 6);
    assert.equal(graph.edges.filter((edge) => !edge.invalidAt && edge.fact === '验证行为').length, 1);
  }));

test('关系写入失败不留下只写了一半的节点', () =>
  fixture(([root]) => {
    process.chdir(root!);
    const first = addTriple({ src: 'existing', dst: 'original', relation: 'uses' });
    assert.ok(first.ok);
    const file = path.join('.mocode', 'memory-graph.json');
    const graph = loadScopeGraph('project');
    graph.edges = Array.from({ length: MAX_GRAPH_EDGES }, (_, i) => ({ ...graph.edges[0]!, id: `existing-${i}` }));
    writeFileSync(file, JSON.stringify(graph));
    const before = readFileSync(file, 'utf8');
    assert.deepEqual(addTriple({ src: 'brand-new', dst: 'also-new', relation: 'calls' }), {
      ok: false,
      reason: 'edge-cap',
    });
    assert.equal(readFileSync(file, 'utf8'), before);
  }));
