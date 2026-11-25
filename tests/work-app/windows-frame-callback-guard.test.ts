/**
 * 结构护栏：Win32 窗口子类回调里**不许碰 Electron 对象**。
 *
 * 为什么值得用测试锁住：这个回调由 Koffi 桥接进原生栈，里面抛出的任何 JS 异常都没有
 * 合法路径回到 JS —— 进程直接以 0xc000041d（STATUS_FATAL_USER_CALLBACK_EXCEPTION）消失，
 * 现场不留任何堆栈。2026-11-25 就这样连炸三次：装上边框修正后，打开窗口拖一下就整个应用
 * 退出，三次故障偏移完全相同（0x609b8d）。
 *
 * 最可疑的一条正是回调里调了 `win.isDestroyed()` / `win.isFullScreen()`：那是重入
 * Chromium 自己的窗口过程，而 WM_NCCALCSIZE 恰好正在这个窗口过程里被处理。所以这里的
 * 不变量是：回调只允许用纯 win32 调用（IsWindow / IsZoomed / GetSystemMetrics…）、Koffi
 * 编解码，以及由窗口事件维护的普通布尔量。
 *
 * 这条测试读源码而不是跑代码：它要防的是「以后有人顺手在里面加一句 win.xxx()」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * 源码路径不能写死：测试编译到 dist-tests/ 后 `import.meta.dirname` 是
 * dist-tests/tests/work-app，与源码树不再同级。向上找到仓库根（以这个源文件存在为准）。
 */
function findSource(): string {
  const relative = path.join('packages', 'work-app', 'src', 'windows-window-frame.ts');
  let dir = import.meta.dirname;
  for (;;) {
    const candidate = path.join(dir, relative);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`找不到 ${relative}（从 ${import.meta.dirname} 向上）`);
    dir = parent;
  }
}

const source = readFileSync(findSource(), 'utf8');

/** 取 `const proc = (...) => {` 到 `subclass = koffi.register` 之间的回调体。 */
function callbackBody(): string {
  const start = source.indexOf('const proc = ');
  assert.ok(start > 0, '没找到窗口子类回调 proc —— 结构变了就更新这条测试');
  const end = source.indexOf('subclass = koffi.register', start);
  assert.ok(end > start, '没找到 koffi.register 调用点');
  return source.slice(start, end);
}

test('窗口子类回调里不出现 BrowserWindow 的任何方法调用', () => {
  const body = callbackBody();
  for (const forbidden of [
    'win.isDestroyed',
    'win.isFullScreen',
    'win.isMaximized',
    'win.webContents',
    'win.getBounds',
    'win.setBounds',
  ]) {
    assert.equal(
      body.includes(forbidden),
      false,
      `回调里不允许出现 ${forbidden}（会重入 Chromium 窗口过程 → 0xc000041d）`,
    );
  }
});

test('窗口子类回调整体包在 try/catch 里，且 catch 只做降级', () => {
  const body = callbackBody();
  assert.match(body, /try \{/, '回调体必须包在 try 中');
  assert.match(body, /catch \(error\) \{\s*fail\(error\)/, 'catch 必须先走 fail() 降级');
});

test('已降级的回调直接转给默认过程，不再执行任何逻辑', () => {
  const body = callbackBody();
  assert.match(body, /if \(disabled\) \{[\s\S]*?defSubclassProc/, 'disabled 时必须短路到 DefSubclassProc');
});

test('摘子类与注销回调都被延后到原生栈退出之后', () => {
  // 在原生调用栈里同步 RemoveWindowSubclass / unregister 会留下悬空函数指针，
  // 同样以 0xc000041d 结束。
  const start = source.indexOf('const fail = ');
  const end = source.indexOf('const proc = ', start);
  const failBody = source.slice(start, end);
  assert.match(
    failBody,
    /setImmediate\(\(\) => \{[\s\S]*?removeWindowSubclass[\s\S]*?unregister/,
    '必须先移除再注销，且都在 setImmediate 里',
  );
  assert.equal(
    /^\s*api\.removeWindowSubclass/m.test(failBody.replace(/setImmediate\([\s\S]*$/, '')),
    false,
    'setImmediate 之外不允许同步摘子类',
  );
});
