import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, type Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
// 工具路径判定与排序键与渲染层共用一份（叶子模块，无 node 依赖）：后端沉底、前端又按字母序
// 排回去会互相抵消，所以这条规则不能各写一份。
import { compareProjectFilePaths } from './file-priority.js';

/** porcelain v2 的文件项：同一文件部分暂存时会分别出现在 staged / changes。 */
export interface GitFile {
  path: string;
  previousPath?: string;
  code: string;
  conflict?: boolean;
}

export interface GitStatus {
  ok: boolean;
  isRepo: boolean;
  root: string;
  branch: string;
  hasHead: boolean;
  staged: GitFile[];
  changes: GitFile[];
  conflicted: boolean;
  /** HEAD 处于 detached 状态时 branch 为空，改用 head 的短 sha 展示。 */
  detached?: boolean;
  /** HEAD 的短 sha；空仓库无此值。 */
  head?: string;
  /** 上游分支（如 origin/main）；未设置 upstream 时缺省。 */
  upstream?: string;
  ahead?: number;
  behind?: number;
  message?: string;
}

/** 工作空间里发现的一个 Git 仓库（自身 / 嵌套仓库 / 子模块 / 工作树）。 */
export interface GitRepoRef {
  root: string;
  /** 面板上显示的名字：嵌套仓库用相对路径，工作树用目录名。 */
  name: string;
  /** 相对工作空间的路径；工作空间自身为空串。 */
  relative: string;
  kind: 'workspace' | 'nested' | 'submodule' | 'worktree';
}

export interface GitRepoStatus extends GitRepoRef {
  status: GitStatus;
}

export interface GitDiffResult {
  ok: boolean;
  content?: string;
  truncated?: boolean;
  message?: string;
}

export interface GitMutationResult {
  ok: boolean;
  status?: GitStatus;
  commit?: string;
  message?: string;
}

export interface StagedDiff {
  ok: boolean;
  stat: string;
  diff: string;
  truncated: boolean;
  files: string[];
  /** 取 diff 时的仓库根；AI 生成据此说明改动属于哪个仓库。 */
  root?: string;
  /** 当前分支名；detached 时是短 sha。 */
  branch?: string;
  message?: string;
}

interface GitResult { ok: boolean; code: number; stdout: string; stderr: string }

const DIFF_PREVIEW_LIMIT = 200_000;
const AI_DIFF_LIMIT = 120_000;
const MAX_PATHS = 2_000;
const queues = new Map<string, Promise<void>>();

function runGit(root: string, args: string[], metadataOnly = false): Promise<GitResult> {
  return new Promise((resolve) => {
    // UI 传入的是 porcelain 中的确切文件名，不是用户输入的 glob pathspec。
    // 放在 git 与 -c/subcommand 之前，add/reset/rm/diff 共用字面路径语义。
    const flags = metadataOnly ? ['--no-pager', '--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false'] : [];
    execFile('git', ['--literal-pathspecs', ...flags, ...args], {
      cwd: root,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: 20_000,
      // 中文版 Windows 上 git 的本地化报错是 GBK，按 utf8 解码会变乱码把真错误吞掉；
      // 强制 C locale 让 git 只说英文（ASCII），任何解码都不会乱。
      env: { ...process.env, LC_ALL: 'C', ...(metadataOnly ? {
        GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_TRACE: '0',
      } : {}) },
    }, (error, stdout, stderr) => {
      const code = typeof (error as NodeJS.ErrnoException | null)?.code === 'number'
        ? Number((error as NodeJS.ErrnoException).code)
        : error ? -1 : 0;
      resolve({ ok: !error, code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function errorText(result: GitResult): string {
  return result.stderr.trim() || result.stdout.trim() || 'Git command failed.';
}

function emptyStatus(root: string, message?: string): GitStatus {
  return { ok: false, isRepo: false, root: path.resolve(root), branch: '', hasHead: false, staged: [], changes: [], conflicted: false, ...(message ? { message } : {}) };
}

/** 解析 NUL 分隔的 porcelain v2；路径里允许空格、中文、换行和 leading dash。 */
export function parseGitStatus(root: string, stdout: string): GitStatus {
  const fields = stdout.split('\0');
  const staged: GitFile[] = [];
  const changes: GitFile[] = [];
  let branch = '';
  let head: string | undefined;
  let upstream: string | undefined;
  let ahead: number | undefined;
  let behind: number | undefined;
  let hasHead = false;
  let conflicted = false;
  for (let index = 0; index < fields.length; index++) {
    const record = fields[index]!;
    if (record.startsWith('# branch.head ')) branch = record.slice(14);
    if (record.startsWith('# branch.oid ')) {
      const oid = record.slice(13);
      hasHead = oid !== '(initial)';
      // detached 时 branch.head 是字面量 (detached)，只能靠短 sha 标识这个 HEAD。
      if (hasHead) head = oid.slice(0, 8);
    }
    if (record.startsWith('# branch.upstream ')) upstream = record.slice(18);
    if (record.startsWith('# branch.ab ')) {
      const [aheadRaw, behindRaw] = record.slice(12).split(' ');
      const aheadValue = Number(aheadRaw?.replace('+', ''));
      const behindValue = Number(behindRaw?.replace('-', ''));
      if (Number.isFinite(aheadValue)) ahead = aheadValue;
      if (Number.isFinite(behindValue)) behind = behindValue;
    }
    if (record === '!' || record.startsWith('! ')) continue;
    if (record.startsWith('? ')) {
      changes.push({ path: record.slice(2), code: '?' });
      continue;
    }
    const kind = record[0];
    if (kind !== '1' && kind !== '2' && kind !== 'u') continue;
    // 前 N 个元数据字段都不含空格；余下部分完整保留为路径。
    const metadataCount = kind === '1' ? 8 : kind === '2' ? 9 : 10;
    let start = 0;
    for (let part = 0; part < metadataCount; part++) {
      const space = record.indexOf(' ', start);
      if (space < 0) { start = -1; break; }
      start = space + 1;
    }
    if (start < 0) continue;
    const filePath = record.slice(start);
    // rename 的旧路径是紧随其后的独立 NUL 记录。无论是否已暂存都必须消费，
    // 否则继续修改同一个文件时，旧路径会被当成下一条 porcelain 记录、令游标错位。
    const previousPath = kind === '2' ? fields[++index] : undefined;
    const xy = record.slice(2, 4);
    const conflict = kind === 'u';
    conflicted ||= conflict;
    if (conflict) changes.push({ path: filePath, code: 'U', conflict: true });
    else {
      if (xy[0] !== '.') staged.push({ path: filePath, code: xy[0]!, ...(previousPath ? { previousPath } : {}) });
      if (xy[1] !== '.') changes.push({ path: filePath, code: xy[1]!, ...(previousPath ? { previousPath } : {}) });
    }
  }
  // detached 时 branch 留空：字面量 'HEAD' 会让用户以为存在同名分支，面板改用短 sha。
  const detached = branch === '(detached)';
  return {
    ok: true, isRepo: true, root: path.resolve(root), branch: detached ? '' : branch, hasHead,
    staged, changes, conflicted,
    ...(detached ? { detached: true } : {}),
    ...(head ? { head } : {}),
    ...(upstream ? { upstream } : {}),
    ...(upstream && ahead !== undefined ? { ahead } : {}),
    ...(upstream && behind !== undefined ? { behind } : {}),
  };
}

export async function gitStatus(root: string): Promise<GitStatus> {
  // 工作空间可能是仓库子目录；porcelain 的路径以仓库根为基准，后续操作必须统一用该根。
  // rev-parse 走缓存：一次面板刷新里 validateRepoRoot / gitStatus / listRepoFiles 会反复问
  // 同一个目录，而每次都是一个 git 子进程（实测 150ms）。
  const top = await resolveTopLevel(root);
  if (!top.root) return emptyStatus(root, top.message);
  const result = await runGit(top.root, ['-c', 'core.quotepath=false', 'status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all']);
  return result.ok ? parseGitStatus(top.root, result.stdout) : emptyStatus(top.root, errorText(result));
}

/**
 * 文件树里不列出的目录：依赖、构建产物、工具缓存。
 * **唯一**的排除名单 —— main.ts 的磁盘遍历与下面的 listRepoFiles 共用一份，因为「两份名单各自
 * 演化」正是这次事故的成因：磁盘遍历那份漏了 `.venv` / `.pytest_cache` / `.ruff_cache`，
 * 而这类目录一家就是几万个文件，抢在源码前面把列表预算吃干净。
 * 刻意不含 `build` / `out`：它们常是被跟踪的真实内容（静态站点产物），也留在 REPO_SCAN_SKIP 里另算。
 */
export const TREE_SKIP_DIRECTORIES = new Set([
  '.git', '.mocode', 'node_modules', 'dist', 'dist-tests', 'target', 'coverage', '.next', '.cache',
  '.nuxt', '.svelte-kit', '.turbo', '.venv', 'venv', '__pycache__', '.pytest_cache', '.ruff_cache',
  '.mypy_cache', '.tox', '.nox', '.gradle',
]);

/**
 * `git rev-parse --show-toplevel` 的短时缓存。
 *
 * 这个结果在一次面板刷新里会被问上四五次（validateRepoRoot、gitStatus、listRepoFiles、
 * gitFileDiff、filterIgnoredPaths 各一次），而每次都是一个 git 子进程，实测 150ms。
 * 仓库根的拓扑不会秒级变化，5 秒 TTL 足够；新建仓库最多晚 5 秒被看见。
 */
const TOP_LEVEL_TTL_MS = 5_000;
const topLevelCache = new Map<string, { root: string | null; message: string; at: number }>();

async function resolveTopLevel(root: string): Promise<{ root: string | null; message: string }> {
  const key = path.resolve(root);
  const cached = topLevelCache.get(key);
  if (cached && Date.now() - cached.at < TOP_LEVEL_TTL_MS) return { root: cached.root, message: cached.message };
  const top = await runGit(key, ['rev-parse', '--show-toplevel'], true);
  const value = top.ok && top.stdout.trim()
    ? { root: path.resolve(top.stdout.trim()), message: '' }
    : { root: null, message: errorText(top) };
  topLevelCache.set(key, { ...value, at: Date.now() });
  return value;
}

export async function repoTopLevel(workspaceRoot: string): Promise<string | null> {
  return (await resolveTopLevel(workspaceRoot)).root;
}


/**
 * 文件树的 git 清单：返回 null 表示「不是 git 仓库 / git 这条路不可用」，调用方退回磁盘遍历。
 *
 * 三档来源，跟踪 → 未跟踪非忽略 → 被忽略。用户要看的是「这个目录里到底有什么」
 * （包括 .env、本地脚本、gitignore 掉的目录），所以三档都列，只靠顺序压低噪音的优先级。
 * 工作空间可以是仓库子目录，所以路径要按 `--show-toplevel` 裁回工作空间相对。
 */
export async function listRepoFiles(root: string, limit: number): Promise<{ files: string[]; truncated: boolean } | null> {
  const top = await repoTopLevel(root);
  if (!top) return null;
  const [tracked, others, ignored] = await Promise.all([
    runGit(top, ['-c', 'core.quotepath=false', 'ls-files', '--cached', '-z']),
    runGit(top, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z']),
    // 被 .gitignore 忽略的也列：`.env`、本地脚本、被忽略的目录都是用户要打开看的东西。
    // `--directory` 是性能刚需：它把整个被忽略的目录折叠成一条 `node_modules/`，而展开成文件在
    // mocode 仓库实测 94767 条 / 2.1 秒 —— 面板每次打开都付这个代价不可接受；
    // 折叠后是 32 条 / 0.1 秒，折叠出来的目录再由下面的 walkIgnoredDir 按需补扫。
    runGit(top, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']),
  ]);
  // 跟踪列表取失败（例如超大仓库撞上 maxBuffer）就是这条路不稳，退回磁盘遍历比返回半份清单更安全。
  if (!tracked.ok) return null;
  const scope = path.relative(top, path.resolve(root)).split(path.sep).join('/');
  const prefix = scope && !scope.startsWith('..') && !path.isAbsolute(scope) ? `${scope}/` : '';
  /** 仓库相对路径 → 工作空间相对路径；不在工作空间内返回 null。 */
  const toRelative = (full: string): string | null => {
    if (prefix && !full.startsWith(prefix)) return null;
    return prefix ? full.slice(prefix.length) : full;
  };
  // 只看目录段：同名文件（`venv` 这种无扩展名脚本）不该被误杀。
  const included = (relative: string): boolean => !relative.split('/').slice(0, -1)
    .some((segment) => TREE_SKIP_DIRECTORIES.has(segment) || segment.startsWith('.git-'));
  const pick = (stdout: string): string[] => {
    const out: string[] = [];
    for (const record of stdout.split('\0')) {
      if (!record) continue;
      const full = record.replaceAll('\\', '/');
      // `--directory` 折叠出来的目录项以 `/` 结尾，它是目录不是文件，不计入文件清单
      // （忽略项里的目录由 walkIgnoredDir 单独补扫）。
      if (full.endsWith('/')) continue;
      const relative = toRelative(full);
      if (relative === null || !included(relative)) continue;
      out.push(relative);
    }
    return out.sort(compareProjectFilePaths);
  };
  const trackedFiles = pick(tracked.stdout);
  const otherFiles = others.ok ? pick(others.stdout) : [];
  const ignoredFiles = ignored.ok ? collectIgnored(ignored.stdout, top, toRelative, included, limit) : [];
  // 三档优先：跟踪 → 未跟踪非忽略 → 忽略。前两档撑满预算时忽略项一条都不占位。
  const files: string[] = [];
  for (const tier of [trackedFiles, otherFiles, ignoredFiles]) {
    if (files.length >= limit) break;
    files.push(...tier.slice(0, limit - files.length));
  }
  files.sort(compareProjectFilePaths);
  const total = trackedFiles.length + otherFiles.length + ignoredFiles.length;
  return { files, truncated: total > files.length };
}

/**
 * 把 `ls-files --ignored --directory` 的折叠条目展开成文件清单。
 *
 * 折叠条目有两种：单个被忽略的文件（`.env`、`dist/x.zip`）直接用；被忽略的**目录**
 * （`design-notes/`、`release/`）git 只给一行，得在磁盘上补扫 —— 否则 .gitignore 里的
 * 真实内容会在面板里整个消失，正是用户报「非跟踪文件看不到」的那一半。
 * 名字本身就是噪音的目录（node_modules/、dist/…）先按 TREE_SKIP_DIRECTORIES 整体跳过，
 * 不再下钻，所以补扫的代价只与「用户真想看的那些目录」成正比。
 */
function collectIgnored(
  stdout: string,
  repoTop: string,
  toRelative: (full: string) => string | null,
  included: (relative: string) => boolean,
  cap: number,
): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  const push = (relative: string): void => {
    if (files.length >= cap || seen.has(relative) || !included(relative)) return;
    seen.add(relative);
    files.push(relative);
  };
  for (const record of stdout.split('\0')) {
    if (files.length >= cap) break;
    if (!record) continue;
    const full = record.replaceAll('\\', '/');
    const relative = toRelative(full);
    if (!relative) continue;
    if (!full.endsWith('/')) { push(relative); continue; }
    const dirName = relative.slice(0, -1).split('/').pop() ?? '';
    if (TREE_SKIP_DIRECTORIES.has(dirName) || dirName === '.git' || dirName.startsWith('.git-')) continue;
    // 磁盘路径必须用**仓库相对**的 full 拼，不能用 relative：工作空间是仓库子目录时
    // relative 已经裁掉了前缀，拿去 join 会拼到仓库根下的同名目录上（`app/cache/` → `<top>/cache`）。
    walkIgnoredDir(path.join(repoTop, full.slice(0, -1)), relative, push, cap);
  }
  return files.sort(compareProjectFilePaths);
}

/** 补扫一个被忽略的目录：只 readdir、不 stat，命中噪音目录即停。 */
function walkIgnoredDir(absolute: string, relative: string, push: (relative: string) => void, cap: number): void {
  if (cap <= 0) return;
  let entries: Dirent[];
  try { entries = readdirSync(absolute, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const child = `${relative}${entry.name}`;
    if (entry.isDirectory()) {
      if (TREE_SKIP_DIRECTORIES.has(entry.name) || entry.name === '.git' || entry.name.startsWith('.git-')) continue;
      walkIgnoredDir(path.join(absolute, entry.name), `${child}/`, push, cap);
    } else if (entry.isFile()) {
      push(child);
    }
  }
}

/* ── 多仓库发现 ──────────────────────────────────────────
 * 一个工作空间可能同时包含：主仓库、子目录里独立的嵌套仓库（含 mocode 自己开的
 * sub-agent 工作树）、gitlink 子模块、`git worktree` 工作树。VS Code 的面板就是按
 * 「仓库」分组的，这里沿用同一口径：发现仓库 → 每个仓库各自一份 status。
 */

/** 扫描深度与仓库数上限：嵌套仓库发现必须有限，否则大 vendored 目录会拖死面板。 */
const REPO_SCAN_MAX_DEPTH = 5;
const REPO_SCAN_MAX_REPOS = 20;
/** 不进入的目录：依赖/构建产物/运行时目录，里面几乎不会有用户要管理的仓库。 */
const REPO_SCAN_SKIP = new Set([
  'node_modules', '.git', '.mocode', 'dist', 'build', 'out', 'target', '.next', '.nuxt',
  '.svelte-kit', 'coverage', '.venv', 'venv', '__pycache__', '.cache', '.turbo', '.idea',
]);

function hasGitEntry(dir: string): boolean {
  return existsSync(path.join(dir, '.git'));
}

/** 在 dir 之下（不含 dir 自身）按层扫描独立仓库；继续查找仓库内部的子仓库。 */
async function scanNestedRepos(dir: string, exclude: Set<string>): Promise<string[]> {
  const found: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir, depth: 0 }];
  while (queue.length && found.length < REPO_SCAN_MAX_REPOS) {
    const current = queue.shift()!;
    let entries: Dirent[];
    // 异步 readdir：这一步在 500 个目录的仓库上约 50ms，但它在**主进程**里，同步版
    // 会在这段时间里挡住所有 IPC（点击、输入全部排队）。上限与跳过名单不变。
    try { entries = await readdir(current.dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || REPO_SCAN_SKIP.has(entry.name)) continue;
      const child = path.join(current.dir, entry.name);
      if (hasGitEntry(child)) {
        const resolved = path.resolve(child);
        const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        if (!exclude.has(key)) found.push(resolved);
      }
      if (current.depth + 1 < REPO_SCAN_MAX_DEPTH) queue.push({ dir: child, depth: current.depth + 1 });
    }
  }
  return found;
}

/** `git worktree list --porcelain` 的路径列表（含主工作树）。 */
async function listWorktrees(mainRoot: string): Promise<string[]> {
  const result = await runGit(mainRoot, ['worktree', 'list', '--porcelain'], true);
  if (!result.ok) return [];
  return result.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => path.resolve(line.slice(9).trim()))
    .filter((item) => item.length > 0);
}

/** 主仓库 index 里的 gitlink（mode 160000）路径，即子模块。 */
async function listSubmodules(mainRoot: string): Promise<string[]> {
  const result = await runGit(mainRoot, ['ls-files', '-s', '-z'], true);
  if (!result.ok) return [];
  const paths: string[] = [];
  for (const record of result.stdout.split('\0')) {
    if (!record.startsWith('160000 ')) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    paths.push(path.resolve(mainRoot, record.slice(tab + 1)));
  }
  return paths;
}

function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function repoRef(root: string, kind: GitRepoRef['kind'], workspaceRoot: string): GitRepoRef {
  const resolved = path.resolve(root);
  const relative = path.relative(workspaceRoot, resolved);
  const usable = relative && !relative.startsWith('..') && !path.isAbsolute(relative);
  return {
    root: resolved,
    relative: usable ? relative.split(path.sep).join('/') : '',
    name: usable ? relative.split(path.sep).join('/') : path.basename(resolved),
    kind,
  };
}

/**
 * 仓库发现（主仓库 / 子模块 / 工作树 / 嵌套仓库）的结果缓存。
 *
 * 为什么缓存这一层而不缓存 status：发现阶段要跑 `ls-files -s`（子模块）、`worktree list`、
 * 再加一轮 375 个目录的 readdir —— 实测合计 ~360ms；而 status 是用户真正在看的「还有什么
 * 没提交」，必须每次新鲜。仓库拓扑几秒内不会变，10 秒 TTL 足够，面板轮询因此从
 * 「每次全量重发现」变成「一次 status」。
 */
const DISCOVERY_TTL_MS = 10_000;
const discoveryCache = new Map<string, { refs: GitRepoRef[]; mainRoot: string | null; at: number }>();

/** 作废缓存：面板上的 refresh 按钮 / 新建仓库后要立刻看到。 */
export function invalidateRepoDiscovery(): void {
  discoveryCache.clear();
  topLevelCache.clear();
}

async function discoverRepos(workspace: string, refresh = false): Promise<{ refs: GitRepoRef[]; mainRoot: string | null }> {
  const cached = !refresh && discoveryCache.get(workspace);
  if (cached && Date.now() - cached.at < DISCOVERY_TTL_MS) return { refs: cached.refs, mainRoot: cached.mainRoot };
  const mainRoot = await repoTopLevel(workspace);
  const refs: GitRepoRef[] = [];
  const seen = new Set<string>();
  const track = (root: string, kind: GitRepoRef['kind']): void => {
    const resolved = path.resolve(root);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key) || refs.length >= REPO_SCAN_MAX_REPOS) return;
    seen.add(key);
    refs.push(repoRef(resolved, kind, workspace));
  };

  // 两个 git 调用互不依赖：并发而不是串行（各自 ~150ms）。
  const [submodules, worktrees] = await Promise.all([
    mainRoot ? listSubmodules(mainRoot) : Promise.resolve([]),
    mainRoot ? listWorktrees(mainRoot) : Promise.resolve([]),
  ]);
  const submoduleSet = new Set(submodules.map((item) => (process.platform === 'win32' ? item.toLowerCase() : item)));

  if (mainRoot) track(mainRoot, 'workspace');
  for (const submodule of submodules) if (existsSync(submodule)) track(submodule, 'submodule');
  if (mainRoot) {
    for (const worktree of worktrees) {
      if (worktree === mainRoot) continue;
      // 工作树可能落在工作空间之外（mocode 的 sub-agent 工作树在仓库根的 .mocode 下），
      // 但只要它属于同一个仓库就仍然可管理 —— 这是既定口径（tests/work-app/scm-repos.test.ts
      // 明确断言 `.mocode/worktrees/wt-*` 要被发现并独立暂存）。
      if (inside(workspace, worktree) || inside(mainRoot, worktree)) track(worktree, 'worktree');
    }
  }
  const exclude = new Set([...seen, ...(mainRoot ? [process.platform === 'win32' ? mainRoot.toLowerCase() : mainRoot] : [])]);
  for (const nested of await scanNestedRepos(workspace, exclude)) {
    const key = process.platform === 'win32' ? nested.toLowerCase() : nested;
    track(nested, submoduleSet.has(key) ? 'submodule' : 'nested');
  }
  discoveryCache.set(workspace, { refs, mainRoot, at: Date.now() });
  return { refs, mainRoot };
}

/** Review 只发现仓库，不访问工作区文件状态（status 可能调用 clean 过滤器）。 */
export async function reviewRepos(workspaceRoot: string) {
  const workspace = path.resolve(workspaceRoot);
  topLevelCache.delete(workspace);
  const { refs } = await discoverRepos(workspace, true);
  return { ok: refs.length > 0, repos: refs };
}

/**
 * 发现工作空间里的全部 Git 仓库，并各自取一份 status。
 * 没有主仓库时（例如一个普通目录下放了几个仓库）仍然返回扫描结果，面板据此直接列出它们。
 */
export async function gitRepos(workspaceRoot: string): Promise<{ ok: boolean; repos: GitRepoStatus[]; message?: string }> {
  const workspace = path.resolve(workspaceRoot);
  const { refs, mainRoot } = await discoverRepos(workspace);

  if (!refs.length) return { ok: false, repos: [], message: mainRoot ? undefined : 'NOT_REPOSITORY' };

  // status 逐个取但并发受限：仓库数量有上限，仍然不希望一次拉起 20 个 git 进程。
  const repos: GitRepoStatus[] = [];
  const queue = [...refs];
  const worker = async (): Promise<void> => {
    for (;;) {
      const ref = queue.shift();
      if (!ref) return;
      repos.push({ ...ref, status: await gitStatus(ref.root) });
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, refs.length) }, worker));
  // 保持发现顺序（主仓库在首位），避免并发导致面板分组跳动。
  const order = new Map(refs.map((ref, index) => [ref.root, index]));
  repos.sort((a, b) => (order.get(a.root) ?? 0) - (order.get(b.root) ?? 0));
  return { ok: true, repos };
}

/**
 * 校验渲染层传来的仓库根：必须位于工作空间或它所属的主仓库之内，且本身是个仓库。
 * 渲染层不能借这个入口操作任意目录。
 */
export async function validateRepoRoot(workspaceRoot: string, requested: string): Promise<string | null> {
  const workspace = path.resolve(workspaceRoot);
  const resolved = path.resolve(requested);
  if (resolved === workspace) return resolved;
  const mainRoot = await repoTopLevel(workspace);
  // 允许的目标：工作空间之内，或主仓库之内（mocode 的 sub-agent 工作树落在仓库根的 .mocode 下）。
  // 工作空间自身不是仓库时也允许它的嵌套仓库，否则「一个普通目录里放几个仓库」无从管理。
  if (!inside(workspace, resolved) && !(mainRoot && inside(mainRoot, resolved))) return null;
  if (!hasGitEntry(resolved) && resolved !== mainRoot) return null;
  return resolved;
}

function assertSafePaths(status: GitStatus, paths: string[], allowedFiles: GitFile[]): void {
  if (!status.isRepo) throw new Error('NOT_REPOSITORY');
  if (!paths.length) return; // 空仓库/干净工作区的「全部」操作是幂等 no-op。
  if (paths.length > MAX_PATHS || new Set(paths).size !== paths.length) throw new Error('INVALID_PATHS');
  const allowed = new Set(allowedFiles.map((file) => file.path));
  const root = status.root;
  for (const file of paths) {
    const normalized = path.posix.normalize(file);
    const relative = path.relative(root, path.resolve(root, file));
    if (!allowed.has(file) || file.includes('\0') || path.posix.isAbsolute(file) || path.win32.isAbsolute(file)
      || normalized === '..' || normalized.startsWith('../') || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('PATH_NOT_CHANGED');
    }
  }
}

/** 同一仓库的写操作排队，避免双击或多个面板同时改 index。 */
async function serialized<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const key = path.resolve(root);
  const previous = queues.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  const tracked = current.then(() => undefined, () => undefined);
  queues.set(key, tracked);
  try { return await current; }
  finally { if (queues.get(key) === tracked) queues.delete(key); }
}

async function mutate(root: string, operation: () => Promise<GitResult>): Promise<GitMutationResult> {
  try {
    const result = await serialized(root, operation);
    if (!result.ok) return { ok: false, message: errorText(result) };
    return { ok: true, status: await gitStatus(root) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function stageFiles(root: string, paths?: string[]): Promise<GitMutationResult> {
  return mutate(root, async () => {
    const status = await gitStatus(root);
    const targets = paths ?? status.changes.map((file) => file.path);
    assertSafePaths(status, targets, status.changes);
    // git add 会把 UU 变成普通暂存项，不能把它当作用户已确认解决冲突。
    if (status.conflicted) throw new Error('UNRESOLVED_CONFLICTS');
    if (!targets.length) return { ok: true, code: 0, stdout: '', stderr: '' };
    return runGit(status.root, ['add', '-A', '--', ...targets]);
  });
}

export function unstageFiles(root: string, paths?: string[]): Promise<GitMutationResult> {
  return mutate(root, async () => {
    const status = await gitStatus(root);
    const targets = paths ?? status.staged.map((file) => file.path);
    assertSafePaths(status, targets, status.staged);
    if (!targets.length) return { ok: true, code: 0, stdout: '', stderr: '' };
    const expanded = [...targets];
    for (const file of status.staged) {
      if (targets.includes(file.path) && file.previousPath && !expanded.includes(file.previousPath)) expanded.push(file.previousPath);
    }
    // 无 HEAD 时不能 reset HEAD；rm --cached 只移除索引，工作区文件原样保留。
    return runGit(status.root, status.hasHead ? ['reset', '-q', 'HEAD', '--', ...expanded] : ['rm', '--cached', '-r', '-q', '--', ...expanded]);
  });
}

/**
 * 撤回修改：只把文件**工作区**的改动还原到暂存区版本（`git restore --worktree`）。
 *
 * 与 unstage（取消暂存）是两件不同的事，别混：
 *   · unstage  → index 退回 HEAD，文件本身不动，内容从「暂存区」回到「更改区」；
 *   · discard  → 工作区退回 index，index 不动，改动用「更改区」里消失。
 * 所以这个函数**不碰暂存区**：`--worktree` 且不带 `--staged`，已暂存的内容原样保留。
 *
 * 目标集合只取 `status.changes`（更改区）且 code !== '?' 的项 —— 未跟踪的新文件
 * 没有可还原的版本，删掉它是越权，面板也不给它们撤回按钮。
 *
 * 冲突态拒绝：git restore 对 unmerged 路径会直接报错（`is unmerged`），
 * 与其把原始报错丢给用户，不如和 stage 一样给一个可理解的错误码。
 * 没有前导的 NO_HEAD 拦截：工作区还原以 index 为基准，空仓库也能正常工作。
 */
export function discardFiles(root: string, paths?: string[]): Promise<GitMutationResult> {
  return mutate(root, async () => {
    const status = await gitStatus(root);
    if (status.conflicted) throw new Error('UNRESOLVED_CONFLICTS');
    const candidates = status.changes.filter((file) => file.code !== '?');
    const targets = paths ?? candidates.map((file) => file.path);
    assertSafePaths(status, targets, candidates);
    if (!targets.length) return { ok: true, code: 0, stdout: '', stderr: '' };
    // 不展开 previousPath：那是给「暂存区里的 rename」用的，而这里 index 不动。
    // 反过来传旧路径会让 git 报 pathspec 不匹配（旧路径此时可能已不在 index 里）。
    return runGit(status.root, ['restore', '--worktree', '--', ...targets]);
  });
}

function bounded(text: string, limit: number): { text: string; truncated: boolean } {
  return text.length > limit ? { text: text.slice(0, limit), truncated: true } : { text, truncated: false };
}

/** 未跟踪文件用 /dev/null 作为旧侧；no-index 不修改 index，退出码 1 只表示有差异。 */
async function untrackedDiff(root: string, file: string, limit: number): Promise<GitDiffResult> {
  const absolute = path.resolve(root, file);
  const relative = path.relative(path.resolve(root), absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return { ok: false, message: 'INVALID_PATH' };
  // 相对路径交给 Git 处理，避免 Windows 把绝对路径拼进 diff 文件名；NUL 是 Windows 的空设备。
  const emptyFile = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const result = await runGit(root, ['-c', 'core.quotepath=false', 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--', emptyFile, file]);
  if (!result.ok && result.code !== 1) return { ok: false, message: errorText(result) };
  const slice = bounded(result.stdout, limit);
  return { ok: true, content: slice.text, truncated: slice.truncated };
}

export async function gitDiff(root: string, file: string, staged: boolean): Promise<GitDiffResult> {
  const status = await gitStatus(root);
  const known = staged ? status.staged : status.changes;
  try { assertSafePaths(status, [file], staged ? status.staged : status.changes); }
  catch (error) { return { ok: false, message: error instanceof Error ? error.message : String(error) }; }
  if (!staged && known.some((entry) => entry.path === file && entry.code === '?')) return untrackedDiff(status.root, file, DIFF_PREVIEW_LIMIT);
  const args = ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--no-textconv'];
  if (staged) args.push('--cached');
  // 重命名后同一工作区继续修改时，旧路径也需要纳入 diff 才能完整展示。
  const entry = known.find((item) => item.path === file);
  args.push('--', file);
  if (entry?.previousPath) args.push(entry.previousPath);
  const result = await runGit(status.root, args);
  if (!result.ok) return { ok: false, message: errorText(result) };
  const slice = bounded(result.stdout, DIFF_PREVIEW_LIMIT);
  return { ok: true, content: slice.text || (entry?.conflict ? 'Unresolved merge conflict.' : 'No textual diff (binary file or mode-only change).'), truncated: slice.truncated };
}

export async function stagedDiff(root: string): Promise<StagedDiff> {
  const status = await gitStatus(root);
  if (!status.isRepo) return { ok: false, stat: '', diff: '', truncated: false, files: [], message: status.message };
  // 仓库/分支随 diff 一起回传：AI 生成必须知道这批暂存改动属于哪个仓库、哪个分支，
  // 否则同一工作空间下的嵌套仓库/工作树会串成同一条提交信息。
  const where = { root: status.root, ...(status.branch || status.head ? { branch: status.branch || status.head } : {}) };
  if (!status.staged.length) return { ok: false, stat: '', diff: '', truncated: false, files: [], ...where, message: 'NO_STAGED_CHANGES' };
  const [stat, diff] = await Promise.all([
    runGit(status.root, ['-c', 'core.quotepath=false', 'diff', '--cached', '--stat']),
    runGit(status.root, ['-c', 'core.quotepath=false', 'diff', '--cached', '--no-ext-diff', '--no-textconv']),
  ]);
  if (!stat.ok || !diff.ok) return { ok: false, stat: '', diff: '', truncated: false, files: [], ...where, message: errorText(diff.ok ? stat : diff) };
  const slice = bounded(diff.stdout, AI_DIFF_LIMIT);
  return { ok: true, stat: stat.stdout.trim(), diff: slice.text, truncated: slice.truncated, files: status.staged.map((file) => file.path), ...where };
}

/**
 * 任意工作区内文件相对 HEAD 的 diff（任务改动面板用）。
 *
 * 与 `gitDiff` 的三点差别，都是为了「这个文件被 agent 改成什么样了」这个问题：
 *  1. 不要求该文件仍在 `git status` 里 —— agent 改完可能自己提交了，也可能用户随后又动了它；
 *  2. 基准取 HEAD（`git diff HEAD`），把已暂存与未暂存合在一起看，而不是只给其中一半；
 *  3. 未跟踪文件走 `--no-index`（与 /dev/null 比），否则新文件会显示成「无差异」。
 */
export async function gitFileDiff(workspaceRoot: string, file: string): Promise<GitDiffResult> {
  const top = await repoTopLevel(workspaceRoot);
  if (!top) return { ok: false, message: 'NOT_REPOSITORY' };
  // `file` 是**相对工作空间**的路径（任务记录里的口径）；仓库根可能是工作空间的祖先，
  // 所以先落到绝对路径，再换算成相对仓库根的 pathspec。
  const absolute = path.resolve(workspaceRoot, file);
  const raw = path.relative(top, absolute);
  if (!raw || raw.startsWith('..') || path.isAbsolute(raw) || raw.includes('\0')) {
    return { ok: false, message: 'INVALID_PATH' };
  }
  // git 的 pathspec 用正斜杠；任务记下的 changedFiles 由 path.relative 得到，Windows 上是反斜杠。
  const relative = raw.split(path.sep).join('/');
  const tracked = await runGit(top, ['ls-files', '--error-unmatch', '--', relative]);
  if (!tracked.ok) {
    if (!existsSync(absolute)) return { ok: true, content: '' };
    return untrackedDiff(top, relative, DIFF_PREVIEW_LIMIT);
  }
  const head = await runGit(top, ['rev-parse', '--verify', 'HEAD']);
  const args = ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--no-textconv'];
  // 空仓库（还没有 HEAD）没有比较基准，退到「工作区 vs 索引」。
  if (head.ok && head.stdout.trim()) args.push('HEAD');
  args.push('--', relative);
  const result = await runGit(top, args);
  if (!result.ok) return { ok: false, message: errorText(result) };
  const slice = bounded(result.stdout, DIFF_PREVIEW_LIMIT);
  return { ok: true, content: slice.text, truncated: slice.truncated };
}

/** 一个文件相对 HEAD 的增删行数；`untracked` 表示它还没进版本库（新增侧按整份文件算）。 */
export interface GitFileStat {
  path: string;
  added: number;
  removed: number;
  untracked: boolean;
}

/** 单次调用能处理的文件数上限：再多会把 pathspec 拼成一个超长的命令行。 */
const STAT_PATHS_LIMIT = 200;

/**
 * 批量取增删行数（本任务改动面板的列表用）。
 *
 * 一次 `git diff --numstat` 拿全部文件，而不是每文件一次 `gitFileDiff` ——
 * 50 个文件就是 50 次 git 进程，面板打开会卡到秒级。
 * 未跟踪文件不在 numstat 里，单独用 `ls-files --others` 认出来并按行数计入新增。
 */
export async function gitFileStats(workspaceRoot: string, files: readonly string[]): Promise<{ ok: boolean; stats: GitFileStat[]; message?: string }> {
  const top = await repoTopLevel(workspaceRoot);
  if (!top) return { ok: false, stats: [], message: 'NOT_REPOSITORY' };
  const normalized: Array<{ given: string; relative: string; absolute: string }> = [];
  for (const file of files) {
    const absolute = path.resolve(workspaceRoot, file);
    const raw = path.relative(top, absolute);
    if (!raw || raw.startsWith('..') || path.isAbsolute(raw) || raw.includes('\0')) continue;
    normalized.push({ given: file, relative: raw.split(path.sep).join('/'), absolute });
    if (normalized.length >= STAT_PATHS_LIMIT) break;
  }
  if (!normalized.length) return { ok: true, stats: [] };
  const paths = normalized.map((item) => item.relative);
  const head = await runGit(top, ['rev-parse', '--verify', 'HEAD']);
  const diffArgs = ['-c', 'core.quotepath=false', 'diff', '--numstat', '--no-ext-diff', '--no-textconv'];
  // 与 gitFileDiff 同一基准：有 HEAD 就比 HEAD（已暂存 + 未暂存一起），没有就比索引。
  if (head.ok && head.stdout.trim()) diffArgs.push('HEAD');
  diffArgs.push('--', ...paths);
  const [numstat, untracked] = await Promise.all([
    runGit(top, diffArgs),
    runGit(top, ['ls-files', '--others', '--exclude-standard', '--', ...paths]),
  ]);
  const byPath = new Map<string, GitFileStat>();
  if (numstat.ok) {
    for (const line of numstat.stdout.split('\n')) {
      if (!line.trim()) continue;
      const [addedRaw, removedRaw, ...rest] = line.split('\t');
      const filePath = rest.join('\t');
      if (!filePath) continue;
      // 二进制文件的两列是 `-`，按 0 计而不是 NaN。
      const added = Number(addedRaw);
      const removed = Number(removedRaw);
      byPath.set(filePath, {
        path: filePath,
        added: Number.isFinite(added) ? added : 0,
        removed: Number.isFinite(removed) ? removed : 0,
        untracked: false,
      });
    }
  }
  const untrackedSet = new Set(untracked.ok ? untracked.stdout.split('\n').filter(Boolean) : []);
  const stats: GitFileStat[] = [];
  for (const item of normalized) {
    const known = byPath.get(item.relative);
    if (known) { stats.push({ ...known, path: item.given }); continue; }
    if (untrackedSet.has(item.relative)) {
      // 未跟踪 = 整份文件都是新增；读不到（超大/二进制）就只报 0，不假装知道行数。
      let added = 0;
      try { added = readFileSync(item.absolute, 'utf8').split('\n').length; } catch { added = 0; }
      stats.push({ path: item.given, added, removed: 0, untracked: true });
      continue;
    }
    // 既不在 numstat 也不在 untracked：文件已被删除或不在磁盘上，照样列出来让用户知道。
    stats.push({ path: item.given, added: 0, removed: 0, untracked: false });
  }
  // 顺序以调用方传入的为准（任务记录的写入顺序），不按 git 输出重排。
  // 路径统一成正斜杠：任务记录里的 changedFiles 由 path.relative 得到，Windows 上是反斜杠，
  // 而界面里其它所有路径（文件树、源代码管理）都是正斜杠 —— 展示层不该有两种写法。
  return { ok: true, stats: stats.map((item) => ({ ...item, path: item.path.replaceAll('\\', '/') })) };
}

/**
 * 批量剔除被 .gitignore 忽略的路径（保留其余，顺序不变）。
 *
 * 用途：「本轮改动」清单只该列**人看得懂、点得开**的文件。构建产物（release/、dist/、
 * node_modules/）即使在任务记录里，点开也永远是一份空白 diff —— 因为 diff 的基准是 HEAD，
 * 而被忽略的文件根本不进索引。所以这里在取 numstat 之前先把它们滤掉。
 *
 * 为什么不用 `git status --ignored`：那要先算出整个工作区的状态（大仓库上是秒级），
 * 而我们只关心手里这几百个路径。`check-ignore --stdin -z` 走的是同一套 ignore 规则，
 * 但只对这批评分，代价与路径数成正比。
 *
 * 三个必须踩准的细节（都实测过）：
 * 1. `check-ignore` 拒绝 `--literal-pathspecs`（`fatal: pathspec magic not supported`），
 *    所以不能复用 runGit；字面语义靠在每个路径里转义 glob 元字符自己拿到。
 * 2. `-z` 模式下输出**原样回显输入**，于是可以按下标把命中项映射回调用方给的写法。
 * 3. 无命中时退出码是 1 —— 那是「一个都没被忽略」，不是失败。真正的失败（不是仓库、
 *    git 不可用）才需要兜底：一律不过滤，宁可多显示几条也不静默吞掉用户的改动。
 */
export async function filterIgnoredPaths(workspaceRoot: string, files: readonly string[]): Promise<string[]> {
  if (!files.length) return [...files];
  const top = await repoTopLevel(workspaceRoot);
  if (!top) return [...files];
  // 与 gitFileStats 同口径：先归一化成仓库相对路径，再退回调用方的原始写法。
  const entries: Array<{ given: string; relative: string }> = [];
  for (const file of files) {
    const absolute = path.resolve(workspaceRoot, file);
    const raw = path.relative(top, absolute);
    if (!raw || raw.startsWith('..') || path.isAbsolute(raw) || raw.includes('\0')) {
      // 仓库外的路径谈不上「被忽略」，原样保留。
      entries.push({ given: file, relative: '' });
      continue;
    }
    entries.push({ given: file, relative: raw.split(path.sep).join('/') });
  }
  const asked = entries.filter((item) => item.relative);
  if (!asked.length) return [...files];
  // check-ignore 不接受 --literal-pathspecs，字面语义只能靠转义元字符自己拿到；
  // -z 模式下它原样回显输入，所以命中的就是这些转义后的串。
  const result = await runGitWithInput(top, ['check-ignore', '--stdin', '-z'], `${asked.map((item) => escapeGlob(item.relative)).join('\0')}\0`);
  // exit 1 = 无命中（全部保留）；其它非零（128 等）才是真失败。
  if (!result.ok && result.code !== 1) return [...files];
  const ignored = new Set(result.stdout.split('\0').filter(Boolean));
  return entries.filter((item) => !item.relative || !ignored.has(escapeGlob(item.relative))).map((item) => item.given);
}

/** 把路径里的 glob 元字符转义成字面量（git 与 ignore 规则共用同一套转义）。 */
function escapeGlob(relative: string): string {
  return relative.replace(/[*?[\]\\]/g, (ch) => `\\${ch}`);
}

/** 需要往 stdin 灌数据的 git 调用（check-ignore --stdin）。runGit 只覆盖一次性参数。 */
function runGitWithInput(root: string, args: string[], input: string): Promise<GitResult> {
  return new Promise((resolve) => {
    // 同 runGit：C locale 避免 GBK 报错被 utf8 解成乱码。
    const child = spawn('git', args, { cwd: root, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    // 与 runGit 同上限：卡住的 git 不能让面板一直等。
    const timer = setTimeout(() => child.kill(), 20_000);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: stderr || String(error) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code: code ?? -1, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

/* ── 历史视图（只读）───────────────────────────────────────
 * 三条通道：提交列表（分页）、一个提交改了哪些文件、某个提交里的文件内容 + 该文件的 diff。
 * 全部只读，因此不进 `serialized` 队列 —— 与 stage/commit 抢锁只会让历史面板点开就卡。
 */

/** 提交列表里一行需要的全部字段。 */
export interface GitCommitSummary {
  sha: string;
  shortSha: string;
  parents: string[];
  author: string;
  email: string;
  /** ISO 8601（作者时间），渲染侧自己算「几天前」。 */
  date: string;
  /** 指向这个提交的 ref（HEAD -> main / origin/main / v1.0…），已去掉 `tag: ` 前缀。 */
  refs: string[];
  subject: string;
}

export interface GitCommitFile {
  path: string;
  previousPath?: string;
  /** 与 git status 同口径的单字母状态：A/M/D/R/C/T。 */
  code: string;
}

const LOG_FIELD = '\x1f';
const LOG_RECORD = '\x1e';
const LOG_LIMIT_MAX = 300;
/** 单个文件内容预览上限；超过就截断（大文件 / minified bundle 不该整份进渲染层）。 */
const FILE_PREVIEW_LIMIT = 200_000;

/**
 * 提交列表。用 `-z` 不行（字段里含 `%x00` 会和记录分隔打架），改用 0x1f 分字段、0x1e 分记录：
 * 这两个字符在提交标题与作者名里出现的概率可以忽略，而 `\n` 不行（多行 git 输出本来就按行列）。
 *
 * `skip` 而非 `--skip` 之外的分页手段：历史面板一次拉 100 条，滚到底再拉下一页。
 */
export async function gitLog(root: string, options: { limit?: number; skip?: number } = {}): Promise<{ ok: boolean; commits: GitCommitSummary[]; truncated: boolean; message?: string }> {
  const limit = Math.min(LOG_LIMIT_MAX, Math.max(1, Math.round(options.limit ?? 100)));
  const skip = Math.max(0, Math.round(options.skip ?? 0));
  const format = ['%H', '%h', '%P', '%an', '%ae', '%aI', '%D', '%s'].join(`%x${LOG_FIELD.charCodeAt(0).toString(16)}`);
  const result = await runGit(root, [
    '-c', 'core.quotepath=false',
    // date-order：父提交恒在子提交之后，泳道算法依赖这个前提（见 git-graph.ts）。
    'log', '--date-order', '--no-show-signature',
    `--max-count=${limit + 1}`, `--skip=${skip}`,
    `--format=${format}${LOG_RECORD}`,
  ]);
  if (!result.ok) return { ok: false, commits: [], truncated: false, message: errorText(result) };
  const commits: GitCommitSummary[] = [];
  for (const record of result.stdout.split(LOG_RECORD)) {
    const line = record.replace(/^\r?\n/, '').trimEnd();
    if (!line) continue;
    const fields = line.split(LOG_FIELD);
    if (fields.length < 8) continue;
    const [sha, shortSha, parents, author, email, date, refs, ...rest] = fields;
    commits.push({
      sha,
      shortSha,
      parents: parents ? parents.split(' ').filter(Boolean) : [],
      author,
      email,
      date,
      refs: refs ? refs.split(',').map((item) => item.trim().replace(/^tag:\s*/, '')).filter(Boolean) : [],
      // 标题里可能有 0x1f 以外的任何字符；用剩余字段拼回，避免被 split 切碎。
      subject: rest.join(LOG_FIELD),
    });
  }
  // 多取一条只为判断「还有下一页」，不要把它交给 UI。
  const truncated = commits.length > limit;
  return { ok: true, commits: truncated ? commits.slice(0, limit) : commits, truncated };
}

/** 提交 sha 的合法形态：full / 短 sha 都接受，但必须是十六进制。 */
function assertSha(sha: unknown): string {
  if (typeof sha !== 'string' || !/^[0-9a-f]{4,64}$/i.test(sha)) throw new Error('INVALID_SHA');
  return sha;
}

/**
 * 一个提交改了哪些文件。
 *
 * 合并提交必须带 `--first-parent`：不带的话 `diff-tree` 对 merge 输出的是相对**所有**父提交的
 * 组合差异（`-c`/`-m` 语义），会出现「文件列了两遍」甚至空表；面板上的直觉是
 * 「这个提交相对它并进来的那条主线改了什么」。
 */
export async function gitCommitFiles(root: string, sha: string): Promise<{ ok: boolean; files: GitCommitFile[]; message?: string }> {
  let target: string;
  try { target = assertSha(sha); }
  catch { return { ok: false, files: [], message: 'INVALID_SHA' }; }
  // -M 打开重命名检测：不带的话 `git mv` 会显示成「删一个 + 加一个」，历史面板里读不出
  // 「这个文件被改名了」，而重命名恰恰是最需要保留旧路径的场景。
  const result = await runGit(root, ['-c', 'core.quotepath=false', 'diff-tree', '--no-commit-id', '--name-status', '-M', '-r', '-z', '--first-parent', target]);
  if (!result.ok) return { ok: false, files: [], message: errorText(result) };
  const tokens = result.stdout.split('\0').filter((token) => token !== '');
  const files: GitCommitFile[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    const code = status.charAt(0).toUpperCase();
    if (!/^[AMDRCT]$/.test(code)) continue;
    // R / C 带「旧路径 新路径」两段（额外两列），其余只有一段。
    if (code === 'R' || code === 'C') {
      const previousPath = tokens[i + 1];
      const next = tokens[i + 2];
      i += 2;
      if (!next) break;
      files.push({ path: next, code, ...(previousPath ? { previousPath } : {}) });
      continue;
    }
    const next = tokens[i + 1];
    i += 1;
    if (!next) break;
    files.push({ path: next, code });
  }
  return { ok: true, files };
}

/**
 * 某个提交里的一个文件：内容 + 它在**这个提交里**的改动。
 *
 * 两者都给，是因为看历史时用户追问的通常是「这行当时长什么样」和「这次改了哪几行」，
 * 来回切两次比一次给全更烦。二进制（含 NUL）只给 diff 里的 Git 说明，不塞乱码进 DOM。
 */
export async function gitCommitFile(root: string, sha: string, file: string): Promise<GitDiffResult & { content?: string; diff?: string; binary?: boolean }> {
  let target: string;
  try { target = assertSha(sha); }
  catch { return { ok: false, message: 'INVALID_SHA' }; }
  const normalized = path.posix.normalize(file.split(path.sep).join('/'));
  if (!file || file.includes('\0') || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    return { ok: false, message: 'INVALID_PATH' };
  }
  const absolute = path.resolve(root, normalized);
  const relative = path.relative(path.resolve(root), absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return { ok: false, message: 'INVALID_PATH' };

  const [show, diff] = await Promise.all([
    runGit(root, ['show', `${target}:${normalized}`]),
    runGit(root, ['-c', 'core.quotepath=false', 'show', '--format=', '--no-ext-diff', '--no-textconv', `${target}`, '--', normalized]),
  ]);
  const diffSlice = bounded(diff.ok ? diff.stdout : '', FILE_PREVIEW_LIMIT);
  if (!show.ok) {
    // 这个提交里文件被删了 → `show sha:path` 必然失败，但删除 diff 仍有价值
    // （用户点进去就是想看删掉了什么）。只在这一种情况下放行，其它失败照原样报错。
    if (diff.ok && /deleted file mode/.test(diffSlice.text)) {
      return { ok: true, content: '', truncated: diffSlice.truncated, ...(diffSlice.text ? { diff: diffSlice.text } : {}) };
    }
    return { ok: false, message: errorText(show) };
  }
  const slice = bounded(show.stdout, FILE_PREVIEW_LIMIT);
  const binary = slice.text.includes('\0');
  return {
    ok: true,
    content: binary ? '' : slice.text,
    ...(binary ? { binary: true } : {}),
    truncated: slice.truncated || diffSlice.truncated,
    // diff 在「新增文件」「合并提交该文件无变化」时可能为空，UI 据此显示占位文案。
    ...(diffSlice.text ? { diff: diffSlice.text } : {}),
  };
}

export function commitStaged(root: string, message: string): Promise<GitMutationResult> {
  const commitMessage = message.trim();
  if (!commitMessage) return Promise.resolve({ ok: false, message: 'EMPTY_COMMIT_MESSAGE' });
  if (commitMessage.length > 10_000) return Promise.resolve({ ok: false, message: 'COMMIT_MESSAGE_TOO_LONG' });
  return mutate(root, async () => {
    const status = await gitStatus(root);
    if (!status.isRepo) return { ok: false, code: -1, stdout: '', stderr: status.message ?? 'NOT_REPOSITORY' };
    if (status.conflicted) return { ok: false, code: -1, stdout: '', stderr: 'UNRESOLVED_CONFLICTS' };
    if (!status.staged.length) return { ok: false, code: -1, stdout: '', stderr: 'NO_STAGED_CHANGES' };
    return runGit(status.root, ['commit', '-m', commitMessage]);
  }).then(async (result) => {
    if (!result.ok) return result;
    const commit = await runGit(root, ['log', '-1', '--oneline']);
    return { ...result, ...(commit.ok ? { commit: commit.stdout.trim() } : {}) };
  });
}
