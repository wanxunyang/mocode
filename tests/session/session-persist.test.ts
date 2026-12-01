import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../../src/config/index.js';
import type { ChatMessage } from '../../src/llm/index.js';
import { loadSession, saveSession } from '../../src/session/persist.js';

test('session: 会话损坏时 fail closed，不返回半份记录', () => {
  const root = mkdtempSync(join(tmpdir(), 'mocode-session-broken-test-'));
  const previousSessionDir = config.sessionDir;
  config.sessionDir = root;
  const id = '20260905-120000';
  const sessionFile = join(root, id, 'session.json');
  const history: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'continue implementation' },
  ];

  try {
    saveSession(history, id, ['continue implementation']);
    const roundTrip = loadSession(id);
    assert.ok(roundTrip);
    assert.deepEqual(roundTrip.history, history);
    assert.deepEqual(roundTrip.queryHistory, ['continue implementation']);

    writeFileSync(sessionFile, '{broken-json', 'utf8');
    assert.equal(loadSession(id), null, '整份 session 损坏时应 fail closed');
  } finally {
    config.sessionDir = previousSessionDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test('session: DeepSeek 工具轮/最终轮 reasoning_content 与旧消息一起完整往返', () => {
  const root = mkdtempSync(join(tmpdir(), 'mocode-session-reasoning-test-'));
  const previousSessionDir = config.sessionDir;
  config.sessionDir = root;
  const id = '20261117-120000';
  const history: ChatMessage[] = [
    { role: 'user', content: 'read a file' },
    {
      role: 'assistant',
      content: null,
      reasoning_content: 'think-before-tool',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'contents' },
    { role: 'assistant', content: 'done', reasoning_content: 'think-final' },
    { role: 'assistant', content: 'old session without reasoning' },
  ];
  try {
    saveSession(history, id);
    assert.deepEqual(loadSession(id)?.history, history);
  } finally {
    config.sessionDir = previousSessionDir;
    rmSync(root, { recursive: true, force: true });
  }
});
