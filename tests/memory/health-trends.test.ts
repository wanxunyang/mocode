import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMemoryHealth, formatMemoryHealth } from '../../src/memory/health.js';

test('R26: rolling delivery cohorts expose changes hidden in cumulative adoption', () => {
  const cwd = process.cwd();
  const root = mkdtempSync(join(tmpdir(), 'r26-'));
  const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  try {
    process.env.HOME = process.env.USERPROFILE = root;
    process.chdir(root);
    mkdirSync('.mocode');
    const health = buildMemoryHealth();
    const end = Date.parse(health.generatedAt);
    const at = (days: number) => new Date(end - days * 86_400_000).toISOString();
    const delivered = (id: string, days: number) => ({
      id,
      at: at(days),
      memoryId: id,
      channel: 'turn_recall',
      kind: 'delivered',
    });
    const judge = (deliveryId: string, verdict: string, days = 0) => ({
      ...delivered(deliveryId, days),
      id: `judge-${deliveryId}`,
      deliveryId,
      kind: 'evaluated',
      verdict,
    });
    const render = (...events: object[]) => {
      writeFileSync('.mocode/memory-adoption.jsonl', events.map((e) => JSON.stringify(e)).join('\n'));
      return formatMemoryHealth(health).join('\n');
    };
    assert.match(render(), /近 90 天无可用送达明细/);
    assert.match(render(delivered('a', 2)), /近 7 天:已评估 0\/1 · 暂无裁决/);
    const result = render(
      delivered('a', 2),
      judge('a', 'adopted'),
      judge('a', 'adopted'),
      delivered('b', 7),
      judge('b', 'not_applicable'),
      delivered('c', 30),
      judge('c', 'unclear'),
      delivered('d', 90),
      judge('d', 'adopted'),
      delivered('pending', 1),
      judge('pending', 'adopted', -1),
      { ...delivered('ignored', 2), kind: 'suppressed', count: 100 },
    );
    assert.match(result, /近 7 天:已评估 1\/2 · 采纳 100% · 无关 0%/);
    assert.match(result, /近 30 天:已评估 2\/3 · 采纳 50% · 无关 50%/);
    assert.match(result, /近 90 天:已评估 3\/4 · 采纳 33% · 无关 33% · 不明 1/);
  } finally {
    process.chdir(cwd);
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
