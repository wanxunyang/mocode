/**
 * 沙箱策略单元测试:enforceSandbox 四分支(豁免 / 路径重写 / glob / grep)+ jailResolve 越界。
 * 用 mkdtemp 临时目录作沙箱根,避免污染真实项目目录;after 恢复全局 root。
 *
 * 两种口径都要锁:
 *  - 默认(不设 MOCODE_SANDBOX):jail 只做绝对化,越界交给权限层的确认;glob/grep 的越界 pattern 也放行。
 *  - strict(MOCODE_SANDBOX=strict):恢复旧的硬拒(抛错 / 拒绝文案)。
 * 只测默认会让「以为还有硬边界」的判断失去证据,所以 strict 分支单独断言一遍。
 */
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { enforceSandbox, SANDBOX_EXEMPT_TOOLS, SANDBOX_PATH_TOOLS } from '../../src/sandbox/policy.js';
import { jailResolve, jailGlobPattern, isInsideRoot } from '../../src/sandbox/jail.js';
import { setSandboxRoot } from '../../src/sandbox/root.js';

let sandboxRoot: string;
let outsideDir: string;
let prevRoot: string | null = null;

before(() => {
  sandboxRoot = mkdtempSync(join(tmpdir(), 'mocode-sandbox-test-'));
  outsideDir = mkdtempSync(join(tmpdir(), 'mocode-outside-test-'));
  mkdirSync(join(sandboxRoot, 'sub'), { recursive: true });
  writeFileSync(join(sandboxRoot, 'sub', 'file.txt'), 'hello');
  writeFileSync(join(outsideDir, 'secret.txt'), 'secret');
  // save/restore 而非清 null：共享进程(--experimental-test-isolation=none)下本文件测试与
  // note-append/session-state-reminder 等交错执行,清 null 会让其它文件 jailResolve 兜底到 cwd。
  prevRoot = setSandboxRoot(sandboxRoot);
});

// 全局 root 是进程级单例:同进程的 session/workspace.test.ts 会在自己的用例里
// switchWorkspaceRoot 改写它(它的 before 早于本文件的用例执行,after 又晚于本文件),
// 于是本文件的 jailResolve 断言会拿到别的临时目录。每个用例前重新声明自己的边界。
beforeEach(() => {
  setSandboxRoot(sandboxRoot);
});

after(() => {
  setSandboxRoot(prevRoot);
  rmSync(sandboxRoot, { recursive: true, force: true });
  rmSync(outsideDir, { recursive: true, force: true });
});

/**
 * 在 strict 口径下跑一段断言,结束后恢复环境变量。
 * 共享进程下不能只 `process.env.MOCODE_SANDBOX = 'strict'` 不还原:同进程其它测试文件的
 * jail 断言会跟着变红。
 */
function withStrictSandbox(run: () => void): void {
  const prev = process.env.MOCODE_SANDBOX;
  process.env.MOCODE_SANDBOX = 'strict';
  try {
    run();
  } finally {
    if (prev === undefined) delete process.env.MOCODE_SANDBOX;
    else process.env.MOCODE_SANDBOX = prev;
  }
}

// ---------- jailResolve ----------

test('jailResolve: 根内相对路径解析为牢内绝对路径', () => {
  const abs = jailResolve('sub/file.txt');
  assert.equal(abs, resolve(sandboxRoot, 'sub', 'file.txt'));
  assert.ok(isInsideRoot(abs));
});

test('jailResolve: 根内绝对路径放行', () => {
  const abs = jailResolve(resolve(sandboxRoot, 'sub', 'file.txt'));
  assert.equal(abs, resolve(sandboxRoot, 'sub', 'file.txt'));
});

test('jailResolve: 默认口径下 ../ 越界不抛错,只解析成牢外绝对路径', () => {
  const abs = jailResolve('../outside');
  assert.equal(abs, resolve(sandboxRoot, '..', 'outside'));
  assert.equal(isInsideRoot(abs), false, '解析结果确实在牢外 —— 放行靠权限层确认,不是靠边界');
});

test('jailResolve: 默认口径下根外绝对路径原样返回', () => {
  assert.equal(jailResolve(join(outsideDir, 'secret.txt')), join(outsideDir, 'secret.txt'));
});

test('jailResolve: strict 口径下越界仍然抛错', () => {
  withStrictSandbox(() => {
    assert.throws(() => jailResolve('../outside'), /越界/);
    assert.throws(() => jailResolve(join(outsideDir, 'secret.txt')), /越界/);
  });
});

test('jailResolve: 不存在的目标走最近存在祖先拼回,仍在牢内', () => {
  const abs = jailResolve('sub/new/deep/file.ts'); // 中间目录不存在
  assert.equal(abs, resolve(sandboxRoot, 'sub', 'new', 'deep', 'file.ts'));
  assert.ok(isInsideRoot(abs));
});

test('jailResolve: 越界软链出圈被 realpath 拦下', (t) => {
  let link: string;
  try {
    link = join(sandboxRoot, 'link-out');
    symlinkSync(outsideDir, link, 'junction');
  } catch {
    t.skip('Windows 下无建软链权限(需开发者模式),跳过');
    return;
  }
  try {
    // 默认口径:软链被 realpath 解开,得到一个牢外路径(不再是「越界异常」)。
    assert.equal(jailResolve('link-out/secret.txt'), join(outsideDir, 'secret.txt'));
    // strict 口径:同一个软链照样被拦。
    withStrictSandbox(() => {
      assert.throws(() => jailResolve('link-out/secret.txt'), /越界/);
    });
  } finally {
    rmSync(link, { recursive: true, force: true });
  }
});

// ---------- jailGlobPattern ----------

test('jailGlobPattern: 空 pattern 拒绝', () => {
  assert.match(jailGlobPattern('')!, /空/);
});

test('jailGlobPattern: 默认口径放行绝对路径与 .. 段(要能列工作区外)', () => {
  assert.equal(jailGlobPattern(resolve(sandboxRoot, '*.ts')), null);
  assert.equal(jailGlobPattern('../src/*.ts'), null);
});

test('jailGlobPattern: strict 口径仍拒绝绝对路径与 .. 段', () => {
  withStrictSandbox(() => {
    assert.match(jailGlobPattern(resolve(sandboxRoot, '*.ts'))!, /绝对路径/);
    assert.match(jailGlobPattern('../src/*.ts')!, /\.\./);
  });
});

test('jailGlobPattern: 正常 pattern 放行', () => {
  assert.equal(jailGlobPattern('src/**/*.ts'), null);
  assert.equal(jailGlobPattern('*.md'), null);
});

// ---------- enforceSandbox 四分支 ----------

test('enforceSandbox: 豁免工具直接放行且不改 args', () => {
  for (const name of SANDBOX_EXEMPT_TOOLS) {
    const args = { path: '../evil' };
    assert.equal(enforceSandbox(name, args), null, name);
    assert.equal(args.path, '../evil', `${name} 不应改写 args`);
  }
});

test('enforceSandbox: 路径工具相对路径被重写为牢内绝对路径', () => {
  for (const name of SANDBOX_PATH_TOOLS) {
    const args = { path: 'sub/file.txt' };
    assert.equal(enforceSandbox(name, args), null, name);
    assert.equal(args.path, resolve(sandboxRoot, 'sub', 'file.txt'), name);
  }
});

test('enforceSandbox: 路径工具越界默认放行,只重写为牢外绝对路径', () => {
  for (const name of SANDBOX_PATH_TOOLS) {
    const args = { path: '../outside/x.txt' };
    assert.equal(enforceSandbox(name, args), null, name);
    assert.equal(args.path, resolve(sandboxRoot, '..', 'outside', 'x.txt'), name);
  }
});

test('enforceSandbox: strict 口径下路径工具越界仍返回拒绝字符串且不抛', () => {
  withStrictSandbox(() => {
    const args = { path: '../outside/x.txt' };
    const err = enforceSandbox('read_file', args);
    assert.ok(typeof err === 'string' && err.length > 0);
    assert.match(err, /越界/);
    assert.equal(args.path, '../outside/x.txt', '拒绝时不得重写 args');
  });
});

test('enforceSandbox: 路径工具空 path 不重写、不拒绝(参数校验另管)', () => {
  const args = { path: '' };
  assert.equal(enforceSandbox('read_file', args), null);
  assert.equal(args.path, '');
});

test('enforceSandbox: glob 绝对 pattern 默认放行(列工作区外目录)', () => {
  assert.equal(enforceSandbox('glob', { pattern: 'C:\\outside\\*.ts' }), null);
});

test('enforceSandbox: strict 口径下 glob 越界 pattern 拒绝', () => {
  withStrictSandbox(() => {
    const err = enforceSandbox('glob', { pattern: 'C:\\outside\\*.ts' });
    assert.ok(typeof err === 'string');
    assert.match(err, /glob/);
  });
});

test('enforceSandbox: glob 正常 pattern 放行', () => {
  assert.equal(enforceSandbox('glob', { pattern: 'src/**/*.ts' }), null);
});

test('enforceSandbox: grep 越界 glob 字段默认放行', () => {
  assert.equal(enforceSandbox('grep', { pattern: 'foo', glob: '../**/*.ts' }), null);
});

test('enforceSandbox: strict 口径下 grep 越界 glob 字段拒绝', () => {
  withStrictSandbox(() => {
    const err = enforceSandbox('grep', { pattern: 'foo', glob: '../**/*.ts' });
    assert.ok(typeof err === 'string');
    assert.match(err, /glob/);
  });
});

test('enforceSandbox: grep 未提供 glob 字段时用默认值放行', () => {
  assert.equal(enforceSandbox('grep', { pattern: 'foo' }), null);
});

test('enforceSandbox: 未登记工具(如 run_command 走自有检查)默认放行', () => {
  assert.equal(enforceSandbox('run_command', { command: 'echo hi', path: '../x' }), null);
  assert.equal(enforceSandbox('some_future_tool', { path: '../x' }), null);
});
