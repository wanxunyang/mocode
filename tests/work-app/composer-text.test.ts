import assert from 'node:assert/strict';
import { it } from 'node:test';
import { isLongComposerText, mergeComposerText } from '../../packages/work-app/src/renderer/composer-text.js';

it('将多行内容和长单行识别为可折叠文本，短输入和空白照常处理', () => {
  assert.equal(isLongComposerText('短消息\n第二行'), false);
  assert.equal(isLongComposerText(' \r\n'.repeat(5000)), false);
  assert.equal(isLongComposerText('a'.repeat(2000)), true);
  assert.equal(isLongComposerText(Array(16).fill('正文').join('\r\n')), true);
});

it('发送时按输入顺序合并卡片和当前草稿，保留片段内的原始空白', () => {
  const parts = ['示例一\n  下一行', '示例二\n\n末尾'];
  assert.equal(mergeComposerText(parts, '比较上面的示例'), '示例一\n  下一行\n\n示例二\n\n末尾\n\n比较上面的示例');
  assert.equal(mergeComposerText(parts, ''), parts.join('\n\n'));
  assert.equal(mergeComposerText([], '  短消息  '), '  短消息  ');
});
