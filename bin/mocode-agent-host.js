#!/usr/bin/env node
// MoCode 的本地 Agent Host。stdout 仅输出 NDJSON 协议事件；诊断写 stderr。
if (process.argv[2] === '--owner-memory-graph') {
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
