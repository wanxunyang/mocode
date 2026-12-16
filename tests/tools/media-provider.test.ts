import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateMedia } from '../../src/media/provider.js';

const config = { baseURL: 'https://gateway.example/api/v3', apiKey: 'test-key', model: 'test-model', provider: 'ark' };
const signal = new AbortController().signal;
const json = (data: unknown) => new Response(JSON.stringify(data));
for (const provider of ['ark', 'dashscope']) {
  test(`${provider}: submit once, resume with GET and download without credentials`, async (t) => {
    const ark = provider === 'ark';
    const urls: URL[] = [];
    const mock = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
      urls.push(url);
      if (urls.length === 1) {
        assert.equal(init.method, 'POST');
        assert.ok(
          url.pathname.endsWith(
            ark ? '/contents/generations/tasks' : '/services/aigc/video-generation/video-synthesis',
          ),
        );
        if (!ark) assert.equal(new Headers(init.headers).get('X-DashScope-Async'), 'enable');
        return json(ark ? { id: 'job-1' } : { output: { task_id: 'job-1' } });
      }
      assert.notEqual(init.method, 'POST');
      if (urls.length === 2) return json(ark ? { status: 'queued' } : { output: { task_status: 'PENDING' } });
      if (urls.length === 3)
        return json(
          ark
            ? { status: 'succeeded', content: { video_url: '/result' } }
            : { output: { task_status: 'SUCCEEDED', video_url: '/result' } },
        );
      assert.equal(new Headers(init.headers).has('authorization'), false);
      return new Response('0000ftyp');
    });
    const run = (args: Record<string, unknown>) => generateMedia('video', { ...config, provider }, args, signal);
    const receipt = await run({ prompt: 'sample' });
    assert.deepEqual(receipt, { task_id: 'job-1' });
    assert.deepEqual(await run(receipt), receipt);
    assert.equal((await run(receipt)).bytes?.toString(), '0000ftyp');
    assert.equal(mock.mock.callCount(), 4);
  });
}

test('image decodes a PNG payload', async (t) => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  t.mock.method(globalThis, 'fetch', async () => json({ data: [{ b64_json: png.toString('base64') }] }));
  assert.deepEqual((await generateMedia('image', config, { prompt: 'sample' }, signal)).bytes, png);
});

test('rejects untrusted downloads, oversized responses and pre-aborted submissions', async (t) => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    ++count === 1
      ? json({ data: [{ url: 'http://localhost/secret' }] })
      : new Response('0000', { headers: { 'content-length': String(2 ** 30) } }),
  );
  await assert.rejects(generateMedia('image', config, {}, signal), /Untrusted/);
  await assert.rejects(generateMedia('video', config, { task_id: 'job-1' }, signal), /oversized/);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(generateMedia('video', config, {}, ac.signal), /abort/i);
  assert.equal(count, 2);
});
