import assert from 'node:assert/strict';
import { afterEach, it } from 'node:test';
import * as content from '../../src/ui/content.js';
import { displayWidth, stripAnsi } from '../../src/ui/render.js';
import { UserMessageView } from '../../src/ui/user-message.js';

afterEach(() => content.reset());

const snapshot = (): string[] => content.sliceFromEnd(0, content.totalRows()).map((row) => stripAnsi(row).trimEnd());

it('按终端宽度折叠长单行，展开后保留宽字符和 emoji', () => {
  const unit = '甲👩‍💻乙';
  const view = new UserMessageView(unit.repeat(12), '❯ ');
  const preview = view.render(8).map(stripAnsi);
  assert.equal(preview.length, 6);
  assert.ok(preview.every((line) => displayWidth(line) === 8));
  assert.equal(view.hasAction(4), false);
  assert.equal(view.activate(5), 'toggle');
  const expanded = view.render(8).map(stripAnsi);
  assert.equal(expanded.length, 13);
  assert.deepEqual(
    expanded.filter((_, line) => line !== 5).map((line) => line.slice(2)),
    Array(12).fill(unit),
  );
  assert.equal(view.activate(5), 'toggle');
  assert.deepEqual(view.render(8).map(stripAnsi), preview);
});

it('展开及缩放会移动后续段，撤回仍按当前显示行数定位', () => {
  content.appendUserMessage(new UserMessageView('旧消息', '❯ '), 20);
  const rewind = content.appendUserMessage(new UserMessageView('abcdefghijklmnopqrst'.repeat(6), '❯ '), 20);
  content.breakRow();
  content.feedChar('   附件');
  content.breakRow();
  assert.equal(rewind(), 9);
  assert.ok(content.userMessageActionAt(6)?.(20));
  assert.equal(rewind(), 11);
  content.reflowMarkdown(40, () => []);
  assert.equal(content.userMessageActionAt(6), undefined);
  assert.equal(rewind(), 7);
  content.rewind(rewind());
  assert.deepEqual(snapshot(), ['❯ 旧消息']);
});

it('超长消息可以分段查看最后一行', () => {
  const view = new UserMessageView(Array.from({ length: 410 }, (_, i) => `行 ${i + 1}`).join('\n'), '❯ ');
  view.render(30);
  assert.equal(view.activate(5), 'toggle');
  let lines = view.render(30);
  assert.equal(view.activate(lines.length - 1), 'next');
  lines = view.render(30);
  assert.equal(view.activate(lines.length - 1), 'next');
  lines = view.render(30).map(stripAnsi);
  assert.equal(lines.at(-1)?.trim(), '行 410');
  assert.equal(view.activate(6), 'previous');
  assert.equal(stripAnsi(view.render(30)[0]).trim(), '❯ 行 201');
});

it('展开时保留后续流式 Markdown 段的起点', () => {
  const text = Array.from({ length: 10 }, (_, i) => `正文 ${i + 1}`).join('\n');
  content.appendUserMessage(new UserMessageView(text, '❯ '), 30);
  content.breakRow();
  content.beginSegment();
  content.setLines(['回复开始']);
  assert.ok(content.userMessageActionAt(5)?.(30));
  assert.equal(content.activeSegmentStart(), 12);
  content.setLines(['回复开始', '回复续写']);
  assert.deepEqual(snapshot().slice(-4), ['  正文 10', '', '回复开始', '回复续写']);
});
