import { setTimeout as sleep } from 'node:timers/promises';
import type { InputInjector } from './input-injector.js';

/** Keep the full gesture inside one call; separate down calls are released on return. */
export async function dragGesture(
  injector: Pick<InputInjector, 'moveTo' | 'mouseDown' | 'dragTo' | 'mouseUp'>,
  start: [number, number],
  end: [number, number],
  signal?: AbortSignal,
  wait: (ms: number) => Promise<void> = (ms) => sleep(ms, undefined, { signal }),
): Promise<void> {
  signal?.throwIfAborted();
  await injector.moveTo(...start);
  await wait(40);
  try {
    await injector.mouseDown('left');
    await wait(80);
    for (let step = 1; step <= 16; step++) {
      signal?.throwIfAborted();
      const t = step / 16;
      await injector.dragTo(
        Math.round(start[0] + (end[0] - start[0]) * t),
        Math.round(start[1] + (end[1] - start[1]) * t),
      );
      await wait(16);
    }
    await wait(80);
  } finally {
    // Release must not inherit the cancelled gesture signal.
    await injector.mouseUp('left');
  }
}
