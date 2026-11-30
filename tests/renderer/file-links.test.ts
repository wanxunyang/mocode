/**
 * 正文路径链接化：哪些文本算路径、算成哪种链接（预览还是去文件夹拿）。
 *
 * 回归背景：agent 跑完构建后在回复里写
 * 「安装包：packages/work-app/release/Example App-1.1.0-setup.exe（148MB）」，
 * 用户点不动、只能自己从项目根逐级点进 release/ 把文件找出来。两个原因各自独立，
 * 都必须钉住：①`.exe` 这类产物扩展名不在白名单；②产物名中间有空格，
 * 而原有候选正则只允许 `[A-Za-z0-9_.-]` 组成的段。
 *
 * 这份模块除 `linkifyFilePaths` 外都是纯函数（无 DOM），所以解析部分在 node 里直接断言；
 * DOM 部分只在测试里用极简假 document 跑一遍结构，不引入 jsdom。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canLinkify,
  findFilePaths,
  isArtifactPath,
  kindOfPath,
} from '../../packages/work-app/src/renderer/file-links.js';

const paths = (text: string): string[] => findFilePaths(text).map((hit) => hit.path);

test('带空格与版本号的安装包能被整条识别（这是「点了取不到」的主因）', () => {
  const text = '安装包：packages/work-app/release/Example App-1.1.0-setup.exe （148MB）';
  assert.deepEqual(paths(text), ['packages/work-app/release/Example App-1.1.0-setup.exe']);
});

test('产物名里的空格不会把后面的普通路径一起吞进来', () => {
  const text = '产物 release/Example App.exe 与源码 src/index.ts 都变了';
  assert.deepEqual(paths(text), ['release/Example App.exe', 'src/index.ts']);
});

test('普通路径的空格放宽不外溢：两个路径之间隔着汉语时不会连成一条', () => {
  assert.deepEqual(paths('先改 src/a.ts 然后 docs/b.md 也要动'), ['src/a.ts', 'docs/b.md']);
  assert.deepEqual(paths('见 docs/a.md 或 b.txt'), ['docs/a.md']);
});

test('产物扩展名归到 artifact（点击 → 文件管理器定位），文本/代码归到 file（点击 → 面板预览）', () => {
  assert.equal(kindOfPath('release/Example App-1.1.0-setup.exe'), 'artifact');
  assert.equal(kindOfPath('dist/app.zip'), 'artifact');
  assert.equal(kindOfPath('out/v1.2.0.dmg'), 'artifact');
  assert.equal(kindOfPath('src/index.ts'), 'file');
  assert.equal(kindOfPath('docs/plan.md'), 'file');
  // 不认识的后缀不链接化 —— 宁可点不动，也不要让正文里每个带点号的东西都变蓝。
  assert.equal(kindOfPath('src/a.unknownext'), null);
});

test('目录以 `/` 收尾：归到 directory（点击直接打开该文件夹），且不会抢走更深路径的前缀', () => {
  assert.equal(kindOfPath('packages/work-app/release/'), 'directory');
  assert.equal(kindOfPath('release/win-unpacked/'), 'directory');
  assert.deepEqual(paths('产物在 packages/work-app/release/ 里'), ['packages/work-app/release/']);
  // `src/` 后面紧跟 `a`：这是被截断的前缀，不是用户想点的目录。
  assert.deepEqual(paths('见 src/a.ts'), ['src/a.ts']);
  assert.deepEqual(paths('见 docs/2026/index.md'), ['docs/2026/index.md']);
});

test('同一条路径上的产物与目录候选不会重复命中', () => {
  const hits = findFilePaths('安装包 release/Example App-1.1.0-setup.exe 与目录 release/win-unpacked/ 都在这里');
  assert.deepEqual(
    hits.map((hit) => `${hit.kind}:${hit.path}`),
    ['artifact:release/Example App-1.1.0-setup.exe', 'directory:release/win-unpacked/'],
  );
});

test('isArtifactPath 与 kindOfPath 同源（工具行文案据此选「去文件夹拿」还是「预览」）', () => {
  assert.equal(isArtifactPath('release/setup.exe'), true);
  assert.equal(isArtifactPath('src/main.ts'), false);
  assert.equal(isArtifactPath('随便一句没有路径的话'), false);
});

test('行内代码里的路径可以点，多行代码块里不行', () => {
  // agent 写路径的默认姿势就是反引号：`packages/work-app/release/x-setup.exe`。
  // 这条一旦回退，产物链接会整体失效（历史事故），所以钉成断言而不是只写注释。
  assert.equal(canLinkify([{ tagName: 'CODE' }, { tagName: 'P' }]), true);
  assert.equal(canLinkify([{ tagName: 'PRE' }, { tagName: 'DIV' }]), false);
  assert.equal(canLinkify([{ tagName: 'CODE' }, { tagName: 'PRE' }]), false, 'fenced code 里的 code 仍然跳过');
  assert.equal(canLinkify([{ tagName: 'CODE' }, { tagName: 'DIV', mdCode: true }]), false, 'md-code 容器整块跳过');
  assert.equal(canLinkify([{ tagName: 'A' }]), false, '已经是链接的文本不重复包一层');
});

test('URL 与相对跳转不当路径', () => {
  assert.deepEqual(paths('详见 https://example.com/a/b.md'), []);
  assert.deepEqual(paths('版本 ./dist/x.zip 已生成'), ['./dist/x.zip']);
});

test('同一条路径不会被两条候选形态重复命中', () => {
  // 无空格产物两条正则都能匹配，去重后只应保留一条，否则 DOM 里会叠两个 <a>。
  const hits = findFilePaths('产物 dist/app.zip 已生成');
  assert.deepEqual(
    hits.map((hit) => hit.path),
    ['dist/app.zip'],
  );
  assert.equal(hits.length, 1);
});

test('结果按出现顺序排列，且区间互不重叠', () => {
  const hits = findFilePaths('先 docs/a.md，再 src/b.ts，最后 out/c.zip');
  assert.deepEqual(
    hits.map((hit) => hit.path),
    ['docs/a.md', 'src/b.ts', 'out/c.zip'],
  );
  for (let index = 1; index < hits.length; index += 1) {
    const previous = hits[index - 1]!;
    assert.ok(hits[index]!.index >= previous.index + previous.path.length);
  }
});

/**
 * Windows 反斜杠绝对路径。
 *
 * 回归背景：打包完 work-app 后 agent 写
 * 「F:\mocode\packages\work-app\release\MoCode-1.1.0-setup.exe」，
 * 而候选正则只认 `/`，连 `linkifyFilePaths` 的入口过滤（`includes('/')`）都会把整段跳过；
 * 用户最想点的那一类路径恰恰全是反斜杠，于是「产物带不出来」。
 */
test('Windows 反斜杠绝对路径整条识别（产物与普通文件）', () => {
  assert.deepEqual(paths('安装包 F:\\mocode\\packages\\work-app\\release\\MoCode-1.1.0-setup.exe 已生成'), [
    'F:\\mocode\\packages\\work-app\\release\\MoCode-1.1.0-setup.exe',
  ]);
  assert.equal(kindOfPath('F:\\mocode\\packages\\work-app\\release\\MoCode-1.1.0-setup.exe'), 'artifact');
  assert.equal(kindOfPath('F:\\mocode\\src\\agent\\model-turn.ts'), 'file');
});

test('反斜杠目录以 `\\` 收尾时归到 directory', () => {
  assert.equal(kindOfPath('F:\\mocode\\packages\\work-app\\release\\win-unpacked\\'), 'directory');
  assert.deepEqual(paths('免安装目录：F:\\mocode\\packages\\work-app\\release\\win-unpacked\\'), [
    'F:\\mocode\\packages\\work-app\\release\\win-unpacked\\',
  ]);
});

test('反斜杠路径不会被同前缀的目录候选截断，也不吃掉中文正文', () => {
  const hits = findFilePaths('产物：F:\\a\\b\\setup.exe（200MB）');
  assert.deepEqual(
    hits.map((hit) => `${hit.kind}:${hit.path}`),
    ['artifact:F:\\a\\b\\setup.exe'],
  );
  // 中文紧贴反斜杠路径的右边界时，句子结束不并入路径
  assert.deepEqual(paths('见F:\\mocode\\docs\\plan.md。'), ['F:\\mocode\\docs\\plan.md']);
});

test('UNC 路径与正斜杠混写也能识别', () => {
  assert.deepEqual(paths('共享盘 \\\\server\\share\\build\\app.zip'), ['\\\\server\\share\\build\\app.zip']);
  assert.deepEqual(paths('混合 F:/mocode/docs/a.md'), ['F:/mocode/docs/a.md']);
});
