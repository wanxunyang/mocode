import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverLinks, pairKey } from '../../packages/work-app/src/renderer/knowledge-links.js';

const note = (topic: string, issue = '误触发') => ({
  id: topic,
  topic,
  summary: `${topic} 处理${issue}`,
  fromSession: topic,
  related: ['MoCode'],
  scope: 'project',
  status: 'active',
});
const a = note('JEV'),
  b = note('工具路由');
const find = (...items: Record<string, unknown>[]) => discoverLinks([a, ...items], a.topic, new Set());
test('distinct evidence and a specific common problem', () => {
  assert.deepEqual(find(b)[0].issues, ['误触发']);
  assert.equal(find(note('窗口', '阴影')).length, 0);
  for (const patch of [
    { fromSession: a.fromSession },
    { fromSession: '' },
    { status: 'archived' },
    { scope: 'global' },
    { summary: a.summary },
  ]) {
    assert.equal(find({ ...b, ...patch }).length, 0);
  }
});
test('hide both directions, prefer stronger evidence and cap at three', () => {
  const hidden = new Set([pairKey(a.topic, b.topic)]);
  for (const topic of [a.topic, b.topic]) assert.equal(discoverLinks([a, b], topic, hidden).length, 0);
  const rows = find(b, note('B'), note('C'), note('D'), { ...note('E'), topic: b.topic });
  assert.equal(rows.length, 3);
  assert.equal(rows[0].right.topic, b.topic);
});
