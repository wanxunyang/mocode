#!/usr/bin/env node
// MoCode 的 Supervisor 宿主（Super Agent）。stdout 仅输出 NDJSON 协议事件；诊断写 stderr。
//
// 与 `mocode-agent-host` 并列：普通宿主跑「一个编码会话」，这里跑「编排对话 + 控制面」。
// 两者共用模型 Runtime 与流式事件语义，但不共享 history、工具表或会话 ID。
await import('../dist/host/supervisor-stdio.js');
