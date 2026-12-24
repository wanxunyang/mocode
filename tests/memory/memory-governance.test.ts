import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addTriple, invalidateEdge, loadScopeGraph, searchGraphFacts } from '../../src/memory/graph.js';
import {
  flushRecallStats,
  gcMemories,
  loadAll,
  loadStalenessMap,
  searchEntries,
  restoreProjectEntry,
  setMemoryWritesPaused,
} from '../../src/memory/store.js';

function isolated(run: () => void) {
  const cwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), 'mocode-r21-'));
  const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    process.env.HOME = process.env.USERPROFILE = root;
    mkdirSync(join(root, 'project', '.mocode'), { recursive: true });
    process.chdir(join(root, 'project'));
    run();
  } finally {
    flushRecallStats();
    process.chdir(cwd);
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}
const old = '2020-01-01T00:00:00Z';
const graph = () => loadScopeGraph('project');
function age() {
  const data = graph();
  for (const edge of data.edges) edge.validAt = old;
  writeFileSync('.mocode/memory-graph.json', JSON.stringify(data));
}
const triple = { src: 'parser', relation: 'uses', dst: 'tokenizer', prov: 'reflection' } as const;
const entry = (id: string) => ({
  id,
  name: id,
  body: id,
  summary: id,
  status: 'active',
  type: 'reference',
  scope: 'project',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  recallCount: 0,
});
function save(entries: object[]) {
  writeFileSync('.mocode/memory.jsonl', entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

test('idle inference cools without any memory entries; explicit reassertion reuses id', () =>
  isolated(() => {
    addTriple(triple);
    addTriple({ ...triple, dst: 'protected', prov: 'user_confirmed' });
    addTriple({ ...triple, dst: 'other', fact: 'uniquemarker' });
    age();
    searchGraphFacts('uniquemarker');
    gcMemories();
    const [cold, confirmed, used] = graph().edges;
    assert.equal(cold.cold, 'idle');
    assert.equal(confirmed.invalidAt, null);
    assert.equal(used.invalidAt, null);
    assert.ok(used.lastUsedAt);
    assert.ok(addTriple(triple).ok);
    gcMemories();
    assert.equal(graph().edges.length, 3);
    assert.equal(graph().edges.find((e) => e.id === cold.id)?.invalidAt, null);
  }));

test('source restoration respects manual withdrawal and pinned sources', () =>
  isolated(() => {
    for (const dst of ['first', 'second', 'third']) addTriple({ ...triple, dst, sourceEntry: dst });
    age();
    const entries = ['first', 'second', 'third'].map(entry);
    save(
      entries.map((e) => ({
        ...e,
        createdAt: old,
        pinned: e.id === 'third',
        status: e.id === 'third' ? 'active' : 'archived',
      })),
    );
    gcMemories();
    const [first, second, pinned] = graph().edges;
    assert.equal(first.cold, 'source');
    assert.equal(second.cold, 'source');
    assert.equal(pinned.invalidAt, null);
    assert.ok(invalidateEdge(second.id).ok);
    save(entries);
    gcMemories();
    assert.equal(graph().edges[0].invalidAt, null);
    assert.equal(graph().edges[1].invalidReason, 'manual');
  }));

test('protect active decisions, graph sources and derived sources during decay and cap', () =>
  isolated(() => {
    assert.ok(addTriple({ ...triple, sourceEntry: 'graph-source' }).ok);
    save([
      { ...entry('decision'), type: 'decision', createdAt: old, derivedFrom: ['source'] },
      { ...entry('source'), createdAt: old },
      { ...entry('graph-source'), createdAt: old },
      { ...entry('pinned'), pinned: true, createdAt: old },
      { ...entry('ordinary'), createdAt: old },
      ...Array.from({ length: 97 }, (_, i) => ({ ...entry(`normal-${i}`), recallCount: 1 })),
    ]);
    const result = gcMemories();
    assert.equal(result.decayed, 1);
    assert.equal(result.capped, 1);
    assert.ok(
      loadAll()
        .slice(0, 4)
        .every((e) => e.status === 'active'),
    );
  }));

test('restore archived project memory without synthetic recall, block paused or conflicting entries', () =>
  isolated(() => {
    const archived = { ...entry('restore'), status: 'archived', createdAt: old, updatedAt: old };
    save([
      archived,
      { ...archived, id: 'conflict', name: 'used' },
      entry('used'),
      { ...archived, id: 'replaced', supersededBy: 'used' },
    ]);
    assert.equal(gcMemories().gced, 0);
    setMemoryWritesPaused(true);
    try {
      assert.equal(restoreProjectEntry('restore'), false);
    } finally {
      setMemoryWritesPaused(false);
    }
    for (const id of ['conflict', 'replaced', 'used', 'missing']) assert.equal(restoreProjectEntry(id), false);
    assert.equal(restoreProjectEntry('restore'), true);
    assert.equal(gcMemories().decayed, 0);
    const restored = loadAll().find((e) => e.id === 'restore');
    assert.equal(restored?.status, 'active');
    assert.equal(restored?.recallCount, 0);
  }));

test('pinned entry does not consume an eviction slot', () =>
  isolated(() => {
    save(Array.from({ length: 101 }, (_, i) => ({ ...entry(`id-${i}`), pinned: i === 0, recallCount: i })));
    assert.equal(gcMemories().capped, 1);
    assert.equal(gcMemories().capped, 0);
  }));

test('cold endpoints release slots but cannot reactivate beyond the live cap', () =>
  isolated(() => {
    addTriple(triple);
    age();
    gcMemories();
    const data = graph();
    for (let i = 0; i < 498; i++) {
      const id = `node${i}`;
      data.entities.push({ ...data.entities[0], id, name: id });
      if (i)
        data.edges.push({ ...data.edges[0], id: `edge${i}`, src: 'node0', dst: id, cold: undefined, invalidAt: null });
    }
    writeFileSync('.mocode/memory-graph.json', JSON.stringify(data));
    assert.ok(addTriple({ src: 'compiler', dst: 'linker', relation: 'uses' }).ok);
    assert.equal(addTriple(triple).ok, false);
    assert.equal(graph().edges[0].cold, 'idle');
  }));

test('R22: same 101 entries, observed adoption changes which entry survives', () =>
  isolated(() => {
    const rows = Array.from({ length: 101 }, (_, i) => ({ ...entry(`item${i}`), recallCount: i }));
    const run = () => {
      save(rows);
      gcMemories();
      return loadAll()
        .filter((e) => e.status === 'archived')
        .map((e) => e.id);
    };
    assert.deepEqual(run(), ['item0']);
    writeFileSync(
      '.mocode/memory-adoption.jsonl',
      JSON.stringify({ kind: 'evaluated', verdict: 'adopted', memoryId: 'item0' }),
    );
    assert.deepEqual(run(), ['item1']);
  }));

test('R25: cycle, missing ancestor, reranking under limit=1, recovery', () =>
  isolated(() => {
    const rows = [
      { ...entry('bad'), summary: 'compiler lexer', derivedFrom: ['middle'] },
      { ...entry('good'), summary: 'compiler lexer' },
      { ...entry('middle'), derivedFrom: ['bad', 'root'] },
    ];
    save(rows);
    assert.deepEqual(loadStalenessMap().get('bad')?.missing, ['root']);
    assert.equal(searchEntries('compiler lexer', { limit: 1 })[0]?.id, 'good');
    save([...rows, entry('root')]);
    assert.equal(loadStalenessMap().get('bad')?.stale, false);
  }));
