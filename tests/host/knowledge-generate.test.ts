import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createKnowledgeGenerator } from '../../src/host/knowledge-generate.js';

test('knowledge generation with a simulated model', async (t) => {
  const cwd = process.cwd();
  const enabled = process.env.MEMORY_ENABLED;
  const root = mkdtempSync(path.join(tmpdir(), 'knowledge-generation-'));
  t.after(() => {
    process.chdir(cwd);
    if (enabled === undefined) delete process.env.MEMORY_ENABLED;
    else process.env.MEMORY_ENABLED = enabled;
    rmSync(root, { recursive: true, force: true });
  });
  process.chdir(root);
  process.env.MEMORY_ENABLED = 'true';
  mkdirSync('.mocode');
  const save = (body: string) =>
    writeFileSync(
      '.mocode/memory.jsonl',
      [
        { id: 'a', body, summary: '摘要' },
        { id: 'b', body: '', summary: '材料二' },
        { id: 'c', body: '未选中', summary: '其他' },
      ]
        .map((e) =>
          JSON.stringify({ ...e, name: e.id, type: 'fact', status: 'active', updatedAt: '2026-01-01T00:00:00Z' }),
        )
        .join('\n'),
    );
  save('材料一');
  const sources = [
    { id: 'b', text: '材料二' },
    { id: 'a', text: '材料一' },
  ];
  const { signal } = new AbortController();
  for (const [kind, hint] of Object.entries({
    ask: '回答问题',
    topic: '知识专题',
    weekly: '工作周报',
    retro: '复盘',
    promotion: '晋升材料',
  })) {
    await t.test(kind, async () => {
      const generate = createKnowledgeGenerator(async (messages, passed, tools) => {
        assert.equal(passed, signal);
        assert.deepEqual(tools, []);
        assert.equal(messages.length, 2);
        assert.ok(String(messages[0].content).includes(hint));
        assert.deepEqual(JSON.parse(String(messages[1].content)), {
          question: '问题',
          sources: [
            { number: 1, text: '材料二' },
            { number: 2, text: '材料一' },
          ],
        });
        return { content: '## 标题\n内容 [1][2]', toolCalls: [] };
      });
      assert.deepEqual(await generate(kind, '问题', sources, signal), { markdown: '## 标题\n内容 [1][2]' });
    });
  }
  await t.test('reject invalid model responses', async () => {
    for (const content of ['没有引用', '不存在 [3]', '零 [0]', '正确 [2]\n无引用']) {
      const generate = createKnowledgeGenerator(async () => ({ content, toolCalls: [] }));
      await assert.rejects(generate('ask', '问题', sources, signal), /引用/);
    }
    const generate = createKnowledgeGenerator(async () => ({ content: '结果 [1]', toolCalls: [{}] }));
    await assert.rejects(generate('ask', '问题', sources, signal), /工具/);
  });
  await t.test('reject changes before and during inference', async () => {
    let calls = 0;
    const generate = createKnowledgeGenerator(async () => {
      calls++;
      save('新材料');
      return { content: '内容 [1]', toolCalls: [] };
    });
    await assert.rejects(generate('topic', '', [{ id: 'a', text: '摘要' }], signal), /材料已变化/);
    assert.equal(calls, 0);
    await assert.rejects(generate('topic', '', sources, signal), /材料已变化/);
    assert.equal(calls, 1);
  });
});
