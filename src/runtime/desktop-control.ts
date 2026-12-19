import { AsyncLocalStorage } from 'node:async_hooks';
import type { ToolOutcome } from '../tools/types.js';

const reads = new Set(['inspect', 'screenshot', 'list_windows', 'zoom', 'wait', 'wait_until', 'cursor_position']);
const scope = new AsyncLocalStorage<DesktopControl>();
export const currentDesktopControl = () => scope.getStore();
export const isDesktopRead = (action: unknown) => reads.has(String(action));
type Choice = 'allow' | 'observe' | 'end';
const blocked = (output: string): ToolOutcome => ({ status: 'aborted', code: 'ABORTED', retryable: false, output });

// One decision per user task. Pointer and keyboard activity never revokes it.
export class DesktopControl {
  private state: 'new' | 'allowed' | 'observe' | 'end' = 'new';
  private pending?: Promise<void>;
  private readonly lifetime = new AbortController();
  constructor(private ask: () => Promise<Choice>) {}

  async run<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    const close = () => {
      this.state = 'end';
      this.lifetime.abort();
    };
    signal.addEventListener('abort', close, { once: true });
    try {
      signal.throwIfAborted();
      return await scope.run(this, task);
    } finally {
      signal.removeEventListener('abort', close);
      close();
    }
  }

  private request(): Promise<void> {
    if (this.pending) return this.pending;
    const pending = Promise.resolve()
      .then(async () => {
        if (this.closed()) return;
        const choice = await this.ask();
        if (!this.closed()) this.state = choice === 'allow' ? 'allowed' : choice;
      })
      .catch(() => {
        if (!this.closed()) this.state = 'observe';
      })
      .finally(() => {
        if (this.pending === pending) this.pending = undefined;
      });
    this.pending = pending;
    return pending;
  }

  private closed() {
    return this.state === 'end';
  }
  get authorized() {
    return this.state === 'allowed' && !this.pending;
  }

  async perform(
    action: string,
    signal: AbortSignal | undefined,
    execute: (signal?: AbortSignal) => Promise<ToolOutcome>,
  ): Promise<ToolOutcome> {
    const read = isDesktopRead(action);
    if (signal?.aborted || this.closed()) return blocked('Desktop control ended.');
    if (!read && this.state === 'new') await this.request();
    if (this.pending) await this.pending;
    if (signal?.aborted || this.closed()) return blocked('Desktop control ended.');
    if (!read && !this.authorized) return blocked('Observation only. Do not use other tools to operate the desktop.');
    const combined = new AbortController();
    const abort = () => combined.abort();
    this.lifetime.signal.addEventListener('abort', abort, { once: true });
    signal?.addEventListener('abort', abort, { once: true });
    try {
      return await execute(combined.signal);
    } finally {
      this.lifetime.signal.removeEventListener('abort', abort);
      signal?.removeEventListener('abort', abort);
    }
  }
}
