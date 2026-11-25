import { layoutGraph, type MemoryGraphInput } from './memory-graph.js';

globalThis.addEventListener('message', (event: MessageEvent<MemoryGraphInput>) => {
  globalThis.postMessage(layoutGraph(event.data));
});
