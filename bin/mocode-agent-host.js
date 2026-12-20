#!/usr/bin/env node
// MoCode 的本地 Agent Host。stdout 仅输出 NDJSON 协议事件；诊断写 stderr。
if (process.argv[2] === '--desktop-rollback') {
  const { RollbackStore } = await import('../dist/rollback/store.js');
  const { resolve } = await import('node:path');
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  const { id, prompts, index, token, paths } = JSON.parse(input);
  if (
    !/^[\w-]+$/.test(id) ||
    !Array.isArray(prompts) ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= prompts.length
  )
    throw new Error('Invalid rollback');
  const store = new RollbackStore(process.cwd(), resolve('.mocode', 'sessions'));
  if (!store.loadSnapshots(id)) throw new Error('Snapshots unavailable');
  const result = store.desktopRollback(prompts, index, token, paths);
  if (token !== undefined) store.persistSnapshots(id);
  process.stdout.write(JSON.stringify(result));
} else if (process.argv[2] === '--owner-memory-graph') {
  const { readOwnerGraphRequest } = await import('../dist/memory/owner-graph.js');
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 1_000_000) throw new Error('Owner graph request is too large.');
  }
  process.stdout.write(JSON.stringify(readOwnerGraphRequest(JSON.parse(input))));
} else {
  await import('../dist/host/stdio.js');
}
