import { AsyncLocalStorage } from 'node:async_hooks';
import { sleepWithSignal } from '../runtime/wait-until.js';

import type { MediaShadow } from '../tools/live-media-shadow.js';
export class LiveScope {
  media?: ReturnType<MediaShadow['begin']>;
  readonly cache = new Map<string, unknown>();
  private until = 0;
  constructor(readonly enabled: () => boolean) {}
  run<T>(fn: () => T): T {
    return scope.run(this, fn);
  }
  hold(): void {
    if (this.enabled()) this.until = performance.now() + 1800;
  }
  async wait(signal?: AbortSignal): Promise<void> {
    while (this.enabled() && this.until > performance.now()) {
      await sleepWithSignal(Math.ceil(this.until - performance.now()), signal);
    }
    signal?.throwIfAborted();
  }
}
const scope = new AsyncLocalStorage<LiveScope>();
export function isLiveVoice(): boolean {
  return scope.getStore()?.enabled() === true;
}
export function liveMediaShadow() {
  const current = scope.getStore();
  return current?.enabled() ? current.media : undefined;
}
export function liveCache(): Map<string, unknown> | undefined {
  return scope.getStore()?.cache;
}
export function waitLiveHold(signal?: AbortSignal) {
  return scope.getStore()?.wait(signal);
}
