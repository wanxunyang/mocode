/**
 * 工作区外的写入:沙箱不再硬拒,改由权限确认把关(默认口径)。
 *
 * 锁的行为:
 *  - 越界写的确认弹窗必须点明「目标在工作区之外」以及具体目录 —— 用户看不到这句话,
 *    就以为自己在改本项目。
 *  - 工作区外也提供「以后不再询问此工具」:用户主动选它即全局放行该工具(含越界写)。
 *  - 会话/项目级授权仍然可记住,但粒度是「工具 + 目录」:同目录第二个文件不再问,换目录要再问。
 *  - 自动批准(autoApprove)覆盖本轮一切权限确认 —— 含越界写、risk=dangerous(run_command 等)
 *    与 forceOnce(computer 敏感内容 / 敏感 flow);仍生效的只有非弹窗硬闸:strict 沙箱与 signal 中止。
 *  - 读(read_file)不弹确认:读无副作用。
 */
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkPermissionWithConfig, resetPermissionGrantsForTests } from '../../src/permissions/index.js';
import type { PermissionCheckOptions } from '../../src/permissions/index.js';
import type { Tool } from '../../src/tools/types.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';
import { t } from '../../src/i18n/index.js';

let root: string;
let outsideA: string;
let outsideB: string;
let prevRoot: string | null = null;

const permissionConfig = { permissionEnabled: true, permissionNonInteractiveAllow: false };

const writeStub: Tool = {
  name: 'write_file',
  description: 'stub',
  parameters: { type: 'object', properties: {} },
  risk: 'confirm',
  execute: async () => 'ok',
};

const readStub: Tool = { ...writeStub, name: 'read_file', risk: 'safe' };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mocode-perm-root-'));
  outsideA = mkdtempSync(join(tmpdir(), 'mocode-perm-out-a-'));
  outsideB = mkdtempSync(join(tmpdir(), 'mocode-perm-out-b-'));
  // resetPermissionGrantsForTests 同时置 permanentLoaded=true,避免读到真实
  // ~/.mocode/permissions.json 里的授权把用例变成假绿。
  resetPermissionGrantsForTests();
  prevRoot = setSandboxRoot(root);
});

afterEach(() => {
  setSandboxRoot(prevRoot);
  resetPermissionGrantsForTests();
  rmSync(root, { recursive: true, force: true });
  rmSync(outsideA, { recursive: true, force: true });
  rmSync(outsideB, { recursive: true, force: true });
});

type Captured = { detail: string; options: string[] };

function recorder(choice: string): { prompt: NonNullable<PermissionCheckOptions['prompt']>; seen: Captured[] } {
  const seen: Captured[] = [];
  return {
    seen,
    prompt: async (request) => {
      const options = (request.options ?? []).map((item) => (typeof item === 'string' ? item : item.label));
      seen.push({ detail: request.detail ?? '', options });
      return { action: 'selected', value: choice };
    },
  };
}

test('工作区内写入不出现「工作区之外」提示', async () => {
  const rec = recorder(t('permission.allow'));
  const decision = await checkPermissionWithConfig(
    permissionConfig,
    writeStub,
    { path: 'src/a.ts', content: 'x' },
    undefined,
    { prompt: rec.prompt },
  );
  assert.equal(decision, 'allow');
  assert.equal(rec.seen.length, 1);
  assert.ok(!rec.seen[0].detail.includes(t('permission.outsideWorkspace', { dir: '' }).split(':')[0] + ':'));
  assert.ok(!/工作区之外|outside the current workspace/.test(rec.seen[0].detail));
});

test('越界写入弹一次确认,点明目标目录,并可选「以后不再询问此工具」', async () => {
  const rec = recorder(t('permission.allow'));
  const decision = await checkPermissionWithConfig(
    permissionConfig,
    writeStub,
    { path: join(outsideA, 'a.ts'), content: 'x' },
    undefined,
    { prompt: rec.prompt },
  );
  assert.equal(decision, 'allow');
  assert.equal(rec.seen.length, 1);
  assert.match(rec.seen[0].detail, /工作区之外|outside the current workspace/);
  assert.ok(rec.seen[0].detail.includes(outsideA), '弹窗必须写出具体目录');
  assert.ok(rec.seen[0].options.includes(t('permission.allowSessionResource')));
  assert.ok(rec.seen[0].options.includes(t('permission.allowForever')), '越界写也提供整工具永久放行');
});

test('越界写选「以后不再询问此工具」后,任意目录的同类写入都不再弹窗', async () => {
  const rec = recorder(t('permission.allowForever'));
  const call = (path: string) =>
    checkPermissionWithConfig(permissionConfig, writeStub, { path, content: 'x' }, undefined, { prompt: rec.prompt });

  assert.equal(await call(join(outsideA, 'a.ts')), 'allow');
  assert.equal(rec.seen.length, 1);
  assert.equal(await call(join(outsideB, 'b.ts')), 'allow');
  assert.equal(rec.seen.length, 1, '工具级授权放行其他目录的越界写');
});

test('会话级授权按目录记住:同目录第二个文件不再问,换目录再问一次', async () => {
  const rec = recorder(t('permission.allowSessionResource'));
  const call = (path: string) =>
    checkPermissionWithConfig(permissionConfig, writeStub, { path, content: 'x' }, undefined, { prompt: rec.prompt });

  assert.equal(await call(join(outsideA, 'a.ts')), 'allow');
  assert.equal(rec.seen.length, 1);
  assert.equal(await call(join(outsideA, 'b.ts')), 'allow');
  assert.equal(rec.seen.length, 1, '同一目录的第二个文件应命中已授予的会话授权');
  assert.equal(await call(join(outsideB, 'c.ts')), 'allow');
  assert.equal(rec.seen.length, 2, '换一个目录必须重新确认');

  // 未授权过的新目录上选「拒绝」:必须 deny,而且不能顺手记下授权。
  const fresh = mkdtempSync(join(tmpdir(), 'mocode-perm-out-c-'));
  try {
    const denyRec = recorder(t('permission.deny'));
    const denied = await checkPermissionWithConfig(
      permissionConfig,
      writeStub,
      { path: join(fresh, 'e.ts'), content: 'x' },
      undefined,
      { prompt: denyRec.prompt },
    );
    assert.equal(denied, 'deny');
    assert.equal(denyRec.seen.length, 1);
    // 拒绝后同一目录再写一次仍然要问 —— 拒绝不得被当成授权缓存。
    const again = await checkPermissionWithConfig(
      permissionConfig,
      writeStub,
      { path: join(fresh, 'f.ts'), content: 'x' },
      undefined,
      { prompt: denyRec.prompt },
    );
    assert.equal(again, 'deny');
    assert.equal(denyRec.seen.length, 2, '拒绝不产生授权');
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
});

test('自动批准同时覆盖工作区内写、越界写、dangerous 工具与 forceOnce 审查', async () => {
  const dangerousStub: Tool = { ...writeStub, name: 'run_command', risk: 'dangerous' };
  const dangerousRec = recorder(t('permission.deny'));
  assert.equal(
    await checkPermissionWithConfig(permissionConfig, dangerousStub, { command: 'rm -rf build' }, undefined, {
      prompt: dangerousRec.prompt,
      autoApprove: true,
    }),
    'allow',
  );
  assert.equal(dangerousRec.seen.length, 0, 'autoApprove 下 dangerous 工具不弹窗');

  // computer 敏感文本命中 forceOnce 审查:自动批准下也不弹。
  const computerStub: Tool = { ...writeStub, name: 'computer', risk: 'dangerous' };
  const forceOnceRec = recorder(t('permission.deny'));
  assert.equal(
    await checkPermissionWithConfig(
      permissionConfig,
      computerStub,
      { action: 'type', text: 'password: hunter2' },
      undefined,
      { prompt: forceOnceRec.prompt, autoApprove: true },
    ),
    'allow',
  );
  assert.equal(forceOnceRec.seen.length, 0, 'autoApprove 下 forceOnce 审查不弹窗');

  // 中止信号仍然生效:自动批准不是「取消不停」。
  const abort = new AbortController();
  abort.abort();
  assert.equal(
    await checkPermissionWithConfig(permissionConfig, writeStub, { path: 'src/a.ts', content: 'x' }, abort.signal, {
      prompt: recorder(t('permission.allow')).prompt,
      autoApprove: true,
    }),
    'deny',
  );
});

test('自动批准同时覆盖工作区内写与越界写', async () => {
  const inside = recorder(t('permission.deny'));
  assert.equal(
    await checkPermissionWithConfig(permissionConfig, writeStub, { path: 'src/a.ts', content: 'x' }, undefined, {
      prompt: inside.prompt,
      autoApprove: true,
    }),
    'allow',
  );
  assert.equal(inside.seen.length, 0, '工作区内的常规写不需要弹窗');

  // 跨工作区编辑:自动批准下不再逐文件确认(否则跨仓库改一个目录会变成每个文件弹一次)。
  const outsideRec = recorder(t('permission.deny'));
  assert.equal(
    await checkPermissionWithConfig(
      permissionConfig,
      writeStub,
      { path: join(outsideA, 'a.ts'), content: 'x' },
      undefined,
      { prompt: outsideRec.prompt, autoApprove: true },
    ),
    'allow',
  );
  assert.equal(outsideRec.seen.length, 0, 'autoApprove 下越界写不再询问');
});

test('读工作区外文件不弹确认(无副作用)', async () => {
  // read_file 是 risk=safe:权限层直接放行,连面板都不弹 —— 读无副作用,
  // 而 run_command 本来就能读任意路径,给读加确认只是噪音。
  const rec = recorder(t('permission.deny'));
  const decision = await checkPermissionWithConfig(
    permissionConfig,
    readStub,
    { path: join(outsideA, 'a.ts') },
    undefined,
    { prompt: rec.prompt },
  );
  assert.equal(decision, 'allow');
  assert.equal(rec.seen.length, 0, '读工作区外文件不该弹面板');
});
