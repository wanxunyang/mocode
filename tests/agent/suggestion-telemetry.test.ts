// 「下一步」候选的采纳统计：只验证三件事 —— 落盘位置、事件形状、采纳判定口径。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  __resetSuggestionTelemetryForTests,
  __setSuggestionStatsPath,
  recordSuggestionClick,
  recordSuggestionOffered,
  resolveSuggestionAdoption,
  suggestionStatsPath,
  suggestionPreferences,
  takeSuggestionComparison,
  type SuggestionStatLine,
} from '../../src/agent/suggestions/telemetry.js';

function withTempStats(fn: (file: string) => void): void {
  const root = mkdtempSync(path.join(tmpdir(), 'mocode-suggest-stats-'));
  const file = path.join(root, '.mocode', 'suggestions.jsonl');
  __setSuggestionStatsPath(file);
  __resetSuggestionTelemetryForTests();
  try {
    fn(file);
  } finally {
    __resetSuggestionTelemetryForTests();
    __setSuggestionStatsPath(undefined);
    rmSync(root, { recursive: true, force: true });
  }
}

function readLines(file: string): SuggestionStatLine[] {
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as SuggestionStatLine);
  } catch {
    return [];
  }
}

const ITEMS = [
  '修掉 draft_run_service.py 的 c.get，改用属性访问',
  '让 except Exception 不再吞掉 Citation 类型错误',
  '用 agent 连调 3 次验证引用',
];

test('offered → clicked → adopted 三种事件按行追加，字段齐全', () => {
  withTempStats((file) => {
    recordSuggestionOffered({ surface: 'tui', texts: ITEMS, tier: 'prefix', sessionId: 's1' });
    recordSuggestionClick(1);
    // 用户点了第二条、补了半句再发：算采纳，但不是一字不差。
    resolveSuggestionAdoption('等一下，先让 except Exception 不再吞掉 Citation 类型错误再提交');

    const lines = readLines(file);
    assert.equal(lines.length, 3);

    assert.equal(lines[0]!.event, 'offered');
    assert.equal(lines[0]!.surface, 'tui');
    assert.equal(lines[0]!.tier, 'prefix');
    assert.equal(lines[0]!.count, 3);
    assert.deepEqual(lines[0]!.texts, ITEMS);
    assert.equal(lines[0]!.sessionId, 's1');

    assert.equal(lines[1]!.event, 'clicked');
    assert.equal(lines[1]!.index, 1);
    assert.equal(lines[1]!.text, ITEMS[1]);

    assert.equal(lines[2]!.event, 'adopted');
    assert.equal(lines[2]!.index, 1);
    assert.equal(lines[2]!.verbatim, false);
  });
});

test('用户原样发送候选：adopted 且 verbatim=true', () => {
  withTempStats((file) => {
    recordSuggestionOffered({ surface: 'app', texts: ITEMS, tier: 'tail' });
    resolveSuggestionAdoption(ITEMS[2]!);
    const adopted = readLines(file).find((line) => line.event === 'adopted');
    assert.ok(adopted, '原样发送必须记一条 adopted');
    assert.equal(adopted.verbatim, true);
    assert.equal(adopted.surface, 'app');
    assert.equal(adopted.index, 2);
  });
});

test('换了话题就不算采纳，且批次被丢弃（不再影响下一轮）', () => {
  withTempStats((file) => {
    recordSuggestionOffered({ surface: 'tui', texts: ITEMS, tier: 'tail' });
    resolveSuggestionAdoption('帮我打包一下 work-app');
    recordSuggestionClick(0); // 旧批次已结算：点击不该再落盘
    assert.deepEqual(
      readLines(file).map((line) => line.event),
      ['offered'],
    );
  });
});

test('太短的输入不做「候选前缀」反向匹配', () => {
  withTempStats((file) => {
    recordSuggestionOffered({ surface: 'tui', texts: ['给 work-app 补一条回归测试'], tier: 'tail' });
    resolveSuggestionAdoption('补一条回归测试');
    assert.deepEqual(
      readLines(file).map((line) => line.event),
      ['offered'],
      '只截了候选的后半句、且短到看不出意图时不认采纳',
    );
  });
});

test('统计可整体关闭，且空候选不产生 offered', () => {
  __setSuggestionStatsPath('');
  __resetSuggestionTelemetryForTests();
  try {
    assert.equal(suggestionStatsPath(), null);
    recordSuggestionOffered({ surface: 'tui', texts: ITEMS, tier: 'tail' });
    recordSuggestionClick(0);
    resolveSuggestionAdoption(ITEMS[0]!);
  } finally {
    __setSuggestionStatsPath(undefined);
  }
  withTempStats((file) => {
    recordSuggestionOffered({ surface: 'tui', texts: [], tier: 'tail' });
    assert.deepEqual(readLines(file), []);
  });
});

test('改写只对照一次，跨会话仅复用类型计数', () =>
  withTempStats((file) => {
    assert.equal(suggestionPreferences(), '');
    recordSuggestionOffered({ surface: 'app', tier: 'tail', texts: ['为什么卡？', '怎么分？', '要多久？'] });
    resolveSuggestionAdoption('那这个耗时多少');
    const comparison = takeSuggestionComparison('那这个耗时多少');
    assert.ok(comparison);
    assert.equal(takeSuggestionComparison('那这个耗时多少'), undefined);
    comparison.accept(-1);
    comparison.accept(2);
    __resetSuggestionTelemetryForTests();
    assert.equal(suggestionPreferences(), '追问 1/3');
    assert.ok(!readFileSync(file, 'utf8').includes('那这个耗时多少'));
  }));

import { rememberScene, sceneOf } from '../../src/agent/suggestions/habits.js';

test('无推荐也会学习；项目、场景、相邻会话隔离，旧样本衰减', () =>
  withTempStats((file) => {
    const scene = sceneOf({ terminationReason: 'completed', editedFiles: ['a.ts'], finalText: null });
    for (const id of ['a', 'b']) {
      rememberScene(file, id, scene);
      resolveSuggestionAdoption('打包内部项目', undefined, id);
      rememberScene(file, id, scene);
      resolveSuggestionAdoption('提交代码', undefined, 'other');
    }
    const hints = rememberScene(file, 'c', scene);
    assert.match(hints, /打包/);
    assert.doesNotMatch(hints, /提交/);
    assert.doesNotMatch(readFileSync(path.join(path.dirname(file), 'suggestion-habits.jsonl'), 'utf8'), /内部项目/);
    assert.equal(rememberScene(file, 'c', '方案讨论'), '');
    assert.equal(rememberScene(path.join(file, 'other'), 'c', scene), '');
    assert.equal(rememberScene(file, 'c', scene, Date.now() + 31 * 86400000), '');
    rememberScene(null, undefined, scene);
  }));
