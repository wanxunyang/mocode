import assert from 'node:assert/strict';
import test from 'node:test';
import { readMediaConfig } from '../../src/media/config.js';
import {
  availableDeferredToolNames,
  isDeferredTool,
  isDeferredToolHardDisabled,
} from '../../src/tools/tool-activation.js';
import { searchToolsTool } from '../../src/tools/builtins/search-tools.js';
import { searchDeferredToolNames } from '../../src/config/profiles.js';

test('each media tool needs its own switch plus complete config, otherwise it is absent from discovery', async () => {
  const patch = {
    MEDIA_IMAGE_ENABLED: 'true',
    MEDIA_IMAGE_BASE_URL: 'https://images.example/v1',
    MEDIA_IMAGE_API_KEY: 'example',
    MEDIA_IMAGE_MODEL: 'model',
    MEDIA_VIDEO_ENABLED: 'false',
  };
  const old = Object.fromEntries(Object.keys(patch).map((k) => [k, process.env[k]]));
  try {
    Object.assign(process.env, patch);
    for (const name of ['generate_image', 'generate_video']) assert.ok(isDeferredTool(name));
    // 语音合成已移除：它不再是延迟工具，也不会被搜到。
    assert.equal(isDeferredTool('generate_speech'), false);
    assert.deepEqual(searchDeferredToolNames(['语音合成', 'tts']), []);
    assert.deepEqual(searchDeferredToolNames(['生图']), ['generate_image']);

    // 开关开着且配置齐全 → 进工具面；另一个类别开关为 false → 不在清单里。
    assert.equal(isDeferredToolHardDisabled('generate_image'), false);
    assert.ok(availableDeferredToolNames().includes('generate_image'));
    assert.equal(isDeferredToolHardDisabled('generate_video'), true);
    assert.ok(!availableDeferredToolNames().includes('generate_video'));

    // 关掉自己的开关，即使配置完整也必须退出工具面。
    process.env.MEDIA_IMAGE_ENABLED = 'false';
    assert.equal(readMediaConfig('image'), null);
    assert.equal(isDeferredToolHardDisabled('generate_image'), true);
    process.env.MEDIA_IMAGE_ENABLED = 'true';
    delete process.env.MEDIA_IMAGE_MODEL;
    assert.equal(isDeferredToolHardDisabled('generate_image'), true);

    // 未启用的媒体工具拿不到 schema，只得到「不可用」说明。
    const found = await searchToolsTool.execute({ tool_names: ['generate_image', 'generate_video'] });
    const output = typeof found === 'string' ? found : found.output;
    assert.ok(!output.includes('"name": "generate_image"'), output);
    assert.ok(output.includes('Not available under the current configuration'), output);
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
