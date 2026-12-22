import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MediaShadow, mediaVerb, type MediaEvidence } from '../../src/tools/live-media-shadow.js';
import { LiveScope, liveMediaShadow } from '../../src/agent/live-scope.js';

const page = {};
const proof = (index: number): MediaEvidence => ({
  page,
  documentId: 1,
  player: 'video',
  control: 'next',
  verb: 'next',
  item: `clip-${index}`,
  index,
});
function learned() {
  const cache = new MediaShadow();
  assert.equal(cache.begin('a', 's', '播放', 0).observe(proof(1), proof(2), 1), false);
  return cache;
}
test('影子候选：同会话唯一方向及相邻媒体证据，过期、跨任务、导航、改口不命中', () => {
  assert.equal(learned().begin('a', 's', '下一个。', 2).observe(proof(2), proof(3), 3), true);
  for (const [task, session, text] of [
    ['b', 's', '下一个'],
    ['a', 't', '下一个'],
    ['a', 's', '下一个，算了'],
    ['a', 's', '上一个'],
  ]) {
    assert.equal(learned().begin(task, session, text, 2).observe(proof(2), proof(3), 3), false);
  }
  assert.equal(learned().begin('a', 's', '下一个', 5001).observe(proof(2), proof(3), 5002), false);
  for (const after of [proof(2), proof(4), { ...proof(3), page: {} }, { ...proof(3), documentId: 2 }, undefined]) {
    assert.equal(learned().begin('a', 's', '下一个', 2).observe(proof(2), after, 3), false);
  }
  assert.equal(mediaVerb('不要换下一首'), undefined);
});
test('键盘模式、任务切换或引导使候选不可复用', () => {
  let voice = true;
  const scope = new LiveScope(() => voice);
  const round = learned().begin('a', 's', '下一个', 2);
  scope.media = round;
  scope.run(() => {
    assert.equal(liveMediaShadow(), round);
    voice = false;
    assert.equal(liveMediaShadow(), undefined);
  });
  round.invalidate();
  assert.equal(round.observe(proof(2), proof(3), 3), false);
});
