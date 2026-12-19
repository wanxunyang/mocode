import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureInspectFrame, observePatternSubmission } from '../../src/tools/builtins/computer.js';

const target = { hwnd: 42, pid: 13, summary: 'clicked via invoke pattern' };
const windows = async () => [target];

test('pattern 默认只观察窗口，无截图或图像负载', async () => {
  const result = await observePatternSubmission(target, false, windows, async () => assert.fail('unexpected capture'));
  assert.equal(result.status, 'success');
  assert.equal(result.modelAttachments, undefined);
  assert.match(result.output, /unverified/);
});

test('pattern 显式要求截图时只抓取指定窗口', async () => {
  const result = await observePatternSubmission(target, true, windows, async (hwnd) => `image:${hwnd}`);
  assert.equal(result.modelAttachments?.[0]?.dataUrl, 'image:42');
});

test('窗口换进程或截屏失败时禁止重试，不回退桌面', async () => {
  let captures = 0;
  for (const list of [async () => [{ hwnd: 42, pid: 14 }], windows]) {
    const result = await observePatternSubmission(target, true, list, async () => {
      captures++;
      throw new Error('closed');
    });
    assert.equal(result.status, 'error');
    assert.equal(result.retryable, false);
    assert.match(result.output, /Already submitted.*Do not repeat/);
  }
  assert.equal(captures, 1);
});

test('inspect 指定窗口只读该窗口，失败也不截前台；未指定保留主屏', async () => {
  let primary = 0;
  const desktop = async () => ++primary;
  assert.equal(await captureInspectFrame(42, async (hwnd) => hwnd, desktop), 42);
  await assert.rejects(
    captureInspectFrame(
      42,
      async () => {
        throw new Error('lost');
      },
      desktop,
    ),
    /lost/,
  );
  assert.equal(primary, 0);
  assert.equal(await captureInspectFrame(undefined, async (hwnd) => hwnd, desktop), 1);
});
