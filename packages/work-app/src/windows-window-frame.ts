import { createRequire } from 'node:module';
import { release } from 'node:os';
import type { BrowserWindow } from 'electron';

type Rect = { left: number; top: number; right: number; bottom: number };

const WM_NCCALCSIZE = 0x0083;
const WM_NCDESTROY = 0x0082;
const SWP_RECALCULATE_FRAME = 0x0037; // FRAMECHANGED | NOACTIVATE | NOZORDER | NOMOVE | NOSIZE
const MONITOR_DEFAULTTONEAREST = 2;
const SM_CXSIZEFRAME = 32;
const SM_CXPADDEDBORDER = 92;
const SUBCLASS_ID = 1;
const NON_FULLSCREEN_PROPERTY = 'NonRudeHWND';

const requireNative = createRequire(import.meta.url);
let native: ReturnType<typeof loadWin32> | undefined;

function loadWin32() {
  const koffi = requireNative('koffi') as typeof import('koffi');
  const user = koffi.load('user32.dll');
  const controls = koffi.load('comctl32.dll');
  const rect = koffi.struct('RECT', { left: 'int32_t', top: 'int32_t', right: 'int32_t', bottom: 'int32_t' });
  const monitorInfo = koffi.struct('MONITORINFO', { size: 'uint32_t', monitor: rect, work: rect, flags: 'uint32_t' });
  const subclassProc = koffi.proto('intptr_t __stdcall SubclassProc(uintptr_t hwnd, uint32_t message, uintptr_t wParam, void *lParam, uintptr_t id, uintptr_t data)');
  return {
    koffi, rect, monitorInfo, subclassProc,
    getSystemMetrics: user.func('int32_t __stdcall GetSystemMetrics(int32_t index)'),
    isZoomed: user.func('int32_t __stdcall IsZoomed(uintptr_t hwnd)'),
    monitorFromRect: user.func('uintptr_t __stdcall MonitorFromRect(const RECT *rect, uint32_t flags)'),
    getMonitorInfo: user.func('int32_t __stdcall GetMonitorInfoW(uintptr_t monitor, _Inout_ MONITORINFO *info)'),
    setWindowPos: user.func('int32_t __stdcall SetWindowPos(uintptr_t hwnd, uintptr_t after, int32_t x, int32_t y, int32_t width, int32_t height, uint32_t flags)'),
    setProp: user.func('int32_t __stdcall SetPropW(uintptr_t hwnd, str16 name, uintptr_t value)'),
    removeProp: user.func('uintptr_t __stdcall RemovePropW(uintptr_t hwnd, str16 name)'),
    setWindowSubclass: controls.func('int32_t __stdcall SetWindowSubclass(uintptr_t hwnd, SubclassProc *proc, uintptr_t id, uintptr_t data)'),
    removeWindowSubclass: controls.func('int32_t __stdcall RemoveWindowSubclass(uintptr_t hwnd, SubclassProc *proc, uintptr_t id)'),
    defSubclassProc: controls.func('intptr_t __stdcall DefSubclassProc(uintptr_t hwnd, uint32_t message, uintptr_t wParam, void *lParam)'),
  };
}

export function installWindowsFrameFix(win: BrowserWindow): void {
  // Windows 11 的 DWM 仍按系统 DPI 裁切外沿，Electron 的内容区边距则会随显示器变化。
  if (process.platform !== 'win32' || Number(release().split('.')[2]) < 22000) return;
  try {
    const api = native ??= loadWin32();
    const { koffi, rect, monitorInfo, defSubclassProc } = api;
    const handle = win.getNativeWindowHandle();
    const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE();
    const monitorInfoSize = koffi.sizeof(monitorInfo);
    let taskbarCanReveal = false;

    const subclass = koffi.register((window: number | bigint, message: number, wParam: number | bigint, lParam: bigint | null) => {
      if (message === WM_NCDESTROY) {
        // 等当前原生调用栈退完再释放回调，关闭窗口时不会留下悬空函数指针。
        api.removeProp(window, NON_FULLSCREEN_PROPERTY);
        api.removeWindowSubclass(window, subclass, SUBCLASS_ID);
        setImmediate(() => koffi.unregister(subclass));
      }
      if (message !== WM_NCCALCSIZE || lParam === null || win.isDestroyed() || win.isFullScreen()) {
        return defSubclassProc(window, message, wParam, lParam);
      }

      // lParam 指向的首个 RECT 是建议窗口范围。先让 Electron 算完，再修正它给出的内容区。
      const proposed = koffi.decode(lParam, rect) as Rect;
      const result = defSubclassProc(window, message, wParam, lParam);
      const client = koffi.decode(lParam, rect) as Rect;
      let fitted: Rect;
      if (api.isZoomed(window)) {
        if (!taskbarCanReveal) return result;
        const info: { size: number; work?: Rect } = { size: monitorInfoSize };
        const monitor = api.monitorFromRect(proposed, MONITOR_DEFAULTTONEAREST);
        if (!api.getMonitorInfo(monitor, info) || !info.work) return result;
        // 最大化铺到所在屏幕的工作区，保留 Windows 给可见任务栏划定的空间。
        const work = info.work;
        if (work.left < proposed.left || work.top < proposed.top ||
            work.right > proposed.right || work.bottom > proposed.bottom) return result;
        fitted = work;
      } else {
        // 缩回多算的非客户区，保留窗框外侧用于原生拖拽缩放的区域。
        const frame = api.getSystemMetrics(SM_CXSIZEFRAME) + api.getSystemMetrics(SM_CXPADDEDBORDER);
        fitted = {
          left: Math.min(client.left, proposed.left + frame),
          top: client.top,
          right: Math.max(client.right, proposed.right - frame),
          bottom: Math.max(client.bottom, proposed.bottom - frame),
        };
      }
      if (fitted.left === client.left && fitted.top === client.top &&
          fitted.right === client.right && fitted.bottom === client.bottom) return result;
      koffi.encode(lParam, rect, fitted);
      return 0;
    }, koffi.pointer(api.subclassProc));

    if (!api.setWindowSubclass(hwnd, subclass, SUBCLASS_ID, 0)) {
      koffi.unregister(subclass);
      throw new Error('SetWindowSubclass failed');
    }
    // Chromium 为自动隐藏的任务栏让出 2px，避免 Shell 把占满屏幕的最大化窗口当成全屏。
    // 在首次显示前显式标记普通窗口，任务栏可保留自己的层级，内容就能填满工作区。
    const markWindowed = (): void => {
      taskbarCanReveal = Boolean(api.setProp(hwnd, NON_FULLSCREEN_PROPERTY, 1));
    };
    markWindowed();
    win.on('enter-full-screen', () => {
      api.removeProp(hwnd, NON_FULLSCREEN_PROPERTY);
      taskbarCanReveal = false;
    });
    win.on('leave-full-screen', () => {
      markWindowed();
      if (win.isMaximized()) api.setWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_RECALCULATE_FRAME);
    });
    // 刚创建的窗口已经算过一次边距，要求系统立即再算一次。
    api.setWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_RECALCULATE_FRAME);
  } catch (error) {
    console.warn('[MoCode] Windows window frame fix could not be enabled:', error);
  }
}
