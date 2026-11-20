/**
 * /help 菜单树 ⇄ 斜杠命令 handler 的一致性。
 *
 * 为什么需要:菜单树(buildSlashCommands)和 handler(commands/*.ts)是两份手写清单,
 * 没有任何机制保证它们同步。历史上已经漂过:
 *   - `/quit`、`/frontend` 能用但没登记进菜单树(见 commands.ts 的 knownCommandNames 注释);
 *   - `tool-group.ts` 里 `/frontend`、`/computer` 是 `/fe`、`/cu` 的别名,菜单从未展示。
 * 前者会让 /help 里的命令点下去没反应,后者会让命令存在但用户发现不了。
 *
 * 做法是源码级派生而不是再抄一遍清单:handler 的认领条件一律形如
 * `if (line !== '/x' ...) return unhandled();`,所以「某个名字被认领」等价于它出现在
 * 某处 `return unhandled()` 前几行的字符串字面量里。新增命令忘了接一侧,这里就红。
 *
 * 边界:只做字面量级派生,认不出动态拼出来的命令名;别名/主循环命令走显式豁免表。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSlashCommands, HELP_GROUPS, knownCommandNames } from '../../src/repl/commands.js';
import type { SlashCommand } from '../../src/ui/prompt.js';

function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    const manifest = path.join(dir, 'package.json');
    if (existsSync(manifest) && readFileSync(manifest, 'utf8').includes('"name": "mocode-ai"')) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('找不到仓库根(package.json 里 name=mocode-ai)');
}

const repoRoot = findRepoRoot();

/** 主循环在 dispatch 之前直接 break,不经过 handler 表(见 commands/registry.ts 顶部注释)。 */
const RUNTIME_ONLY = new Set(['/exit', '/quit']);

/** tool-group.ts 里的别名:能用,但菜单只展示主名。改这里必须是有意识的决定。 */
const UNDOCUMENTED_ALIASES = new Set(['/frontend', '/computer']);

/** 从 handler 源码的守卫条件派生「被谁认领」的命令名集合。 */
function handledCommandNames(): Set<string> {
  const dir = path.join(repoRoot, 'src/repl/commands');
  const handled = new Set<string>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const lines = readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].includes('unhandled()')) continue;
      // 守卫条件一般紧贴 return unhandled()(允许跨行写法,回看 4 行)。
      for (let j = Math.max(0, i - 4); j <= i; j += 1) {
        for (const match of lines[j].matchAll(/['"]([^'"\n]*\/[^'"\n]*)['"]/g)) {
          const value = match[1].trim();
          if (!value.startsWith('/')) continue;
          handled.add(firstToken(value));
        }
      }
    }
  }
  return handled;
}

/** 命令文本的首个词:'/model use <name>' → '/model'。 */
function firstToken(text: string): string {
  return text.trim().split(/\s+/)[0];
}

/** 深度优先收集所有节点。 */
function walk(nodes: SlashCommand[]): SlashCommand[] {
  const out: SlashCommand[] = [];
  for (const node of nodes) {
    out.push(node);
    if (node.children?.length) out.push(...walk(node.children));
  }
  return out;
}

const tree = buildSlashCommands();
const allNodes = walk(tree);
const handled = handledCommandNames();

test('菜单里的每个顶层命令都必须有 handler 认领(否则点下去没反应)', () => {
  for (const node of tree) {
    const name = firstToken(node.name);
    assert.ok(
      handled.has(name) || RUNTIME_ONLY.has(name),
      `${name} 出现在 /help 菜单,但没有任何 handler 认领它——要么补 handler,要么从菜单删掉`,
    );
  }
});

test('菜单叶子的 value 必须指向真实命令(防止改名后残留)', () => {
  for (const node of allNodes) {
    if (!node.value) continue;
    const name = firstToken(node.value);
    assert.ok(
      handled.has(name) || RUNTIME_ONLY.has(name),
      `菜单项 ${node.name} 的 value=${node.value} 指向不存在的命令 ${name}`,
    );
  }
});

test('handler 认领的命令必须能在菜单里发现(未列出的别名要显式豁免)', () => {
  const discoverable = new Set<string>();
  for (const node of allNodes) {
    discoverable.add(firstToken(node.name));
    if (node.value) discoverable.add(firstToken(node.value));
  }
  for (const name of handled) {
    assert.ok(
      discoverable.has(name) || RUNTIME_ONLY.has(name) || UNDOCUMENTED_ALIASES.has(name),
      `${name} 有 handler,但菜单树里找不到——用户无法发现它;补菜单项或加进 UNDOCUMENTED_ALIASES 并说明原因`,
    );
  }
});

test('HELP_GROUPS 只能引用菜单里真实存在的顶层命令,且一条命令不能进两个组', () => {
  const topLevel = new Set(tree.map((node) => firstToken(node.name)));
  const seen = new Set<string>();
  for (const group of HELP_GROUPS) {
    for (const name of group.names) {
      assert.ok(topLevel.has(name), `HELP_GROUPS(${group.key}) 引用了不存在的命令 ${name}`);
      assert.ok(!seen.has(name), `${name} 被分进多个 /help 分组,会重复渲染`);
      seen.add(name);
    }
  }
});

test('knownCommandNames() 覆盖全部顶层命令(纠错建议不能漏)', () => {
  const known = new Set(knownCommandNames());
  for (const node of tree) {
    assert.ok(known.has(firstToken(node.name)), `knownCommandNames() 缺少 ${firstToken(node.name)}`);
  }
});

test('菜单树同一层不能有重名,value 全局唯一', () => {
  const checkLevel = (nodes: SlashCommand[], where: string): void => {
    const names = nodes.map((n) => firstToken(n.name));
    assert.equal(new Set(names).size, names.length, `${where} 有重名命令`);
    for (const node of nodes) if (node.children?.length) checkLevel(node.children, `${where}${node.name}/`);
  };
  checkLevel(tree, '');
  const values = allNodes.map((n) => n.value).filter((v): v is string => Boolean(v));
  assert.equal(new Set(values).size, values.length, '菜单里有重复的 value,会让 /help 映射展示歧义');
});
