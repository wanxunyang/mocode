import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSteerTextPlacement } from '../../packages/work-app/src/renderer/steer-text-sink.js';

const items = (...kinds: string[]): Array<{ kind: string }> => kinds.map((kind) => ({ kind }));

test('引导窗口内的尾巴正文：紧邻 user 项之前已是正文段时并进那一段', () => {
  // [text, text, user] —— insertAt=2 指向 user 项，它前面就是这段流的续写目标。
  assert.deepEqual(resolveSteerTextPlacement(items('text', 'text', 'user'), 2), { kind: 'append', index: 1 });
});

test('user 项之前是工具项时另起一段，且落点在 insertAt', () => {
  assert.deepEqual(resolveSteerTextPlacement(items('tool', 'user'), 1), { kind: 'insert', index: 1 });
});

test('引导是首个条目时插到最前（前面没有可并的段）', () => {
  assert.deepEqual(resolveSteerTextPlacement(items('user'), 0), { kind: 'insert', index: 0 });
});

test('下标越界一律新插，且夹在合法范围内——绝不写到别处', () => {
  assert.deepEqual(resolveSteerTextPlacement(items('user'), 5), { kind: 'insert', index: 1 });
  assert.deepEqual(resolveSteerTextPlacement(items('user'), -3), { kind: 'insert', index: 0 });
  assert.deepEqual(resolveSteerTextPlacement([], 4), { kind: 'insert', index: 0 });
});

test('items 里的非正文项不会被误判成续写目标', () => {
  // notice / error / changes 都排在 user 之前：它们不是正文，不能被追加文本。
  for (const kind of ['notice', 'error', 'changes', 'tool']) {
    assert.deepEqual(
      resolveSteerTextPlacement(items(kind, 'user'), 1),
      { kind: 'insert', index: 1 },
      `${kind} 不应作为续写目标`,
    );
  }
});
