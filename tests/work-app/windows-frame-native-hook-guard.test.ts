/**
 * Windows 标题栏必须由 Electron 自己管理。
 *
 * 这里曾用 Koffi 把 JavaScript 回调装成 Win32 SetWindowSubclass 窗口过程，试图修正
 * WM_NCCALCSIZE 的边框像素。真人拖动窗口时，回调边界会以 0xc000041d
 * (STATUS_FATAL_USER_CALLBACK_EXCEPTION) 杀掉主进程；异常可能发生在进入 JS 前或返回值
 * 封送阶段，所以回调体里的 try/catch 不能形成安全边界。
 *
 * 这条结构测试锁住真正的不变量：work-app 不再自行接管窗口过程，只使用 Electron 的
 * titleBarStyle/titleBarOverlay。视觉上的边框差异不能用原生 JS 回调修补。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

function findRepoRoot(): string {
  let dir = import.meta.dirname;
  for (;;) {
    if (existsSync(path.join(dir, 'packages', 'work-app', 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`找不到仓库根目录（从 ${import.meta.dirname} 向上）`);
    dir = parent;
  }
}

function sourceText(dir: string): string {
  const chunks: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      chunks.push(sourceText(full));
    } else if (/\.(?:ts|js|cjs|mjs)$/.test(entry.name)) {
      chunks.push(readFileSync(full, 'utf8'));
    }
  }
  return chunks.join('\n');
}

const root = findRepoRoot();
const appRoot = path.join(root, 'packages', 'work-app');
const mainSource = readFileSync(path.join(appRoot, 'src', 'main.ts'), 'utf8');
const allSource = sourceText(path.join(appRoot, 'src'));
const packageJson = JSON.parse(readFileSync(path.join(appRoot, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
};

test('Windows 主窗口只使用 Electron 管理的标题栏', () => {
  assert.match(mainSource, /titleBarStyle:\s*'hidden'/);
  assert.match(mainSource, /titleBarOverlay:/);
  assert.doesNotMatch(mainSource, /installWindowsFrameFix|windows-window-frame/);
});

/**
 * 那圈 8px 白边只能靠 thickFrame:false 关掉（Win32 窗口矩形 = 客户区，frame 全 0）。
 * 若有人为了恢复原生拖边缩放把它删掉，白边会在下一次拖动窗口后立刻回来——
 * 这是一次真实回归，用结构测试钉住。
 */
test('Windows 主窗口关闭厚边框以消除四周透明环', () => {
  assert.match(mainSource, /thickFrame:\s*false/);
  // 关掉厚边框后，原生按钮只能由 titleBarOverlay 提供，二者必须同时存在。
  assert.match(mainSource, /titleBarOverlay:/);
});

/**
 * 圆角只能自绘：thickFrame:false 之后 Electron 会把 rounded_corner_ 强制置 false
 * （native_window_views.cc），DWM 不再给窗口画圆角。这条链少任何一环，四角就会
 * 退回直角（用户已实测反馈过一次）：
 *   1. 主窗口必须 transparent:true，否则窗口底色把裁掉的角重新填成方块；
 *   2. 裁切必须在 body 上叠加 contain:paint —— #wallpaper-layer 与 .modal 都是
 *      position:fixed，只有 border-radius+overflow:hidden 时它们绕过圆角铺到角上；
 *   3. 最大化/全屏要切回方角，否则窗口贴满工作区时四角漏出桌面。
 */
test('Windows 主窗口自绘圆角，最大化时切回方角', () => {
  assert.match(mainSource, /transparent:\s*true/);
  const style = readFileSync(path.join(appRoot, 'src', 'renderer', 'style.css'), 'utf8');
  assert.match(style, /\[data-window-frame="rounded"\] body\s*\{[^}]*border-radius[^}]*contain:\s*paint/);
  const rendererSource = readFileSync(path.join(appRoot, 'src', 'renderer', 'renderer.ts'), 'utf8');
  assert.match(rendererSource, /onWindowState\(\(state\) => \{\s*document\.documentElement\.dataset\.windowFrame/);
});

test('work-app 不再把 JavaScript 回调挂进 Win32 窗口过程', () => {
  for (const forbidden of ['SetWindowSubclass', 'DefSubclassProc', 'WM_NCCALCSIZE', 'koffi.register']) {
    assert.equal(allSource.includes(forbidden), false, `不允许重新引入 ${forbidden}`);
  }
});

test('work-app 不再携带只为窗口过程回调引入的 Koffi', () => {
  assert.equal(packageJson.dependencies?.koffi, undefined);
  assert.equal(packageJson.optionalDependencies?.koffi, undefined);
});
