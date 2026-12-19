import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addTriple, governGraph, loadScopeGraph, type GraphEdge } from '../../src/memory/graph.js';
import { MAX_GRAPH_ENTITIES } from '../../src/tools/constants.js';

const now = Date.now();
const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
function machine(id: string, dst: string, extra: Partial<GraphEdge> = {}): GraphEdge {
  return {
    scope: 'project',
    src: 'hub',
    dst,
    id,
    relation: 'uses',
    fact: 'same',
    sourceEntry: null,
    validAt: ago(45),
    invalidAt: null,
    prov: 'reflection',
    ...extra,
  };
}
function isolated(edges: GraphEdge[], run: () => void): void {
  const old = process.cwd();
  const home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const tmp = mkdtempSync(join(tmpdir(), 'mocode-r24-'));
  try {
    process.env.HOME = process.env.USERPROFILE = tmp;
    mkdirSync(join(tmp, 'project', '.mocode'), { recursive: true });
    process.chdir(join(tmp, 'project'));
    const entities = Array.from(new Set(edges.flatMap((e) => [e.src, e.dst])), (id) => ({
      id,
      name: id,
      aliases: [],
      summary: '',
      scope: 'project',
      createdAt: ago(45),
      updatedAt: ago(45),
    }));
    writeFileSync('.mocode/memory-graph.json', JSON.stringify({ entities, edges }));
    run();
  } finally {
    process.chdir(old);
    for (const [key, val] of Object.entries(home)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}
const read = () => loadScopeGraph('project').edges;
test('R24: exact duplicates collapse without removing audit evidence or resolving conflicts', () => {
  const edges = [
    machine('old', 'parser'),
    machine('new', 'parser', { lastUsedAt: ago(1) }),
    machine('a', 'compiler'),
    machine('b', 'compiler', { fact: 'opposite' }),
    machine('c', 'binary'),
    machine('d', 'binary', { prov: 'user_said' }),
    machine('e', 'unknown'),
    machine('f', 'unknown', { sourceEntry: 'missing' }),
  ];
  isolated(edges, () => {
    governGraph([], now);
    const result = read();
    assert.equal(result.length, edges.length);
    assert.deepEqual(
      result.filter((e) => e.invalidAt).map((e) => e.invalidReason),
      ['cold:duplicate:new'],
    );
    governGraph([], now);
    assert.deepEqual(read(), result);
  });
});

test('R24: full graph accepts a new fact after cooling only the weakest eligible leaf', () => {
  const edges = Array.from({ length: MAX_GRAPH_ENTITIES - 1 }, (_, i) => machine(`edge${i}`, `leaf${i}`));
  edges[0].confidence = 0.2;
  edges[1].confidence = 0.1;
  edges[1].lastUsedAt = ago(1);
  edges[2].confidence = 0.1;
  edges[2].prov = 'user_confirmed';
  edges[3].confidence = 0.1;
  edges[3].sourceEntry = 'missing';
  isolated(edges, () => {
    const input = { src: 'hub', dst: 'brandnew', relation: 'uses' };
    assert.equal(addTriple(input).ok, false);
    governGraph([], now);
    assert.deepEqual(
      read()
        .filter((e) => e.invalidAt)
        .map((e) => [e.id, e.invalidReason]),
      [['edge0', 'cold:pressure']],
    );
    assert.equal(addTriple(input).ok, true);
    assert.equal(read().find((e) => e.id === 'edge0')?.cold, 'idle');
  });
});
