// anchor.ts —— R2 代码锚点通道:让记忆知道自己讨论的那段代码有没有变过。
//
// 问题:一条「`tool-dispatcher.ts` 的 resultEvent 是 history 回灌的唯一汇聚点」的记忆,
// 在三个月后代码重构过两轮之后依然会被原样注入,而且**看起来完全可信**。R14 解决的是
// 「记忆派生于另一条记忆 → 源失效要标记」,但代码本身的变化没有任何通道告诉它。
//
// 做法:写入时记录 (path, symbol?, contentHash),召回时重读文件重算 hash 比对。
// 一致 → fresh;不一致或文件/符号消失 → stale。**只降级不删除**——代码变了不等于
// 结论错了(可能只是加了一行日志),删掉等于把可能仍正确的知识扔掉。
//
// 哈希口径必须与 read_file 的 artifact hash **完全一致**(同一个 contentHash 函数),
// 否则永远对不上。为此把哈希实现下沉到 changeset/hash.ts(叶模块),本文件直接用它。
//
// 叶子依赖:node:fs / node:path / sandbox/root(共享叶子)/ changeset/hash(叶子)。
// 不依赖 store.ts(反向依赖会成环:store 要用本模块在写入时算 hash)。

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { contentHash, type ContentHash } from '../changeset/hash.js';
import { getSandboxRoot } from '../sandbox/root.js';

/** 单条记忆最多锚定的文件数。与 MAX_DERIVED_FROM 同量级:锚点太多则「任一失效即 stale」。 */
export const MAX_ANCHORS = 8;

/** 超过此体积不做锚点校验(回 'unknown' 而不是 'stale',避免大文件把读取成本炸掉)。 */
const MAX_ANCHOR_FILE_BYTES = 4 * 1024 * 1024;

/** 符号片段最长行数,防止一个类把整个文件都算进来。 */
const MAX_SYMBOL_FRAGMENT_LINES = 400;

/**
 * 文档小节最长行数。超过则**拒绝写入锚点**,不截断。
 *
 * 比 `MAX_SYMBOL_FRAGMENT_LINES` 宽松一些:文档小节普遍比函数长。但同样必须封顶——
 * 一条锚在「整个文件几乎是这一小节」上的记忆,等价于整篇锚点,本轮想消除的「文档一改
 * 就整条标脏」又回来了。
 *
 * 截断是绝对不行的:截断点之后的任何改动都判 fresh,那是**假 fresh**,比不锚更危险。
 */
export const MAX_SECTION_LINES = 600;

/**
 * R7.1 目录锚点最多看多少个子项。
 *
 * 为什么要封顶:`evaluateAnchor` 在 `listEntries` / `searchEntries` / `proactive` 这些
 * **每次召回都会走的同步函数**里被调用,递归整棵树会让一次启动变成全盘 stat。
 * 只数直接子项的名字,足以发现「新增/删除/改名」,也就是「我记的这个目录已经不是
 * 那个目录了」这一档最要紧的变化。`node_modules` 这类目录超过上限时只取前 N 个,
 * 指纹退化为「前缀不变即 fresh」——比为了精确而把启动拖慢好几秒划算。
 */
const MAX_DIR_ENTRIES = 512;

/**
 * 一条代码锚点。
 *
 * `path` 一律存**工作区相对路径 + 正斜杠**,这样同一条记忆在另一台机器、另一个 clone
 * 路径下仍然有效(global 记忆尤其需要)。工作区外的文件退回绝对路径(全局记忆可以锚定
 * 任意位置,如 `~/.mocode/config`)。
 */
export interface MemoryAnchor {
  /**
   * R7.1 锚点种类。**缺省 `file`**——R2 时代的锚点全部是文件,见字段即知,
   * 因此旧条目无需迁移,读入后按 `kind ?? 'file'` 解释。
   *
   * 三种的校验能力刻意不同(见 `evaluateAnchor`):
   *  - `file`:内容哈希 + 符号片段,最准;
   *  - `dir`:子项名字 + mtime 指纹,能发现「新增/删除/改名」,发现不了文件内部改动
   *    (那要递归读全树,锚点判定在召回热路径上,付不起);
   *  - `url`:只记录,恒判 `unknown`——判定必须同步,而网络请求不能出现在
   *    `listEntries`/`searchEntries`/`proactive` 这些每次召回都会走的同步函数里。
   */
  kind?: 'file' | 'dir' | 'url';
  /** 文件/目录路径(工作区相对,正斜杠)或 URL 原文。 */
  path: string;
  /** 可选符号名:有则只锚定该符号的片段,避免「文件里别的函数改了」造成误报。 */
  symbol?: string;
  /**
   * 可选文档小节:Markdown 的**标题文本**(嵌套用 ` > ` 分隔,例如 `3. 路线图 > R2`)。
   *
   * 解决的是整篇文档锚点的固有缺陷:文档是活的,`design-notes/` 一天改十次,整篇
   * contentHash 锚点就会一直亮着 `STALE-CODE`——而**常年亮着的标记等于没有标记**,
   * 模型会学会无视它。锚到小节后,「别的章节改了」不再算脏,只有这一节变了才标。
   *
   * 与 `symbol` 互斥(两者都给时以 `symbol` 为准),判定时二选一——不造第二条路径。
   * 切片找不到该小节时**拒绝写入**,绝不退化成整篇:退化的后果是「用户以为锚了小节、
   * 其实锚了整篇」,而它看起来完全正常。
   */
  section?: string;
  /**
   * 原始内容哈希,**与 read_file artifact hash 同口径**。
   *
   * `url` 锚点没有它(离线算不出来),故为可选。缺省时 `evaluateAnchor` 走
   * kind 分派,不会拿 `undefined` 去比对。
   */
  contentHash?: ContentHash;
  /**
   * R2.5 抗格式化哈希:剥离注释与空白后再算。
   *
   * 只在 raw hash 不相等时用于兜底判断——仅仅跑了 prettier / 调整缩进 / 加注释
   * 不应该让一条记忆变成 stale,否则一次 `npm run format` 就能把整库记忆标脏。
   * 可选:历史条目无此字段时退化为「raw 不等即 stale」(更保守,宁可多报)。
   */
  normHash?: string;
}

/** 调用方(memory_save / memory_update / 反思)提供的锚点意图,hash 由本模块现算。 */
export interface AnchorInput {
  /** R7.1:缺省 `file` —— 与 R2 的入参形状完全兼容,老调用方不必改。 */
  kind?: 'file' | 'dir' | 'url';
  path: string;
  symbol?: string;
  /** R7.5:文档小节(标题文本,嵌套用 ` > ` 分隔)。与 `symbol` 互斥,`symbol` 优先。 */
  section?: string;
}

export type AnchorStatus = 'fresh' | 'stale' | 'missing' | 'unknown';

export interface AnchorEvaluation {
  anchor: MemoryAnchor;
  status: AnchorStatus;
  /** 人类可读原因(进工具输出)。 */
  detail?: string;
}

/** 一条记忆全部锚点的判定汇总。 */
export interface EntryAnchorState {
  /** 至少一个锚点 stale/missing。unknown 不算 stale(证据不足,不冤枉)。 */
  stale: boolean;
  /** 内容已变的路径。 */
  changed: string[];
  /** 文件或符号已消失的路径。 */
  missing: string[];
}

export const NOT_ANCHOR_STALE: EntryAnchorState = { stale: false, changed: [], missing: [] };

// ── 路径归一 ──────────────────────────────────────────────────────────────

/** 工作区根:沙箱根优先(子 agent 有隔离 overlay),否则 cwd。 */
function workspaceRoot(root?: string): string {
  return root ?? getSandboxRoot() ?? process.cwd();
}

/** 绝对路径 → 锚点路径(工作区内用相对路径,区外用绝对路径;统一正斜杠)。 */
export function toAnchorPath(file: string, root?: string): string {
  const base = workspaceRoot(root);
  const abs = path.resolve(base, file);
  const rel = path.relative(base, abs);
  const outside = !rel || rel.startsWith('..') || path.isAbsolute(rel);
  return (outside ? abs : rel).split(path.sep).join('/');
}

/** 锚点路径 → 绝对路径。 */
export function resolveAnchorPath(anchorPath: string, root?: string): string {
  if (path.isAbsolute(anchorPath)) return anchorPath;
  return path.resolve(workspaceRoot(root), anchorPath);
}

// ── 归一化(抗格式化)─────────────────────────────────────────────────────

/** Markdown 系扩展名:这些文件里行首 `#` 是标题,不是注释。 */
const MARKDOWN_PATH = /\.(?:md|markdown|mdx)$/i;

/**
 * 剥离注释与空白,得到「排版无关」的文本(R2.5)。
 *
 * 只剥**行首**的 `//` 与 `#` 注释,不做行内的:`"http://x"` 里的 `//` 会让整行剩余
 * 内容被误删,而误删的方向是**假 fresh**(内容变了却判一致),比假 stale 危险得多。
 * 块注释同理保留(跨行字符串里出现 `/*` 极罕见,收益大于风险)。
 *
 * `path` 决定 `#` 行算不算注释:Python/shell 里它是注释,而 **Markdown 里它是标题**。
 * 无脑剥掉会让「只改了文档标题、正文没动」被判成 fresh——又是一次假 fresh,
 * 与上面行内 `//` 同属一类错误。没有 path 时按注释处理(旧行为)。
 */
export function normalizeForHash(text: string, path?: string): string {
  let out = text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^[ \t]*\/\/.*$/gm, ' ');
  if (!path || !MARKDOWN_PATH.test(path)) out = out.replace(/^[ \t]*#.*$/gm, ' ');
  return out.replace(/\s+/g, ' ').trim();
}

// ── 符号片段 ──────────────────────────────────────────────────────────────

const DECL_KEYWORDS = 'function|class|interface|type|const|let|var|def|fn|struct|enum|impl|trait';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 该行是否声明了 `symbol`。 */
function declaresSymbol(line: string, symbol: string): boolean {
  const sym = escapeRegExp(symbol);
  return (
    new RegExp(`\\b(?:${DECL_KEYWORDS})\\s+${sym}\\b`).test(line) ||
    // 方法/属性定义:`  foo(args) {`、`foo = (...) =>`、`foo(` 顶格或缩进
    new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?(?:get|set\\s+)?${sym}\\s*[(=:<]`).test(line)
  );
}

function indentOf(line: string): number {
  const m = /^[ \t]*/.exec(line);
  return m ? m[0].length : 0;
}

/**
 * 抽取符号片段:从声明行起,到「大括号配平回到 0」或「同缩进的下一个声明」为止。
 *
 * 这是**启发式**,不是解析器:它只需要稳定地圈出一段「改了这个符号就会变」的文本,
 * 不需要语法正确。找不到符号返 null(调用方据此拒绝写入锚点,而不是存一条永远
 * unknown 的锚点)。
 */
export function extractSymbolFragment(text: string, symbol: string): string | null {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => declaresSymbol(l, symbol));
  if (start < 0) return null;
  const baseIndent = indentOf(lines[start]);
  let depth = 0;
  let sawBrace = false;
  let end = lines.length;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (i > start && depth === 0 && sawBrace) {
      end = i;
      break;
    }
    for (const ch of line) {
      if (ch === '{') {
        depth++;
        sawBrace = true;
      } else if (ch === '}') {
        depth--;
      }
    }
    if (depth < 0) depth = 0;
    // 无大括号的语言(python 等):同缩进的下一个声明即结束。
    if (i > start && !sawBrace && line.trim() && indentOf(line) <= baseIndent && declaresSymbol(line, symbol)) {
      end = i;
      break;
    }
    // 单语句声明(`const MAX = 8;` / `type X = ...;` / `const f = () => 1;`):
    // 到分号即止。缺这一步会让片段一路长到文件末尾——同文件里后面任何一处改动
    // 都会把这条记忆判成 stale,而那正是 R2.5 要压的误报。
    if (!sawBrace && line.trim().endsWith(';')) {
      end = i + 1;
      break;
    }
    if (i - start + 1 >= MAX_SYMBOL_FRAGMENT_LINES) {
      end = i + 1;
      break;
    }
  }
  const fragment = lines.slice(start, end).join('\n');
  return fragment.trim() ? fragment : null;
}

// ── 文档小节片段(R7.5)─────────────────────────────────────────────────────

interface HeadingLine {
  index: number;
  level: number;
  /** 去掉行尾闭合 `#` 与首尾空白后的标题文本。 */
  title: string;
}

/** ATX 标题(`# 标题` / `## 标题 ##`)。setext(`===` 下划线)不支持:它无法表达层级路径。 */
function parseHeading(line: string): { level: number; title: string } | null {
  const m = /^(#{1,6})[ \t]+(.*)$/.exec(line);
  if (!m) return null;
  // 行尾闭合井号:`## 标题 ##` → `标题`。只剥「空白 + #+ 到行尾」,不碰中间的 `#`。
  const title = m[2].replace(/[ \t]+#+[ \t]*$/, '').trim();
  if (!title) return null;
  return { level: m[1].length, title };
}

/** 围栏代码块的起止行(``` 或 ~~~)。 */
function isFence(line: string): boolean {
  return /^[ \t]*(?:```|~~~)/.test(line);
}

/** 该小节的范围:`[start, end)`。`end` 是下一个 level ≤ 当前 level 的标题行。 */
function sectionRange(headings: readonly HeadingLine[], at: number): { start: number; end: number } {
  const level = headings[at].level;
  let end = headings.length; // 落到文件末尾也没关系,调用方用行数裁
  for (let i = at + 1; i < headings.length; i++) {
    if (headings[i].level <= level) {
      end = i;
      break;
    }
  }
  return { start: headings[at].index, end };
}

/**
 * 抽取 Markdown 小节:按标题文本(嵌套用 ` > ` 分隔)定位,返回**含标题行**的这一节正文。
 *
 * 三个刻意的取舍:
 *  - **匹配是精确字符串**,不做大小写/全半角归一。锚点是确定性判据,模糊匹配等于猜;
 *    猜错的方向是「锚到了一段不相干的文字」,然后一直判 fresh。
 *  - **标题行本身算进片段**:标题改名说明这一小节的**身份**变了,应当判 stale。
 *    不把标题算进去的话,「## 旧标题」换成「## 新标题」而正文没动会判 fresh——那是假 fresh。
 *  - **找不到返 null,绝不退化成整篇**。退化看起来正常但静默改变了语义,是本条最危险的失败模式。
 *
 * 行数上限由调用方(`buildAnchor`)检查:本函数只负责切,不做策略决定。
 */
export function extractSectionFragment(text: string, section: string): string | null {
  const wanted = section
    .split('>')
    .map((s) => s.trim())
    .filter(Boolean);
  if (wanted.length === 0) return null;
  const lines = text.split(/\r?\n/);
  const headings: HeadingLine[] = [];
  // 围栏代码块里的 `# foo` 是 shell 注释 / 代码内容,不是标题:不排除会把某一节
  // 的终点提前截到代码块中间,切出来的片段既不是这一节、也永远对不上原文。
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (isFence(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const parsed = parseHeading(lines[i]);
    if (parsed) headings.push({ index: i, ...parsed });
  }
  if (headings.length === 0) return null;

  // 逐段收窄范围:第一段在全文里找,后续段只在上一段的范围内找。
  let scopeStart = 0;
  let scopeEnd = lines.length;
  let found = -1;
  for (const title of wanted) {
    const at = headings.findIndex((h) => h.index >= scopeStart && h.index < scopeEnd && h.title === title);
    if (at < 0) return null;
    const range = sectionRange(headings, at);
    scopeStart = range.start;
    // 子节只在父节范围内:父节的下一个同级标题处截止。
    scopeEnd = Math.min(range.end === headings.length ? lines.length : headings[range.end].index, scopeEnd);
    found = at;
  }
  if (found < 0) return null;
  const slice = lines.slice(scopeStart, scopeEnd).join('\n');
  // 只剩空白说明切错了位置;宁可报找不到也不要产一个空片段。
  return slice.trim() ? slice : null;
}

// ── 读取与判定(带 mtime 缓存)─────────────────────────────────────────────

interface CachedFile {
  stamp: string;
  text: string | null; // null = 读失败/不存在
  oversized: boolean;
}

const fileCache = new Map<string, CachedFile>();
const CACHE_MAX = 256;

function readCached(abs: string): CachedFile {
  let stamp = '0:0';
  let size = 0;
  try {
    const s = statSync(abs);
    if (!s.isFile()) return { stamp: 'notfile', text: null, oversized: false };
    stamp = `${s.mtimeMs}:${s.ctimeMs}:${s.size}`;
    size = s.size;
  } catch {
    const cached = fileCache.get(abs);
    // 文件消失:必须让缓存失效,否则「刚删的文件」会一直判 fresh。
    if (cached && cached.stamp === '0:0') return cached;
    fileCache.delete(abs);
    return { stamp: '0:0', text: null, oversized: false };
  }
  const hit = fileCache.get(abs);
  if (hit && hit.stamp === stamp) return hit;
  let text: string | null = null;
  let oversized = false;
  if (size > MAX_ANCHOR_FILE_BYTES) oversized = true;
  else {
    try {
      // 与 read_file 同口径:UTF-8 解码后的字符串(不是原始字节)。
      text = readFileSync(abs).toString('utf8');
    } catch {
      text = null;
    }
  }
  const entry: CachedFile = { stamp, text, oversized };
  if (fileCache.size >= CACHE_MAX) fileCache.clear();
  fileCache.set(abs, entry);
  return entry;
}

/** 测试专用:清掉文件缓存。 */
export function __resetAnchorCacheForTests(): void {
  fileCache.clear();
}

/** 对一段文本算 (raw, norm) 两个哈希。`path` 只影响 norm 口径(见 normalizeForHash)。 */
function hashPair(text: string, path?: string): { contentHash: ContentHash; normHash: string } {
  return { contentHash: contentHash(text), normHash: contentHash(normalizeForHash(text, path)) };
}

/**
 * 把调用方的意图落成真锚点(写入时调用)。文件不存在 / 符号找不到 → 失败,
 * 由调用方决定是报错还是静默丢弃。**不存未知 hash**:一条锚不住任何东西的锚点
 * 只会在将来制造噪音。
 */
export type BuildAnchorResult = { ok: true; anchor: MemoryAnchor } | { ok: false; reason: string };

/**
 * 锚点要哈希的那段文本:`null` = 符号或小节不存在。
 *
 * **三处调用必须共用这一个函数**(buildAnchor / evaluateAnchor / evaluateAnchorsAgainst)。
 * 分别写 if 会让「判定时用的切片」与「写入时用的切片」只差一个分支就开始静默错位——
 * 那种 bug 的表现是「刚写完就 stale」或「怎么改都不 stale」,两者都极难从输出看出来。
 *
 * `symbol` 优先于 `section`:同时给时只走一条路径,不造两种语义。
 */
function sliceTarget(text: string, pick: { symbol?: string; section?: string }): string | null {
  if (pick.symbol) return extractSymbolFragment(text, pick.symbol);
  if (pick.section) return extractSectionFragment(text, pick.section);
  return text;
}

/** 小节片段是否超过行数上限。只在 `section` 锚点上做(符号片段另有自己的上限)。 */
function sectionTooLarge(fragment: string): boolean {
  return fragment.split(/\r?\n/).length > MAX_SECTION_LINES;
}

/**
 * R7.1 目录指纹:只取**直接子项名单**(排序后)。
 *
 * 刻意**不含目录 mtime**——设计文档原写「子项名 + mtime」,实现时去掉:mtime 在
 * 「往目录里写个临时文件再删掉」时也会变,而结构完全没变,那是一次假 stale;
 * 反之文件内容改动本就不是目录锚点该管的事(那该锚文件)。宁可漏报不可误报,
 * 与 `normHash` 的判据一致。
 *
 * 不递归的理由写在 `MAX_DIR_ENTRIES` 上面。名字列表负责「新增/删除/改名」,
 * 子目录内部的变化看不见——这是为同步热路径付得起的价钱。
 */
function hashDir(abs: string): { ok: true; hash: ContentHash } | { ok: false; reason: string } {
  let names: string[];
  try {
    const s = statSync(abs);
    if (!s.isDirectory()) return { ok: false, reason: '不是目录' };
    names = readdirSync(abs).sort();
  } catch {
    return { ok: false, reason: '目录不存在或不可读' };
  }
  const shown = names.slice(0, MAX_DIR_ENTRIES);
  const over = names.length - shown.length;
  const payload = `dir:${shown.join('\n')}${over > 0 ? `\n+${over}` : ''}`;
  return { ok: true, hash: contentHash(payload) };
}

export function buildAnchor(input: AnchorInput, root?: string): BuildAnchorResult {
  const rawPath = String(input.path ?? '').trim();
  if (!rawPath) return { ok: false, reason: 'path 为空' };
  const kind = input.kind ?? 'file';

  // URL:只记录,不校验。判定必须同步(见 MemoryAnchor.kind),而 HTTP 请求不能出现在
  // listEntries / searchEntries / proactive 里。存下来仍有价值——它让「这条记忆说的是
  // 哪个页面」可追溯,也让将来的异步校验有据可依;但**绝不**假装它被验证过。
  if (kind === 'url') {
    if (!/^https?:\/\//i.test(rawPath)) return { ok: false, reason: 'URL 必须以 http(s):// 开头' };
    return { ok: true, anchor: { kind: 'url', path: rawPath } };
  }

  if (kind === 'dir') {
    const abs = resolveAnchorPath(rawPath, root);
    const d = hashDir(abs);
    if (!d.ok) return { ok: false, reason: d.reason };
    return { ok: true, anchor: { kind: 'dir', path: toAnchorPath(rawPath, root), contentHash: d.hash } };
  }

  const symbol = input.symbol?.trim() || undefined;
  // symbol 优先:两者都给时静默选 symbol,不报错也不造第二套语义。
  const section = symbol ? undefined : input.section?.trim() || undefined;
  const abs = resolveAnchorPath(rawPath, root);
  const file = readCached(abs);
  if (file.oversized) return { ok: false, reason: '文件过大,不做锚点' };
  if (file.text === null) return { ok: false, reason: '文件不存在或不可读' };
  const target = sliceTarget(file.text, { symbol, section });
  if (target === null) {
    // 找不到小节时**拒绝写入**,绝不退化成整篇:退化看起来正常,但语义已被换掉。
    return {
      ok: false,
      reason: symbol ? `文件里找不到符号 ${symbol}` : `文档里找不到小节 ${section}`,
    };
  }
  // 超长同样拒绝而不是截断:截断点之后的改动会判 fresh,那是假 fresh。
  if (section && sectionTooLarge(target)) {
    return { ok: false, reason: `小节过大(${MAX_SECTION_LINES} 行上限),不做锚点` };
  }
  const anchorPath = toAnchorPath(rawPath, root);
  return {
    ok: true,
    anchor: {
      path: anchorPath,
      ...(symbol ? { symbol } : {}),
      ...(section ? { section } : {}),
      ...hashPair(target, anchorPath),
    },
  };
}

/** 批量构建:丢弃失败项、按 kind+path+symbol+section 去重、封顶 MAX_ANCHORS。 */
export function buildAnchors(inputs: readonly AnchorInput[] | undefined, root?: string): MemoryAnchor[] {
  if (!inputs || inputs.length === 0) return [];
  const out: MemoryAnchor[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    const r = buildAnchor(input, root);
    if (!r.ok) continue;
    // section 必须进去重键:否则同文件的「小节 A」与「小节 B」会被当成重复,
    // 只留下先出现的那个——用户拿到的是一半错位的锚点集。
    const key = `${r.anchor.kind ?? 'file'}\u0000${r.anchor.path}\u0000${r.anchor.symbol ?? ''}\u0000${r.anchor.section ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r.anchor);
    if (out.length >= MAX_ANCHORS) break;
  }
  return out;
}

/** 判定单个锚点的现状。按 `kind` 分派;缺省 `file`(R2 旧条目零迁移)。 */
export function evaluateAnchor(anchor: MemoryAnchor, root?: string): AnchorEvaluation {
  const kind = anchor.kind ?? 'file';

  if (kind === 'url') {
    // 刻意恒 unknown,不是「懒得做」:unknown 不算 stale(见 EntryAnchorState),
    // 所以 URL 锚点既不会冤枉条目,也不会假装校验过。
    return { anchor, status: 'unknown', detail: 'URL 锚点不做同步校验(需网络)' };
  }

  if (kind === 'dir') {
    const d = hashDir(resolveAnchorPath(anchor.path, root));
    if (!d.ok) return { anchor, status: 'missing', detail: d.reason };
    if (anchor.contentHash && d.hash === anchor.contentHash) return { anchor, status: 'fresh' };
    if (!anchor.contentHash) return { anchor, status: 'unknown', detail: '目录锚点缺指纹' };
    return { anchor, status: 'stale', detail: '目录结构已变更' };
  }

  if (!anchor.contentHash) return { anchor, status: 'unknown', detail: '锚点缺内容哈希' };
  const abs = resolveAnchorPath(anchor.path, root);
  const file = readCached(abs);
  if (file.oversized) return { anchor, status: 'unknown', detail: '文件过大,未校验' };
  if (file.text === null) return { anchor, status: 'missing', detail: '文件已不存在' };
  const target = sliceTarget(file.text, { symbol: anchor.symbol, section: anchor.section });
  if (target === null) {
    return {
      anchor,
      status: 'missing',
      detail: anchor.symbol ? `符号 ${anchor.symbol} 已不存在` : `小节 ${anchor.section} 已不存在`,
    };
  }
  if (contentHash(target) === anchor.contentHash) return { anchor, status: 'fresh' };
  // 抗格式化兜底:只改了排版/注释不算过期。
  if (anchor.normHash && contentHash(normalizeForHash(target, anchor.path)) === anchor.normHash)
    return { anchor, status: 'fresh', detail: '仅排版/注释变化' };
  return { anchor, status: 'stale', detail: '内容已变更' };
}

/**
 * 锚点标签(工具输出与 `/memory show` 共用)。URL 直接给原文。
 *
 * 小节用 `§` 前缀而不是 `#`:符号锚点已经占用了 `path#symbol`,混用会让
 * 「`README.md#安装`」到底是符号还是小节变成一个需要看字段才能回答的问题。
 */
export function anchorLabel(anchor: MemoryAnchor): string {
  if ((anchor.kind ?? 'file') !== 'file') return anchor.path;
  if (anchor.symbol) return `${anchor.path}#${anchor.symbol}`;
  if (anchor.section) return `${anchor.path}§${anchor.section}`;
  return anchor.path;
}

/** 判定一条记忆的全部锚点。 */
export function evaluateAnchors(anchors: readonly MemoryAnchor[] | undefined, root?: string): EntryAnchorState {
  if (!anchors || anchors.length === 0) return NOT_ANCHOR_STALE;
  const changed: string[] = [];
  const missing: string[] = [];
  for (const anchor of anchors) {
    const r = evaluateAnchor(anchor, root);
    const label = anchorLabel(anchor);
    if (r.status === 'stale') changed.push(label);
    else if (r.status === 'missing') missing.push(label);
  }
  return { stale: changed.length > 0 || missing.length > 0, changed, missing };
}

/** 供工具输出用的一行摘要(无失效时返空串)。 */
export function describeAnchorState(state: EntryAnchorState): string {
  if (!state.stale) return '';
  const parts: string[] = [];
  if (state.changed.length > 0) parts.push(`代码已变更: ${state.changed.join(', ')}`);
  if (state.missing.length > 0) parts.push(`代码已消失: ${state.missing.join(', ')}`);
  return parts.join('; ');
}

/**
 * 用**调用方已读到的文本**判定锚点,不再碰磁盘(R2.4 的「零额外 IO」)。
 *
 * `read_file` 此刻手里正握着文件内容,让它调 `evaluateAnchors` 会多一次 stat + 一次
 * 读取同一个小文件;语义上也更准确——要判定的是「模型刚看到的这份内容」和记忆是否一致,
 * 而不是「我这次去读到的内容」(两次读之间文件可能变化)。
 *
 * `anchorPath` 是**必须给的语义边界**(缺省时保留旧的全量行为,仅供单锚点调用):
 * 一条记忆可以锚定多个文件,而调用方手里只有其中一个文件的文本。若把其它文件的锚点也
 * 拿这份文本去判,它们必然「符号找不到」→ 判 missing → 整条记忆被当成过期——
 * 一条健康的记忆因此永远不会出现在回注里。所以只判 path 相同的锚点。
 */
export function evaluateAnchorsAgainst(
  anchors: readonly MemoryAnchor[] | undefined,
  text: string,
  anchorPath?: string,
): EntryAnchorState {
  if (!anchors || anchors.length === 0) return NOT_ANCHOR_STALE;
  // 只判 `file` 类:调用方(或 `read_file`)手里握着的是**一段文件文本**,
  // 拿它去判目录指纹或 URL 必然得出"对不上",那是假 stale。
  const fileAnchors = anchors.filter((a) => (a.kind ?? 'file') === 'file' && !!a.contentHash);
  if (fileAnchors.length === 0) return NOT_ANCHOR_STALE;
  const scoped = anchorPath ? fileAnchors.filter((a) => a.path === anchorPath) : fileAnchors;
  if (scoped.length === 0) return NOT_ANCHOR_STALE;
  const changed: string[] = [];
  const missing: string[] = [];
  for (const anchor of scoped) {
    const target = sliceTarget(text, { symbol: anchor.symbol, section: anchor.section });
    const label = anchorLabel(anchor);
    if (target === null) {
      // 符号/小节不在**这个文件**里(调用方已按 path 过滤):文件在、位置没了
      // (重命名/删除/标题改名),按 missing 处理。
      missing.push(label);
      continue;
    }
    if (contentHash(target) === anchor.contentHash) continue;
    if (anchor.normHash && contentHash(normalizeForHash(target, anchor.path)) === anchor.normHash) continue;
    changed.push(label);
  }
  return { stale: changed.length > 0 || missing.length > 0, changed, missing };
}

/** 该条目是否锚定了给定文件(供 read_file 反向查找)。目录/URL 锚点不参与。 */
export function anchorsFile(anchors: readonly MemoryAnchor[] | undefined, anchorPath: string): boolean {
  if (!anchors || anchors.length === 0) return false;
  return anchors.some((a) => (a.kind ?? 'file') === 'file' && a.path === anchorPath);
}
