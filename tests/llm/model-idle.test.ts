import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import { __setChatCreateImpl, chat } from '../../src/llm/index.js';

const chunk = (delta: object) => ({ choices: [{ delta }] });
const messages = [{ role: 'user' as const, content: 'test' }];
const hung = new Promise<never>(() => {});
afterEach(() => __setChatCreateImpl(null));

test('工具参数停滞：空心跳不续期，重连丢弃半截参数，正文跨块去重', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals: AbortSignal[] = [];
  const retries: string[] = [];
  let text = '';
  __setChatCreateImpl(async (_, opts) => {
    signals.push(opts!.signal!);
    return (async function* () {
      if (signals.length === 1) {
        yield chunk({ content: '检查' });
        yield chunk({ tool_calls: [{ function: { name: 'run_command', arguments: '{' } }] });
        t.mock.timers.tick(29_999);
        yield chunk({});
        await hung;
      }
      yield chunk({ content: '检' });
      yield chunk({ content: '查进程' });
      yield chunk({ tool_calls: [{ id: 'new', function: { name: 'run_command', arguments: '{}' } }] });
    })();
  });
  const result = chat(messages, {
    onText: (s) => {
      text += s;
    },
    onRetry: (r) => retries.push(r.code),
  });
  await flush();
  assert.equal(signals[0].aborted, false);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(signals[0].aborted, true);
  assert.deepEqual((await result).toolCalls, [{ id: 'new', name: 'run_command', arguments: '{}' }]);
  assert.equal(text, '检查进程');
  assert.deepEqual(retries, ['MODEL_STREAM_IDLE']);
});

test('首次有效增量前等待90秒，最多重连两次', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retries: number[] = [];
  __setChatCreateImpl(async () => hung);
  const done = assert.rejects(chat(messages, { onRetry: (r) => retries.push(r.attempt) }), /90 秒/);
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(89_999);
    assert.equal(retries.length, i);
    t.mock.timers.tick(1);
    await flush();
  }
  await done;
  assert.deepEqual(retries, [1, 2]);
});

test('持续思考和生成参数超过5分钟不中断', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  __setChatCreateImpl(async () =>
    (async function* () {
      for (let i = 0; i < 12; i++) {
        yield chunk(i < 6 ? { reasoning_content: 'a' } : { tool_calls: [{ function: { arguments: 'a' } }] });
        t.mock.timers.tick(29_000);
      }
    })(),
  );
  const result = await chat(messages, { onRetry: () => assert.fail('意外重连') });
  assert.equal(result.toolCalls[0].arguments, 'aaaaaa');
});

test('主动取消不重试，即使上游忽略 abort', async () => {
  const ctrl = new AbortController();
  __setChatCreateImpl(async () => hung);
  const result = chat(messages, { onRetry: () => assert.fail('意外重连') }, ctrl.signal);
  ctrl.abort();
  await assert.rejects(result, { name: 'AbortError' });
});
