import { waitLiveHold } from '../agent/live-scope.js';
import type { InputInjector } from '../runtime/input-injector.js';
import type { RawWindow } from '../runtime/window-list.js';
import { sleepWithSignal } from '../runtime/wait-until.js';

/** Single authorised wheel gesture, paced one notch at a time; never replay a partial gesture. */
export async function liveScroll(
  input: Pick<InputInjector, 'cursorPosition' | 'moveTo' | 'scroll'>,
  target: Pick<RawWindow, 'hwnd' | 'pid' | 'rect'>,
  windows: () => Promise<RawWindow[]>,
  canContinue: () => boolean,
  x: number,
  y: number,
  direction: Parameters<InputInjector['scroll']>[0],
  count: number,
  intervalMs: number,
  signal?: AbortSignal,
): Promise<string> {
  let sent = 0;
  function check(): void {
    signal?.throwIfAborted();
    if (!canContinue()) throw new Error('Desktop input interrupted');
  }
  async function verifyTarget(): Promise<void> {
    await waitLiveHold(signal);
    check();
    const top = (await windows()).find(
      ({ minimized, cloaked, rect }) =>
        !minimized && !cloaked && x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h,
    );
    check();
    if (
      !top?.foreground ||
      top.hwnd !== target.hwnd ||
      top.pid !== target.pid ||
      top.rect.x !== target.rect.x ||
      top.rect.y !== target.rect.y ||
      top.rect.w !== target.rect.w ||
      top.rect.h !== target.rect.h
    ) {
      throw new Error('Foreground window, geometry or scroll target changed');
    }
  }
  try {
    await verifyTarget();
    check();
    await input.moveTo(x, y);
    while (sent < count) {
      check();
      if (sent) await sleepWithSignal(intervalMs, signal);
      await verifyTarget();
      const pos = await input.cursorPosition();
      check();
      if (pos.x !== x || pos.y !== y) throw new Error('Pointer moved');
      await input.scroll(direction, 1);
      sent++;
    }
  } catch (cause) {
    throw new Error(
      `Interrupted after ${sent}/${count} scrolls; recheck before continuing: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  return `Sent ${sent} ${direction} wheel clicks at (${x}, ${y}); verify the visible result, not the number of pages.`;
}
