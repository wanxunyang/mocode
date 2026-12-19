import { AsyncLocalStorage } from 'node:async_hooks';
import { computerEpoch } from './input-takeover.js';

// Keep the snapshot token inside this dispatch, including deferred calls and lock waits.
const active = new AsyncLocalStorage<ComputerBatch>();
export class ComputerBatch {
  private readonly epoch = computerEpoch();
  private snapshot?: object;
  private readonly refs = new Set<string>();
  stopped = false;

  run<T>(execute: () => T): T {
    return active.run(this, execute);
  }

  canContinue(): boolean {
    return !this.stopped && this.epoch === computerEpoch();
  }

  bind(snapshot: object | null, ref: string): void {
    if (!this.canContinue() || !snapshot || (this.snapshot && snapshot !== this.snapshot) || this.refs.has(ref)) {
      throw new Error('Desktop batch interrupted or target changed. Inspect again before continuing.');
    }
    this.snapshot = snapshot;
    this.refs.add(ref);
  }
}
export const currentComputerBatch = (): ComputerBatch | undefined => active.getStore();
