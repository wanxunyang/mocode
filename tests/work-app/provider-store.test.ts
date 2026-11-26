/**
 * work-app 提供商存储（packages/work-app/src/provider-store.ts）测试。
 *
 * 为什么单独测：work-app 与 core 各持一份实现（不跨包 import），磁盘契约必须逐字一致，
 * 否则终端建的提供商在桌面端读不出来。这里只用临时目录，绝不碰真实 ~/.mocode。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  countPresetsByProvider,
  deleteProvider,
  isValidProviderId,
  listPresetFiles,
  listProviders,
  maskProviderKey,
  migrateProvidersFromPresets,
  providerHostOf,
  readProvider,
  saveProvider,
  summarizeProvider,
  syncPresetsToProvider,
} from '../../packages/work-app/src/provider-store.js';
import { readWorkPreset, writeWorkPreset, type WorkPresetFile } from '../../packages/work-app/src/model-config.js';

function tmpDir(tag: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `wprov-${tag}-`));
}

const baseProvider = {
  id: 'acme-gw',
  name: 'Acme Gateway',
  baseURL: 'https://gateway.acme.dev/v1',
  protocol: 'openai',
  apiKey: 'sk-acme',
};

function seedPreset(dir: string, name: string, overrides: Partial<WorkPresetFile> = {}): void {
  writeWorkPreset(path.join(dir, `${name}.json`), {
    name,
    provider: 'openai',
    baseURL: 'https://gateway.acme.dev/v1',
    apiKey: 'sk-acme',
    model: name,
    contextWindow: 128000,
    anthropicPromptCache: false,
    ...overrides,
  });
}

test('provider id 规则与 core 一致', () => {
  for (const ok of ['a', 'acme-gateway', 'a'.repeat(32)]) assert.equal(isValidProviderId(ok), true, ok);
  for (const bad of ['', 'Acme', '1acme', '-acme', 'acme_gw', 'a'.repeat(33)]) {
    assert.equal(isValidProviderId(bad), false, bad);
  }
});

test('校验：空 baseURL / 非 http 前缀 / 空 key 都拒绝，错误给 i18n key', () => {
  const noUrl = saveProvider({ id: 'x', baseURL: '', apiKey: 'k' }, tmpDir('v1'));
  assert.equal(noUrl.ok, false);
  assert.equal(!noUrl.ok && noUrl.message, 'providerForm.errorBaseUrl');

  const badUrl = saveProvider({ id: 'x', baseURL: 'gateway.example', apiKey: 'k' }, tmpDir('v2'));
  assert.equal(badUrl.ok, false);

  const noKey = saveProvider({ id: 'x', baseURL: 'https://x.dev/v1', apiKey: '  ' }, tmpDir('v3'));
  assert.equal(noKey.ok, false);
  assert.equal(!noKey.ok && noKey.message, 'providerForm.errorApiKey');

  const badId = saveProvider({ id: 'Bad', baseURL: 'https://x.dev/v1', apiKey: 'k' }, tmpDir('v4'));
  assert.equal(!badId.ok && badId.message, 'providerForm.errorId');
});

test('归一化：协议别名落 google、name 缺省用 id、promptCache 跟协议走', () => {
  const dir = tmpDir('norm');
  const gemini = saveProvider({ ...baseProvider, protocol: 'gemini' }, dir);
  assert.equal(gemini.ok && gemini.value.protocol, 'google');

  const anthropic = saveProvider(
    { id: 'anth', baseURL: 'https://api.anthropic.com', protocol: 'anthropic', apiKey: 'k' },
    dir,
  );
  assert.equal(anthropic.ok && anthropic.value.anthropicPromptCache, true);
  assert.equal(anthropic.ok && anthropic.value.name, 'anth');
});

test('读写：原子落盘无临时文件、编辑保留 createdAt、删除生效', () => {
  const dir = tmpDir('io');
  const created = saveProvider({ ...baseProvider, createdAt: '2026-01-01T00:00:00.000Z' }, dir);
  assert.ok(created.ok);
  assert.deepEqual(
    readdirSync(dir).filter((f) => f.includes('.tmp-')),
    [],
  );

  saveProvider({ ...baseProvider, name: '改名后' }, dir);
  assert.equal(readProvider('acme-gw', dir)!.name, '改名后');
  assert.equal(readProvider('acme-gw', dir)!.createdAt, '2026-01-01T00:00:00.000Z');

  saveProvider({ ...baseProvider, id: 'second', baseURL: 'https://other.dev/v1' }, dir);
  assert.deepEqual(
    listProviders(dir).map((p) => p.id),
    ['acme-gw', 'second'],
  );

  assert.equal(deleteProvider('second', dir), true);
  assert.equal(deleteProvider('second', dir), false);
  assert.equal(readProvider('second', dir), null);
});

test('坏文件与非法文件名被跳过', () => {
  const dir = tmpDir('bad');
  saveProvider(baseProvider, dir);
  writeFileSync(path.join(dir, 'broken.json'), '{ not json', 'utf8');
  writeFileSync(path.join(dir, 'Upper.json'), JSON.stringify({ id: 'Upper' }), 'utf8');
  assert.deepEqual(
    listProviders(dir).map((p) => p.id),
    ['acme-gw'],
  );
});

test('providerHostOf 与摘要：剥前缀/端口，key 打码只留末 4 位', () => {
  assert.equal(providerHostOf('https://api.deepseek.com/v1'), 'deepseek.com');
  assert.equal(providerHostOf('api.deepseek.com'), 'deepseek.com');
  assert.equal(providerHostOf(''), '');

  // 短 key 整体打码：7 位以下的串只要露末 4 位就等于漏掉大半。
  assert.equal(maskProviderKey('short'), '****');
  const saved = saveProvider({ ...baseProvider, apiKey: 'sk-acme-gateway-secret' }, tmpDir('sum'));
  assert.ok(saved.ok);
  const summary = summarizeProvider(saved.value, 3);
  assert.equal(summary.id, 'acme-gw');
  assert.equal(summary.host, 'acme.dev');
  assert.equal(summary.modelCount, 3);
  assert.equal(summary.apiKeyMasked.endsWith('cret'), true);
  assert.equal(summary.apiKeyMasked.includes('gateway'), false);
});

test('syncPresetsToProvider 只改归属本提供商的预设，且幂等', () => {
  const providers = tmpDir('sync-p');
  const models = tmpDir('sync-m');
  const saved = saveProvider(baseProvider, providers);
  assert.ok(saved.ok);
  seedPreset(models, 'acme-a', { providerId: 'acme-gw' });
  seedPreset(models, 'acme-b', { providerId: 'acme-gw' });
  seedPreset(models, 'orphan');
  seedPreset(models, 'other', { providerId: 'someone-else' });

  const updated = saveProvider(
    { ...baseProvider, baseURL: 'https://gateway.acme.dev/v2', apiKey: 'sk-new' },
    providers,
  );
  assert.ok(updated.ok);
  assert.equal(syncPresetsToProvider(updated.value, models), 2);

  const a = readWorkPreset(path.join(models, 'acme-a.json'))!;
  assert.equal(a.apiKey, 'sk-new');
  assert.equal(a.baseURL, 'https://gateway.acme.dev/v2');
  assert.equal(a.providerId, 'acme-gw');
  assert.equal(readWorkPreset(path.join(models, 'orphan.json'))!.apiKey, 'sk-acme');
  assert.equal(readWorkPreset(path.join(models, 'other.json'))!.apiKey, 'sk-acme');
  assert.equal(syncPresetsToProvider(updated.value, models), 0);
});

test('providerId 在预设读写里不丢（白名单漏字段会断在这）', () => {
  const models = tmpDir('field');
  seedPreset(models, 'with-id', { providerId: 'acme-gw' });
  seedPreset(models, 'bad-id', { providerId: 42 as unknown as string });
  const all = listPresetFiles(models);
  assert.equal(all.find((item) => item.name === 'with-id')!.preset.providerId, 'acme-gw');
  assert.equal(all.find((item) => item.name === 'bad-id')!.preset.providerId, undefined);

  const before = readWorkPreset(path.join(models, 'with-id.json'))!;
  writeWorkPreset(path.join(models, 'with-id.json'), before);
  assert.equal(readWorkPreset(path.join(models, 'with-id.json'))!.providerId, 'acme-gw');
});

test('迁移：按 协议+host 归并、盖 providerId、只盖 id 不改 key、幂等', () => {
  const providers = tmpDir('mig-p');
  const models = tmpDir('mig-m');
  seedPreset(models, 'p1');
  seedPreset(models, 'p2', { apiKey: 'sk-other' });
  seedPreset(models, 'p3', { provider: 'anthropic', baseURL: 'https://api.anthropic.com' });

  const result = migrateProvidersFromPresets({ providersDir: providers, modelsDir: models, backup: false });
  assert.ok(result);
  assert.equal(result!.presetsUpdated, 3);
  assert.equal(result!.created.length, 2);

  const list = listProviders(providers);
  const openai = list.find((p) => p.protocol === 'openai')!;
  assert.equal(openai.baseURL, 'https://gateway.acme.dev/v1');
  assert.equal(readWorkPreset(path.join(models, 'p1.json'))!.providerId, openai.id);
  // 同 host 不同 key 的预设只盖归属，不悄悄统一 key。
  assert.equal(readWorkPreset(path.join(models, 'p2.json'))!.apiKey, 'sk-other');
  assert.equal(readWorkPreset(path.join(models, 'p2.json'))!.providerId, openai.id);

  assert.equal(migrateProvidersFromPresets({ providersDir: providers, modelsDir: models, backup: false }), null);
  assert.equal(listProviders(providers).length, 2);
});

test('迁移：没有预设时什么都不做', () => {
  const providers = tmpDir('mig-e-p');
  const models = tmpDir('mig-e-m');
  assert.equal(migrateProvidersFromPresets({ providersDir: providers, modelsDir: models, backup: false }), null);
  assert.deepEqual(listProviders(providers), []);
});

test('countPresetsByProvider 只统计有归属的预设', () => {
  const models = tmpDir('count');
  seedPreset(models, 'a', { providerId: 'acme-gw' });
  seedPreset(models, 'b', { providerId: 'acme-gw' });
  seedPreset(models, 'c', { providerId: 'other' });
  seedPreset(models, 'd');
  const counts = countPresetsByProvider(models);
  assert.equal(counts.get('acme-gw'), 2);
  assert.equal(counts.get('other'), 1);
  assert.equal(counts.size, 2);
});
