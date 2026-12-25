import { AsyncLocalStorage } from 'node:async_hooks';

// Spawned workers inherit the parent turn's owner but not its review authority.
const delegated = new AsyncLocalStorage<boolean>();
export function inDelegatedReviewScope(): boolean {
  return delegated.getStore() === true;
}
export function withToolReviewScope<T>(name: string, execute: () => T): T {
  return name === 'sub-agent' || name === 'arena' || name === 'run_skill' ? delegated.run(true, execute) : execute();
}
