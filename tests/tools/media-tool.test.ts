import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateImageTool } from '../../src/tools/builtins/media.js';
import { setSandboxRoot, getSandboxRoot } from '../../src/sandbox/root.js';

test('image tool saves a new workspace file; rejects overwrite, traversal and linked parents before charging', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'media-tool-'));
  const prior = getSandboxRoot();
  const env = {
    MEDIA_IMAGE_ENABLED: 'true',
    MEDIA_IMAGE_BASE_URL: 'https://test.invalid/v1',
    MEDIA_IMAGE_API_KEY: 'test',
    MEDIA_IMAGE_MODEL: 'test',
  };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const fetchBefore = globalThis.fetch;
  try {
    setSandboxRoot(root);
    Object.assign(process.env, env);
    let charged = 0;
    const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
    globalThis.fetch = async () => {
      charged++;
      return Response.json({ data: [{ b64_json: png.toString('base64') }] });
    };
    const result = await generateImageTool.execute({ prompt: 'test' });
    assert.equal(typeof result, 'object');
    if (typeof result === 'string') throw new Error(result);
    assert.equal(result.status, 'success', result.output);
    const file = JSON.parse(result.output).path;
    assert.deepEqual(await readFile(path.join(root, file)), png);
    await symlink(os.tmpdir(), path.join(root, 'linked'), 'junction');
    for (const output_path of [file, '../outside.png', 'linked/out.png']) {
      const fail = await generateImageTool.execute({ prompt: 'test', output_path });
      assert.ok(typeof fail === 'object' && fail.status === 'error');
    }
    assert.equal(charged, 1);
  } finally {
    setSandboxRoot(prior);
    globalThis.fetch = fetchBefore;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(root, { recursive: true, force: true });
  }
});
