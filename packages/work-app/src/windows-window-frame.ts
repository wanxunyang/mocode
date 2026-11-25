import { createRequire } from 'node:module';
import { release } from 'node:os';
import type { BrowserWindow } from 'electron';

export type Rect = { left: number; top: number; right: number; bottom: number };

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
    isWindow: user.func('int32_t __stdcall IsWindow(uintptr_t hwnd)'),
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

function sameRect(a: Rect, b: Rect): boolean {
  return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
}

/**
 * WM_NCCALCSIZE 要写回的客户区矩形（纯计算，可单测）。
 *
 * 返回 null 表示「保持 Electron 算出来的结果」——调用方据此不 encode，避免无意义的改窗口。
 *
 * 抽成纯函数不只是为了测试：真正的调用点在一个 Win32 消息回调里，那里的异常会直接
 * 杀死进程（见 installWindowsFrameFix 的注释），所以那里能少做事就少做事。
 */
export function planFrameRect(input: {
  proposed: Rect;
  client: Rect;
  zoomed: boolean;
  taskbarCanReveal: boolean;
  work?: Rect | null;
  frame: number;
}): Rect | null {
  const { proposed, client, zoomed, taskbarCanReveal, work, frame } = input;
  if (zoomed) {
    if (!taskbarCanReveal || !work) return null;
    // 最大化铺到所在屏幕的工作区，保留 Windows 给可见任务栏划定的空间。
    // 工作区比建议范围还大时不接管：那说明系统正在做别的（全屏、Snap 动画中）。
    if (work.left < proposed.left || work.top < proposed.top ||
        work.right > proposed.right || work.bottom > proposed.bottom) return null;
    return sameRect(work, client) ? null : work;
  }
  // 缩回多算的非客户区，保留窗框外侧用于原生拖拽缩放的区域。
  const fitted: Rect = {
    left: Math.min(client.left, proposed.left + frame),
    top: client.top,
    right: Math.max(client.right, proposed.right - frame),
    bottom: Math.max(client.bottom, proposed.bottom - frame),
  };
  return sameRect(fitted, client) ? null : fitted;
}

/**
 * Windows 11 的 DWM 仍按系统 DPI 裁切外沿，Electron 的内容区边距则会随显示器变化，
 * 这里挂一个窗口子类把 WM_NCCALCSIZE 算出来的客户区修正回来。
 *
 * ## 为什么这个函数里到处是 try/catch 和纯 win32 调用
 *
 * `SetWindowSubclass` 装进去的是**一个 JS 回调**（Koffi 桥接）。JS 异常没有任何合法路径
 * 穿回原生栈，Koffi 遇到回调抛错只能把进程打死 —— 系统日志里是
 * `0xc000041d`（STATUS_FATAL_USER_CALLBACK_EXCEPTION），现场看不出任何 JS 痕迹。
 *
 * 实测代价：2026-11-25 装上这个子类后连炸三次（20:53、23:04、23:05），故障偏移三次
 * 完全相同（0x609b8d），症状都是「打开窗口拖一下就整个应用消失」。所以这里必须做到：
 *
 *   1. 回调里**绝不**调用 Electron API（`win.isDestroyed()` / `win.isFullScreen()` 会重入
 *      Chromium 自己的窗口过程，正是最容易抛错的地方）—— 改用 win32 的 IsWindow/IsZoomed
 *      与窗口事件维护的普通布尔量。
 *   2. 整个回调体包在 try/catch 里；一旦出错就摘掉子类并永久停用，退回系统默认行为
 *      （视觉上有 1px 误差，远好过整个应用崩溃），并把错误交给调用方记盘。
 *   3. Koffi 需要的结构体一律填满字段，不留 undefined 让它去猜。
 *
 * `MOCODE_DISABLE_WINDOW_FRAME_FIX=1` 可以不装这个子类。
 */
export function installWindowsFrameFix(win: BrowserWindow, report?: (message: string) => void): void {
  if (process.platform !== 'win32' || Number(release().split('.')[2]) < 22000) return;
  if (process.env.MOCODE_DISABLE_WINDOW_FRAME_FIX === '1') return;
  try {
    const api = native ??= loadWin32();
    const { koffi, rect, monitorInfo, defSubclassProc } = api;
    const handle = win.getNativeWindowHandle();
    const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE();
    const monitorInfoSize = koffi.sizeof(monitorInfo);

    let taskbarCanReveal = false;
    let fullscreen = false;
    let disabled = false;
    let subclass: unknown;

    const fail = (error: unknown): void => {
      if (disabled) return;
      // 先置位：后续消息立刻短路，不再进这个可能已经不可靠的回调体。
      disabled = true;
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      // 摘子类与注销回调都必须延后：此刻还站在原生调用栈里，先 RemoveWindowSubclass
      // 会让紧跟着的 DefSubclassProc 找不到下一环；先 unregister 则会让子类握着悬空指针
      // —— 两者都是同一类 0xc000041d 崩溃。顺序：移出链 → 再释放回调。
      setImmediate(() => {
        try { api.removeWindowSubclass(hwnd, subclass as never, SUBCLASS_ID); } catch { /* 已经没了 */ }
        try { koffi.unregister(subclass as never); } catch { /* 已注销 */ }
      });
      try { report?.(`窗口边框修正已停用：${detail}`); } catch { /* 记录失败不影响降级 */ }
    };

    const proc = (window: number | bigint, message: number, wParam: number | bigint, lParam: bigint | null): number | bigint => {
      // 任何异常都不能穿出这个函数（见上面的注释）。catch 里只做纯 win32 与状态位操作。
      // 已降级时直接转给默认过程：子类还在链上（延后摘除），不能让它再执行任何逻辑。
      if (disabled) {
        try { return defSubclassProc(window, message, wParam, lParam); } catch { return 0; }
      }
      try {
        if (message === WM_NCDESTROY) {
          disabled = true;
          try { api.removeProp(window, NON_FULLSCREEN_PROPERTY); } catch { /* 属性可能已随窗口消失 */ }
          try { api.removeWindowSubclass(window, subclass as never, SUBCLASS_ID); } catch { /* 同上 */ }
          setImmediate(() => { try { koffi.unregister(subclass as never); } catch { /* 已注销 */ } });
          return defSubclassProc(window, message, wParam, lParam);
        }
        if (message !== WM_NCCALCSIZE || lParam === null || fullscreen || !api.isWindow(window)) {
          return defSubclassProc(window, message, wParam, lParam);
        }

        // lParam 指向的首个 RECT 是建议窗口范围。先让 Electron 算完，再修正它给出的内容区。
        const proposed = koffi.decode(lParam, rect) as Rect;
        const result = defSubclassProc(window, message, wParam, lParam);
        const client = koffi.decode(lParam, rect) as Rect;

        // 结构体字段全部显式给值：Koffi 遇到缺失的嵌套字段会抛错，而这里抛错就是整应用死。
        const info: { size: number; monitor: Rect; work: Rect; flags: number } = {
          size: monitorInfoSize,
          monitor: { left: 0, top: 0, right: 0, bottom: 0 },
          work: { left: 0, top: 0, right: 0, bottom: 0 },
          flags: 0,
        };
        const zoomed = Boolean(api.isZoomed(window));
        let work: Rect | null = null;
        if (zoomed && taskbarCanReveal) {
          const monitor = api.monitorFromRect(proposed, MONITOR_DEFAULTTONEAREST);
          if (monitor && api.getMonitorInfo(monitor, info)) work = info.work;
        }
        const frame = api.getSystemMetrics(SM_CXSIZEFRAME) + api.getSystemMetrics(SM_CXPADDEDBORDER);
        const fitted = planFrameRect({ proposed, client, zoomed, taskbarCanReveal, work, frame });
        if (!fitted) return result;
        koffi.encode(lParam, rect, fitted);
        return 0;
      } catch (error) {
        fail(error);
        // 退回默认：宁可 1px 边框误差，也不能让窗口过程拿不到结果。
        try { return defSubclassProc(window, message, wParam, lParam); } catch { return 0; }
      }
    };

    subclass = koffi.register(proc, koffi.pointer(api.subclassProc));
    if (!api.setWindowSubclass(hwnd, subclass as never, SUBCLASS_ID, 0)) {
      koffi.unregister(subclass as never);
      throw new Error('SetWindowSubclass failed');
    }
    // Chromium 为自动隐藏的任务栏让出 2px，避免 Shell 把占满屏幕的最大化窗口当成全屏。
    // 在首次显示前显式标记普通窗口，任务栏可保留自己的层级，内容就能填满工作区。
    const markWindowed = (): void => {
      taskbarCanReveal = Boolean(api.setProp(hwnd, NON_FULLSCREEN_PROPERTY, 1));
    };
    markWindowed();
    // 全屏状态由窗口事件维护成普通布尔量：回调里绝不去问 Electron（那会重入窗口过程）。
    win.on('enter-full-screen', () => {
      fullscreen = true;
      api.removeProp(hwnd, NON_FULLSCREEN_PROPERTY);
      taskbarCanReveal = false;
    });
    win.on('leave-full-screen', () => {
      fullscreen = false;
      markWindowed();
      if (win.isMaximized()) api.setWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_RECALCULATE_FRAME);
    });
    // 刚创建的窗口已经算过一次边距，要求系统立即再算一次。
    api.setWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_RECALCULATE_FRAME);
  } catch (error) {
    // 装不上（Koffi 缺失、Windows 版本不符…）只是失去这个视觉修正，不影响应用。
    console.warn('[MoCode] Windows window frame fix could not be enabled:', error);
    try { report?.(`窗口边框修正未启用：${error instanceof Error ? error.message : String(error)}`); } catch { /* 忽略 */ }
  }
}