import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, type Browser } from 'playwright';
import { openSession, closeSession } from '../../src/runtime/browser-manager.js';

test('并发接管时只唤起一次未打开的 MoCode 面板，后续复用页面', async (t) => {
  const previous = process.env.MOCODE_BROWSER_CDP_URL;
  process.env.MOCODE_BROWSER_CDP_URL = 'http://127.0.0.1:9222';
  t.after(() => {
    if (previous === undefined) delete process.env.MOCODE_BROWSER_CDP_URL;
    else process.env.MOCODE_BROWSER_CDP_URL = previous;
  });
  let opens = 0;
  const panel = {
    url: () => 'about:blank#mocode-browser-panel',
    isClosed: () => false,
    on() {},
    off() {},
    setDefaultTimeout() {},
    viewportSize: () => null,
    title: async () => '',
  };
  const shell = {
    url: () => 'file:///app/renderer/index.html',
    evaluate: async () => {
      opens++;
      setTimeout(() => pages.push(panel), 10);
      return true;
    },
  };
  const pages: unknown[] = [shell];
  const browser = { contexts: () => [{ pages: () => pages }] } as unknown as Browser;
  t.mock.method(chromium, 'connectOverCDP', async () => browser);
  const [a, b] = await Promise.all([openSession(), openSession()]);
  assert.equal(a.sessionId, b.sessionId);
  assert.equal(a.url, panel.url());
  await closeSession(a.sessionId);
  await openSession();
  assert.equal(opens, 1);
  await closeSession(a.sessionId);
});
