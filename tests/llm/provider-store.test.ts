/**
 * 提供商存储（src/config/providers.ts）测试。
 * 全部落到 mkdtemp 出来的临时目录，绝不碰真实的 ~/.mocode。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  countPresetsByProvider,
  deleteProvider,
  findProviderForEndpoint,
  isValidProviderId,
  listProviders,
  migrateProvidersFromPresets,
  normalizeProviderRecord,
  providerHostOf,
  readProvider,
  saveProvider,
  syncPresetsToProvider,
} from '../../src/config/providers.js';
import { listPresets, readPreset, savePreset } from '../../src/config/presets.js';

function tmpDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `moprov-${tag}-`));
}

const baseProvider = {
  id: 'acme-gw',
  name: 'Acme Gateway',
  baseURL: 'https://gateway.acme.dev/v1',
  protocol: 'openai' as const,
  apiKey: 'sk-acme',
};

function seedPreset(dir: string, name: string, extra: Record<string, unknown> = {}): void {
  savePreset(
    {
      name,
      provider: 'openai',
      baseURL: 'https://gateway.acme.dev/v1',
      apiKey: 'sk-acme',
      model: name,
      contextWindow: 128000,
      anthropicPromptCache: false,
      ...extra,
    },
    dir,
  );
}

test('provider id 规则:小写字母开头、允许连字符、上限 32', () => {
  for (const ok of ['a', 'acme-gateway', 'x1-y2', 'a'.repeat(32)]) {
    assert.equal(isValidProviderId(ok), true, ok);
  }
  for (const bad of ['', 'Acme', '1acme', '-acme', 'acme_gw', 'acme gw', 'a'.repeat(33)]) {
    assert.equal(isValidProviderId(bad), false, bad);
  }
});

test('规范化:缺 baseURL/apiKey 抛错;defaults 里 protocol 归一、promptCache 跟协议走', () => {
  assert.throws(() => normalizeProviderRecord({ id: 'a', apiKey: 'k' }), /baseURL/);
  assert.throws(() => normalizeProviderRecord({ id: 'a', baseURL: 'https://x.dev/v1' }), /apiKey/);
  assert.throws(() => normalizeProviderRecord({ id: 'a', baseURL: 'x.dev', apiKey: 'k' }), /http/);
  const anthropic = normalizeProviderRecord({
    id: 'a',
    baseURL: 'https://api.anthropic.com',
    apiKey: 'k',
    protocol: 'anthropic',
  });
  assert.equal(anthropic.protocol, 'anthropic');
  assert.equal(anthropic.anthropicPromptCache, true);
  assert.equal(anthropic.name, 'a');
  const openai = normalizeProviderRecord({
    id: 'b',
    baseURL: 'https://x.dev/v1',
    apiKey: 'k',
    // 归一化入口接受任意字符串(gemini/vertex 都是 google 的别名),这里刻意越界。
    protocol: 'gemini' as unknown as 'openai',
  });
  assert.equal(openai.protocol, 'google');
  assert.equal(openai.anthropicPromptCache, false);
});

test('读写与列表:原子写落盘、编辑保留 createdAt、删除生效', () => {
  const dir = tmpDir('store');
  const created = saveProvider({ ...baseProvider, createdAt: '2026-01-01T00:00:00.000Z' }, dir);
  assert.equal(created.createdAt, '2026-01-01T00:00:00.000Z');
  assert.ok(fs.existsSync(path.join(dir, 'acme-gw.json')));
  // 目录里不该留下临时文件。
  assert.deepEqual(
    fs.readdirSync(dir).filter((f) => f.includes('.tmp-')),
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

test('坏文件与非法文件名被跳过,不炸整个列表', () => {
  const dir = tmpDir('bad');
  saveProvider(baseProvider, dir);
  fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json', 'utf8');
  fs.writeFileSync(path.join(dir, 'BadName.json'), JSON.stringify({ id: 'BadName' }), 'utf8');
  assert.deepEqual(
    listProviders(dir).map((p) => p.id),
    ['acme-gw'],
  );
});

test('providerHostOf:剥协议/端口/常见前缀,同一厂商同键', () => {
  assert.equal(providerHostOf('https://api.deepseek.com/v1'), 'deepseek.com');
  assert.equal(providerHostOf('api.deepseek.com'), 'deepseek.com');
  assert.equal(providerHostOf('https://platform.deepseek.com:8443/x'), 'deepseek.com');
  assert.equal(providerHostOf(''), '');
  assert.equal(providerHostOf('http://127.0.0.1:8080/v1'), '127.0.0.1');
  assert.equal(providerHostOf('https://gateway.apac.ai/v1'), 'apac.ai');
});

test('findProviderForEndpoint:按 协议+host 命中,协议不同不命中', () => {
  const dir = tmpDir('find');
  saveProvider(baseProvider, dir);
  assert.equal(findProviderForEndpoint('openai', 'https://api.acme.dev/v1', dir)?.id, 'acme-gw');
  assert.equal(findProviderForEndpoint('anthropic', 'https://gateway.acme.dev/v1', dir), null);
  assert.equal(findProviderForEndpoint('openai', 'https://elsewhere.dev/v1', dir), null);
});

test('syncPresetsToProvider:只改归属本提供商的预设,返回改动数', () => {
  const dir = tmpDir('sync');
  const models = tmpDir('sync-models');
  const provider = saveProvider(baseProvider, dir);
  seedPreset(models, 'acme-a', { providerId: provider.id });
  seedPreset(models, 'acme-b', { providerId: provider.id });
  seedPreset(models, 'orphan');
  seedPreset(models, 'other', { providerId: 'someone-else' });

  const updated = saveProvider({ ...provider, baseURL: 'https://gateway.acme.dev/v2', apiKey: 'sk-new' }, dir);
  assert.equal(syncPresetsToProvider(updated, models), 2);

  assert.equal(readPreset('acme-a', models)!.apiKey, 'sk-new');
  assert.equal(readPreset('acme-a', models)!.baseURL, 'https://gateway.acme.dev/v2');
  assert.equal(readPreset('acme-a', models)!.providerId, provider.id);
  assert.equal(readPreset('orphan', models)!.apiKey, 'sk-acme');
  assert.equal(readPreset('other', models)!.apiKey, 'sk-acme');
  // 再跑一次没有可改的:幂等。
  assert.equal(syncPresetsToProvider(updated, models), 0);
});

test('迁移:按 协议+host 归并、给预设盖 providerId、目录已存在时不再迁移', () => {
  const dir = tmpDir('mig');
  const models = tmpDir('mig-models');
  seedPreset(models, 'p1');
  seedPreset(models, 'p2');
  seedPreset(models, 'p3', { provider: 'anthropic', baseURL: 'https://api.anthropic.com' });

  const result = migrateProvidersFromPresets({ providersDir: dir, modelsDir: models, backupPath: '' });
  assert.ok(result);
  assert.equal(result!.presetsUpdated, 3);
  // openai 的 acme host + anthropic 的 anthropic.com = 2 个提供商
  assert.equal(result!.created.length, 2);
  const providers = listProviders(dir);
  assert.equal(providers.length, 2);
  const openai = providers.find((p) => p.protocol === 'openai')!;
  assert.equal(openai.baseURL, 'https://gateway.acme.dev/v1');
  assert.equal(readPreset('p1', models)!.providerId, openai.id);
  assert.equal(readPreset('p3', models)!.providerId, providers.find((p) => p.protocol === 'anthropic')!.id);

  // 幂等:目录已存在直接返回 null,不产生 `-2`。
  assert.equal(migrateProvidersFromPresets({ providersDir: dir, modelsDir: models, backupPath: '' }), null);
  assert.equal(listProviders(dir).length, 2);
});

test('迁移:没有预设时不做任何事', () => {
  const dir = tmpDir('mig-empty');
  const models = tmpDir('mig-empty-models');
  assert.equal(migrateProvidersFromPresets({ providersDir: dir, modelsDir: models, backupPath: '' }), null);
  assert.deepEqual(listProviders(dir), []);
});

test('countPresetsByProvider:只统计有归属的预设', () => {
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

test('预设解析:providerId 只在非空字符串时采纳,回写不丢字段', () => {
  const models = tmpDir('preset-field');
  seedPreset(models, 'with-id', { providerId: 'acme-gw' });
  seedPreset(models, 'bad-id', { providerId: 42 });
  seedPreset(models, 'empty-id', { providerId: '' });
  const all = listPresets(models);
  assert.equal(all.find((p) => p.name === 'with-id')!.providerId, 'acme-gw');
  assert.equal(all.find((p) => p.name === 'bad-id')!.providerId, undefined);
  assert.equal(all.find((p) => p.name === 'empty-id')!.providerId, undefined);

  // 读→写一轮后 providerId 仍在(白名单漏字段会在这里断掉)。
  const before = readPreset('with-id', models)!;
  savePreset({ ...before }, models);
  assert.equal(readPreset('with-id', models)!.providerId, 'acme-gw');
});
