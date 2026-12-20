import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstat,
  lstatSync,
  mkdirSync,
  readFile,
  readFileSync,
  readdir,
  readlinkSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { readlink } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from '../config/index.js';
import { MAX_SNAPSHOT_TURNS } from '../tools/constants.js';
import { toText } from '../context/utils.js';
import type { ChatMessage } from '../llm/index.js';
import { truncateDisplay } from '../ui/render.js';

/**
 * 回滚子系统：以工作区文件快照记录每轮模型造成的实际变化，完全不读写 Git。
 * write_file/edit_file 使用单路径前后快照；run_command/MCP 等不透明工具使用工作区
 * 前后快照。回滚只恢复工作树，始终排除 .git，因此不会改变 index/暂存区。
 */

export interface Turn {
  turnId: number;
  firstLine: string;
}

export type SnapshotKind = 'missing' | 'file' | 'directory' | 'symlink';
export interface StoredState {
  kind: SnapshotKind;
  data?: string;
  mode?: number;
  /** 廉价变更指纹(file=`size:mtimeNs`,symlink=target,directory='')。 */
  stamp?: string;
}

export interface Snapshot {
  turnId: number;
  path: string;
  /** v1: UTF-8 原文/null；v2: file=base64，symlink=target，其余 null。 */
  before: string | null;
  kind?: SnapshotKind;
  encoding?: 'base64';
  mode?: number;
  sequence?: number;
  ops?: string[];
  createdParents?: string[];
  /** Fingerprint immediately after the latest Agent mutation; rollback refuses newer user edits. */
  afterFingerprint?: string;
  /** 工作区扫描时该文件内容超出捕获预算(仅有变更指纹):可报告变化,但不可用于恢复。 */
  contentUnavailable?: boolean;
}

export interface FileChange {
  path: string;
  ops: string[];
  snapshotAvailable: boolean;
}

/**
 * 显式路径写入的 op 前缀：write_file/edit_file 都经 commitChangeSet 提交，
 * 由 changeset 在 endPathMutation 时打上 `changeset:<id>`。
 *
 * 与 `run_command`/MCP 这类「工作区前后差量」的 op（就是工具名）区分开：
 * 前者是模型点名要改的文件，后者是某条命令顺带产生的全部副产物
 * （打包产物、编译输出、formatter 重排、codemod…）。
 */
export const CHANGESET_OP_PREFIX = 'changeset:';

/** 该变化是否来自显式路径写入（而非进程期间的工作区差量）。 */
export function isExplicitEditOp(op: string): boolean {
  return op.startsWith(CHANGESET_OP_PREFIX);
}

/**
 * 「本轮改动」展示用的文件清单：只保留显式编辑。
 *
 * 注意不是回滚口径 —— 回滚仍然看全部快照（打包产物照样能回滚），
 * 这里只是决定 GUI 的改动清单列什么。
 */
export function explicitEditPaths(changes: readonly FileChange[]): string[] {
  return changes.filter((change) => change.ops.some(isExplicitEditOp)).map((change) => change.path);
}

export interface RollbackPlan {
  n: number;
  cutoffIndex: number;
  cutoffTurnId: number;
  changes: FileChange[];
}

export interface PathMutationCapture {
  path: string;
  before: StoredState;
  sequence: number;
  createdParents: string[];
  /** begin 时固定，避免异步工具结束时被其它 runtime 的 beginTurn 污染。 */
  turnId: number;
  /** begin 时固定，避免执行期间 cwd/provider 改变。 */
  workspaceRoot: string;
}

export interface WorkspaceMutationCapture {
  sequence: number;
  entries: Map<string, StoredState>;
  /** begin 时固定，end 必须扫描同一工作区并记入同一轮。 */
  turnId: number;
  workspaceRoot: string;
  sessionsRoot: string;
}

export interface CurrentTurnMutationState {
  version: number;
  changedFiles: FileChange[];
}

export type RollbackRootProvider = () => string;
export type RollbackRootSource = string | RollbackRootProvider;

const EXCLUDED_WORKSPACE_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.codegraph',
  '.mocode',
  'node_modules',
  'vendor',
  'bower_components',
  '.yarn',
  '.pnpm-store',
  '.venv',
  'venv',
  'pods',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '.output',
  '.next',
  '.nuxt',
  '.vite',
  '.turbo',
  '.svelte-kit',
  '.angular',
  '.astro',
  '.docusaurus',
  '.dart_tool',
  '.terraform',
  '.tmp',
  'tmp',
  '.cache',
  '.parcel-cache',
  '.nyc_output',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.gradle',
]);

/**
 * 工具经 modelAttachments 注入的合成 user 消息前言(见 agent/tool-turn.ts 的
 * ATTACHMENT_PREAMBLE)。这类消息 role 也是 'user',但不对应 beginTurn 的真实用户轮,
 * 回滚按 role==='user' 数轮次会与 turns 数组错位,导致"回退一条却连带删掉好几轮"。
 * 两处常量必须保持一致;不 import tool-turn 是为避免 rollback→agent 的层级反向依赖。
 */
const TOOL_ATTACHMENT_PREAMBLE = 'The read_file tool loaded the following visual input: ';
/**
 * 视觉滑动窗口剪枝占位的机器固定格式(必须与 context/vision-window.ts 的
 * pruneFrameMessage 输出逐字一致):一行或多行 `[screenshot omitted: <帧名> · step <数字>]`,
 * 首行可能再跟固定恢复提示后缀。用整串正则而不是前缀匹配,避免把恰好以
 * "[screenshot omitted: " 开头的真实用户输入误判成占位。
 *
 * 这里内联而不是 import vision-window:vision-window → llm → … → rollback/index 会形成
 * 循环依赖,在共享进程的测试里触发 "Cannot access 'defaultRollbackStore' before initialization"。
 */
const PRUNED_FRAME_LINE_RE = /^\[screenshot omitted: .+? · step \d+\]$/;
const PRUNED_FRAME_HINT_SUFFIX = ' Call computer{screenshot} if you need the current screen.';

function isPrunedFrameText(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const lines = text.split('\n');
  return lines.every((line, i) => {
    const core =
      i === 0 && line.endsWith(PRUNED_FRAME_HINT_SUFFIX) ? line.slice(0, -PRUNED_FRAME_HINT_SUFFIX.length) : line;
    return PRUNED_FRAME_LINE_RE.test(core);
  });
}

/**
 * 判断一条 user 消息是否对应一个真实用户轮(= beginTurn 记进 turns 的那一条)。
 *
 * 排除两种合成 user 消息(都是 role:'user' 但不计轮次):
 *  1. 工具批次提交时由 modelAttachments 注入的附件消息:ContentPart[] 的 text part
 *     以工具附件前言开头;
 *  2. 上述附件消息经视觉滑动窗口剪枝后的占位:整个 content 被替换成
 *     "[screenshot omitted: …]" 文本,前言已不存在(见 vision-window.pruneFrameMessage),
 *     形态可能是数组 text part,也可能是纯字符串。
 *
 * 用户自己发的多模态消息没有这两个标记,不会被误判。
 */
function isRealTurnUserMessage(message: ChatMessage): boolean {
  if (message.role !== 'user') return false;
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return !isPrunedFrameText(content);
  if (!Array.isArray(content)) return false;
  for (const part of content as ReadonlyArray<Record<string, unknown>>) {
    if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
      if (part.text.startsWith(TOOL_ATTACHMENT_PREAMBLE) || isPrunedFrameText(part.text)) return false;
    }
  }
  return true;
}

const CAPTURE_FILE_LIMIT = 1024 * 1024;
const CAPTURE_TOTAL_LIMIT = 32 * 1024 * 1024;
const CAPTURE_ENTRY_LIMIT = 20000;
const SCAN_CONCURRENCY = 16;
const YIELD_EVERY = 64;
const YIELD_BYTES = 1024 * 1024;
const FRESH_WINDOW_MS = 2000;

// 扫描会发出数千次 I/O。用开销更低的 fs 回调实现，仍异步等待，避免阻塞界面。
const statEntry = promisify(lstat);
const listDirectory = promisify(readdir);
const readEntry = promisify(readFile);

/**
 * contentCache 的常驻字节上限(base64 后的长度和);0 = 不限。
 *
 * contentCache 是「上次扫描读到的内容」的跨扫描复用:命中则省一次 readFile,
 * 这就是第 2 次及以后的 workspace 扫描只要 ~35ms 而首次要 500ms+ 的原因
 * (实测 2026-10-05,2000 entries / 42.7MB base64)。它原先只增不减(唯一清理点是
 * resetState),即一次扫描就把整个工作区文本永久常留内存。
 *
 * **默认保持不限(0)**:实测把上限压到 16MB 会把命中率打崩 —— 缓存从 664 条掉到 54 条,
 * 扫描耗时从 ~67ms 反弹到 ~1000ms(涨 15倍)。原因是遍历顺序下累积的大文件会挤掉后续
 * 所有条目,淘汰机制天然对「后访问的小文件」不友好。42.7MB 换每条命令 67ms 是划算的,
 * 不值得为省内存牺牲 15 倍扫描速度。
 *
 * 保留这个旋门是为了「大工作区内存吃紧」的场景(比如 node_modules 被误纳入扫描),
 * 可通过 MOCODE_ROLLBACK_CACHE_MB 收紧;不设则沿用无上限的既有行为。
 */
const CONTENT_CACHE_MAX_BYTES = (() => {
  const mb = Number(process.env.MOCODE_ROLLBACK_CACHE_MB);
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb) * 1024 * 1024 : 0;
})();

interface CachedContent {
  stamp: string;
  mode: number;
  data: string;
}

/**
 * 把扫描产出的缓存裁到 CONTENT_CACHE_MAX_BYTES 以内,按插入序淘汰最旧条目。
 *
 * 仅在 CONTENT_CACHE_MAX_BYTES > 0(即用户显式设了 MOCODE_ROLLBACK_CACHE_MB)时生效;
 * 默认无上限,保持既有行为。淘汰只影响性能,不影响正确性:被淘汰的条目下次扫描时
 * stamp 不匹配 → 重新 readFile 而已(snapshot 记录的是**本次扫描当场读到**的内容,
 * 见 scanWorkspace 的 `cached.stamp === stamp` 校验)。
 */
function trimContentCache(cache: Map<string, CachedContent>): Map<string, CachedContent> {
  if (CONTENT_CACHE_MAX_BYTES <= 0) return cache;
  let total = 0;
  for (const entry of cache.values()) total += entry.data.length;
  if (total <= CONTENT_CACHE_MAX_BYTES) return cache;
  // Map 保插入序 → 最旧的在最前。逐个删到回到预算内,单趟 O(n) 足够。
  for (const key of cache.keys()) {
    if (total <= CONTENT_CACHE_MAX_BYTES) break;
    const entry = cache.get(key);
    if (!entry) continue;
    total -= entry.data.length;
    cache.delete(key);
  }
  return cache;
}

/**
 * 一个完整、实例隔离的回滚事务存储。每个 runtime 可持有独立实例，使轮次、序号、
 * 快照、mutation generation 和扫描缓存互不干扰。
 */
export class RollbackStore {
  private turnIdCounter = 0;
  private currentTurnId = 0;
  private sequenceCounter = 0;
  private mutationVersion = 0;
  private turns: Turn[] = [];
  private snapshots: Snapshot[] = [];
  private contentCache = new Map<string, CachedContent>();
  private readonly workspaceRootProvider: RollbackRootProvider;
  private readonly sessionsRootProvider: RollbackRootProvider;

  constructor(
    workspaceRoot: RollbackRootSource = () => process.cwd(),
    sessionsRoot: RollbackRootSource = () => config.sessionDir,
  ) {
    this.workspaceRootProvider = this.rootProvider(workspaceRoot);
    this.sessionsRootProvider = this.rootProvider(sessionsRoot);
  }

  private rootProvider(source: RollbackRootSource): RollbackRootProvider {
    if (typeof source === 'string') {
      const fixed = path.resolve(source);
      return () => fixed;
    }
    return () => path.resolve(source());
  }

  private rootDir(): string {
    return this.workspaceRootProvider();
  }

  private sessionsDir(): string {
    return this.sessionsRootProvider();
  }

  private yieldToEventLoop(): Promise<void> {
    return new Promise<void>((resolve) => setImmediate(resolve));
  }

  private isInside(parent: string, child: string): boolean {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  private toRel(root: string, value: string): string {
    try {
      const rel = path.relative(root, path.resolve(root, value));
      return rel === '' ? '.' : rel;
    } catch {
      return value;
    }
  }

  private safeFullPath(root: string, rel: string): string | null {
    const full = path.resolve(root, rel);
    return full !== root && this.isInside(root, full) ? full : null;
  }

  private readState(full: string, preparedFile?: Buffer): StoredState {
    try {
      const stat = lstatSync(full);
      const mode = stat.mode & 0o777;
      if (stat.isSymbolicLink()) return { kind: 'symlink', data: readlinkSync(full), mode };
      if (stat.isDirectory()) return { kind: 'directory', mode };
      if (stat.isFile()) return { kind: 'file', data: (preparedFile ?? readFileSync(full)).toString('base64'), mode };
    } catch {
      // 不存在或不可读均按 missing；工具若最终也不可读，不会产生伪变化。
    }
    return { kind: 'missing' };
  }

  private sameState(a: StoredState, b: StoredState): boolean {
    if (a.kind !== b.kind || a.mode !== b.mode) return false;
    if (a.data !== undefined && b.data !== undefined) return a.data === b.data;
    if (a.data === undefined && b.data === undefined && a.stamp === undefined && b.stamp === undefined) return true;
    return a.stamp === b.stamp;
  }

  private stateFingerprint(state: StoredState): string {
    return createHash('sha256')
      .update(JSON.stringify([state.kind, state.data ?? null, state.mode ?? null]))
      .digest('hex');
  }

  private stateFromSnapshot(snapshot: Snapshot): StoredState {
    if (snapshot.kind) return { kind: snapshot.kind, data: snapshot.before ?? undefined, mode: snapshot.mode };
    if (snapshot.before === null) return { kind: 'missing' };
    return { kind: 'file', data: Buffer.from(snapshot.before, 'utf8').toString('base64') };
  }

  private snapshotFromState(
    turnId: number,
    rel: string,
    state: StoredState,
    sequence: number,
    op: string,
    createdParents: string[] = [],
    after?: StoredState,
  ): Snapshot {
    return {
      turnId,
      path: rel,
      before: state.data ?? null,
      kind: state.kind,
      encoding: state.kind === 'file' ? 'base64' : undefined,
      mode: state.mode,
      sequence,
      ops: [op],
      createdParents: createdParents.length > 0 ? createdParents : undefined,
      afterFingerprint: after ? this.stateFingerprint(after) : undefined,
      contentUnavailable: state.kind === 'file' && state.data === undefined ? true : undefined,
    };
  }

  private addSnapshot(next: Snapshot): void {
    if (next.turnId <= 0) return;
    const existingIndex = this.snapshots.findIndex((item) => item.turnId === next.turnId && item.path === next.path);
    if (existingIndex < 0) {
      this.snapshots.push(next);
      return;
    }
    const existing = this.snapshots[existingIndex];
    const existingSequence = existing.sequence ?? Number.MAX_SAFE_INTEGER;
    const nextSequence = next.sequence ?? Number.MAX_SAFE_INTEGER;
    const ops = new Set([...(existing.ops ?? []), ...(next.ops ?? [])]);
    const latestAfterFingerprint = nextSequence >= existingSequence ? next.afterFingerprint : existing.afterFingerprint;
    if (nextSequence < existingSequence) {
      this.snapshots[existingIndex] = { ...next, ops: [...ops], afterFingerprint: latestAfterFingerprint };
    } else {
      existing.ops = [...ops];
      existing.afterFingerprint = latestAfterFingerprint;
    }
  }

  private missingParents(root: string, full: string): string[] {
    const result: string[] = [];
    let current = path.dirname(full);
    while (current !== root && this.isInside(root, current)) {
      if (existsSync(current)) break;
      result.push(this.toRel(root, current));
      current = path.dirname(current);
    }
    return result;
  }

  beginTurn(firstLine: string): number {
    this.turnIdCounter += 1;
    this.currentTurnId = this.turnIdCounter;
    this.turns.push({ turnId: this.currentTurnId, firstLine });
    // 压缩前滚动窗口:snapshots.json 此前只在 compact 后剪枝,长会话压缩前持续累积
    // (实测单文件 2MB)。每开新 turn 即丢掉超过 MAX_SNAPSHOT_TURNS 的老 turn 及其快照。
    // env 覆盖仅供测试:MOCODE_MAX_SNAPSHOT_TURNS=2 可立刻触发滚动剪枝。
    const envMax = Number(process.env.MOCODE_MAX_SNAPSHOT_TURNS);
    this.pruneOldTurns(Number.isFinite(envMax) && envMax >= 1 ? envMax : MAX_SNAPSHOT_TURNS);
    return this.currentTurnId;
  }

  /** 仅保留最近 maxTurns 个 turn 及其快照;currentTurnId 被剪掉时归零(不应发生,当前 turn 恒在尾部)。 */
  private pruneOldTurns(maxTurns: number): void {
    if (this.turns.length <= maxTurns) return;
    const kept = this.turns.slice(-maxTurns);
    const alive = new Set(kept.map((turn) => turn.turnId));
    this.turns = kept;
    this.snapshots = this.snapshots.filter((snapshot) => alive.has(snapshot.turnId));
    if (!alive.has(this.currentTurnId)) this.currentTurnId = 0;
  }

  getCurrentTurnId(): number {
    return this.currentTurnId;
  }

  beginPathMutation(value: string, preparedFile?: Buffer): PathMutationCapture {
    const workspaceRoot = this.rootDir();
    const full = path.resolve(workspaceRoot, value);
    return {
      path: this.toRel(workspaceRoot, full),
      before: this.readState(full, preparedFile),
      sequence: ++this.sequenceCounter,
      createdParents: this.missingParents(workspaceRoot, full),
      turnId: this.currentTurnId,
      workspaceRoot,
    };
  }

  endPathMutation(capture: PathMutationCapture, op: string): void {
    const full = this.safeFullPath(capture.workspaceRoot, capture.path);
    if (!full) return;
    let changed = false;
    const after = this.readState(full);
    if (!this.sameState(capture.before, after)) {
      changed = true;
      this.addSnapshot(
        this.snapshotFromState(
          capture.turnId,
          capture.path,
          capture.before,
          capture.sequence,
          op,
          capture.createdParents,
          after,
        ),
      );
    }
    for (const parentRel of capture.createdParents) {
      const parent = this.safeFullPath(capture.workspaceRoot, parentRel);
      if (!parent) continue;
      const parentState = this.readState(parent);
      if (parentState.kind !== 'missing') {
        changed = true;
        this.addSnapshot(
          this.snapshotFromState(capture.turnId, parentRel, { kind: 'missing' }, capture.sequence, op, [], parentState),
        );
      }
    }
    if (changed) this.mutationVersion += 1;
  }

  private async scanWorkspace(workspaceRoot: string, sessionsRoot: string): Promise<Map<string, StoredState>> {
    const entries = new Map<string, StoredState>();
    const nextCache = new Map<string, CachedContent>();
    const paths: string[] = [];
    if (this.isInside(sessionsRoot, workspaceRoot)) {
      this.contentCache.clear();
      return entries;
    }
    const prefix = workspaceRoot.endsWith(path.sep) ? workspaceRoot : workspaceRoot + path.sep;
    const sessionName = path.basename(sessionsRoot).toLowerCase();
    const excluded = (name: string, rel: string): boolean => {
      const lower = name.toLowerCase();
      return (
        EXCLUDED_WORKSPACE_DIRS.has(lower) ||
        (lower === sessionName && path.relative(sessionsRoot, prefix + rel) === '')
      );
    };
    const readDir = (rel: string): Promise<Dirent[]> =>
      listDirectory(prefix + rel, { withFileTypes: true }).catch(() => []);
    // 仅读取本次扫描的目录。预取兄弟目录，仍按原来的深度优先顺序消费，保留条目上限的语义。
    const ahead = new Map<string, Promise<Dirent[]>>();
    const walk = async (dir: string): Promise<void> => {
      const listing = ahead.get(dir) ?? readDir(dir);
      ahead.delete(dir);
      const children = await listing;
      const parent = dir ? dir + path.sep : '';
      for (const child of children) {
        if (ahead.size >= SCAN_CONCURRENCY) break;
        if (!child.isDirectory()) continue;
        const rel = parent + child.name;
        if (!excluded(child.name, rel)) ahead.set(rel, readDir(rel));
      }
      for (const child of children) {
        if (paths.length >= CAPTURE_ENTRY_LIMIT) return;
        const rel = parent + child.name;
        if (excluded(child.name, rel)) continue;
        paths.push(rel);
        if (child.isDirectory() && paths.length < CAPTURE_ENTRY_LIMIT) {
          startWorkers();
          await walk(rel);
        }
      }
    };

    let budget = CAPTURE_TOTAL_LIMIT;
    let cursor = 0;
    let processed = 0;
    let bytesSinceYield = 0;
    const worker = async (): Promise<void> => {
      while (cursor < paths.length) {
        const rel = paths[cursor++];
        const full = prefix + rel;
        if (++processed % YIELD_EVERY === 0 || bytesSinceYield >= YIELD_BYTES) {
          bytesSinceYield = 0;
          await this.yieldToEventLoop();
        }
        let state: StoredState;
        try {
          const stat = await statEntry(full, { bigint: true });
          const mode = Number(stat.mode) & 0o777;
          if (stat.isSymbolicLink()) {
            const target = await readlink(full);
            state = { kind: 'symlink', data: target, stamp: target, mode };
          } else if (stat.isDirectory()) {
            state = { kind: 'directory', mode, stamp: '' };
          } else if (stat.isFile()) {
            const size = Number(stat.size);
            const stamp = `${size}:${stat.mtimeNs}`;
            const fresh = Date.now() - Number(stat.mtimeNs / 1000000n) < FRESH_WINDOW_MS;
            const cached = fresh ? undefined : this.contentCache.get(full);
            if (cached && cached.stamp === stamp && cached.mode === mode) {
              budget -= size;
              state = { kind: 'file', data: cached.data, stamp, mode };
              nextCache.set(full, cached);
            } else if (size <= CAPTURE_FILE_LIMIT && budget - size >= 0) {
              budget -= size;
              bytesSinceYield += size;
              const data = await readEntry(full, 'base64');
              state = { kind: 'file', data, stamp, mode };
              nextCache.set(full, { stamp, mode, data });
            } else {
              state = { kind: 'file', stamp, mode };
            }
          } else {
            state = { kind: 'missing' };
          }
        } catch {
          state = { kind: 'missing' };
        }
        if (state.kind !== 'missing') entries.set(rel, state);
      }
    };
    // 深度优先枚举仍决定条目上限，同时让已发现的路径与后续目录读取并行。
    const workers = new Set<Promise<void>>();
    const startWorkers = (): void => {
      const count = Math.min(SCAN_CONCURRENCY - workers.size, paths.length - cursor);
      for (let i = 0; i < count; i++) {
        const pending = worker().finally(() => workers.delete(pending));
        workers.add(pending);
      }
    };
    await walk('');
    startWorkers();
    await Promise.all(workers);
    this.contentCache = trimContentCache(nextCache);
    return entries;
  }

  async beginWorkspaceMutation(): Promise<WorkspaceMutationCapture> {
    const turnId = this.currentTurnId;
    const sequence = ++this.sequenceCounter;
    const workspaceRoot = this.rootDir();
    const sessionsRoot = this.sessionsDir();
    const entries = await this.scanWorkspace(workspaceRoot, sessionsRoot);
    return {
      sequence,
      entries,
      turnId,
      workspaceRoot,
      sessionsRoot,
    };
  }

  async endWorkspaceMutation(capture: WorkspaceMutationCapture, op: string): Promise<void> {
    const after = await this.scanWorkspace(capture.workspaceRoot, capture.sessionsRoot);
    const missing: StoredState = { kind: 'missing' };
    let changed = false;
    const recordChange = (rel: string, beforeState: StoredState, afterState: StoredState): void => {
      if (this.sameState(beforeState, afterState)) return;
      changed = true;
      this.addSnapshot(this.snapshotFromState(capture.turnId, rel, beforeState, capture.sequence, op, [], afterState));
    };
    for (const [rel, beforeState] of capture.entries) {
      recordChange(rel, beforeState, after.get(rel) ?? missing);
    }
    for (const [rel, afterState] of after) {
      if (!capture.entries.has(rel)) recordChange(rel, missing, afterState);
    }
    if (changed) this.mutationVersion += 1;
  }

  getCurrentTurnMutationState(): CurrentTurnMutationState {
    const order: string[] = [];
    const byPath = new Map<string, FileChange>();
    for (const snapshot of this.snapshots) {
      if (snapshot.turnId !== this.currentTurnId) continue;
      let change = byPath.get(snapshot.path);
      if (!change) {
        change = { path: snapshot.path, ops: [], snapshotAvailable: snapshot.contentUnavailable !== true };
        byPath.set(snapshot.path, change);
        order.push(snapshot.path);
      }
      if (snapshot.contentUnavailable) change.snapshotAvailable = false;
      for (const op of snapshot.ops ?? ['file_change']) {
        if (!change.ops.includes(op)) change.ops.push(op);
      }
    }
    return { version: this.mutationVersion, changedFiles: order.map((item) => byPath.get(item)!) };
  }

  listTurns(): Turn[] {
    return this.turns.slice();
  }

  /**
   * 取菜单第 pickedIndex(0-based)轮对应的真实用户消息(用于 /rollback 后预填)。
   * 与 findCutoffIndex 同一套尾对齐规则。无对应消息(续接历史缺轮)时返回 undefined。
   */
  turnUserMessage(pickedIndex: number, history: ChatMessage[]): ChatMessage | undefined {
    const index = this.findTurnUserIndex(pickedIndex, history);
    return index < 0 ? undefined : history[index];
  }

  /**
   * 菜单第 pickedIndex(0-based)轮对应的真实用户消息在 history 中的下标。
   * turns 是真实轮次的尾部连续子集(滚动剪枝/压缩只丢旧轮),故菜单第 k 轮 =
   * history 中倒数第 (turns.length-k) 条真实用户轮消息。找不到返回 -1。
   */
  private findTurnUserIndex(pickedIndex: number, history: ChatMessage[]): number {
    let wantReverseRank = this.turns.length - pickedIndex;
    if (wantReverseRank <= 0) return -1;
    for (let i = history.length - 1; i >= 0; i--) {
      if (!isRealTurnUserMessage(history[i])) continue;
      wantReverseRank -= 1;
      if (wantReverseRank === 0) return i;
    }
    return -1;
  }

  /**
   * 只读侧门(供 /diff 渲染):返回 turnId > sinceTurnId 的全部快照,浅拷贝数组。
   * 快照内容含 before 原文,调用方不得 mutate 返回值;用于展示,不影响回滚语义。
   */
  snapshotsSince(sinceTurnId: number): Snapshot[] {
    return this.snapshots.filter((snapshot) => snapshot.turnId > sinceTurnId);
  }

  /**
   * 回滚切点:保留菜单前 n 轮,从第 n+1 轮(菜单下标 n,0-based)的真实 user 消息处切断。
   *
   * turns(菜单)= 当前仍可回滚的轮次,是真实轮次的**尾部连续子集**(滚动剪枝/压缩只丢旧轮),
   * 故从尾部倒数定位,而不是正数第 n 条——压缩的「user 逐字通道」会把更老的 user 原文
   * 捞回保留区,正数下标与 turns 不再连续对齐。找不到(无第 n+1 轮)时返回 history.length。
   */
  private findCutoffIndex(n: number, history: ChatMessage[]): number {
    const index = this.findTurnUserIndex(n, history);
    return index < 0 ? history.length : index;
  }

  planRollback(n: number, history: ChatMessage[]): RollbackPlan {
    const cutoffTurnId = this.turns[n - 1]?.turnId ?? 0;
    // turns 与 history 真实 user 消息尾对齐后再取切点:滚动剪枝(>50 轮)/压缩/续接后
    // turns 只是尾部子集,不能再把 n 当成全局第 n 条 user 消息,否则会多删 offset 轮。
    const cutoffIndex = this.findCutoffIndex(n, history);
    const order: string[] = [];
    const map = new Map<string, FileChange>();
    const ensure = (rel: string): FileChange => {
      let change = map.get(rel);
      if (!change) {
        change = { path: rel, ops: [], snapshotAvailable: true };
        map.set(rel, change);
        order.push(rel);
      }
      return change;
    };

    for (const snapshot of this.snapshots) {
      if (snapshot.turnId <= cutoffTurnId) continue;
      const change = ensure(snapshot.path);
      if (snapshot.contentUnavailable) change.snapshotAvailable = false;
      for (const op of snapshot.ops ?? ['file_change']) {
        if (!change.ops.includes(op)) change.ops.push(op);
      }
    }
    return { n, cutoffIndex, cutoffTurnId, changes: order.map((rel) => map.get(rel)!) };
  }

  private depth(rel: string): number {
    return rel.split(/[\\/]+/).length;
  }

  private restoreSnapshot(root: string, snapshot: Snapshot): boolean {
    const full = this.safeFullPath(root, snapshot.path);
    if (!full || snapshot.contentUnavailable) return false;
    const state = this.stateFromSnapshot(snapshot);
    try {
      if (state.kind === 'missing') {
        const current = this.readState(full);
        if (current.kind === 'directory') rmdirSync(full);
        else rmSync(full, { recursive: false, force: true });
        for (const parentRel of snapshot.createdParents ?? []) {
          const parent = this.safeFullPath(root, parentRel);
          if (!parent) continue;
          try {
            rmdirSync(parent);
          } catch {
            // 仅删除本轮创建且当前为空的父目录；非空/已不存在均保持。
          }
        }
        return true;
      }
      if (state.kind === 'directory') {
        const current = this.readState(full);
        if (current.kind !== 'missing' && current.kind !== 'directory') rmSync(full, { recursive: true, force: true });
        mkdirSync(full, { recursive: true });
      } else {
        mkdirSync(path.dirname(full), { recursive: true });
        rmSync(full, { recursive: true, force: true });
        if (state.kind === 'file') writeFileSync(full, Buffer.from(state.data ?? '', 'base64'));
        else symlinkSync(state.data ?? '', full);
      }
      if (state.mode !== undefined && state.kind !== 'symlink') chmodSync(full, state.mode);
      return true;
    } catch {
      return false;
    }
  }

  applyRollback(
    plan: RollbackPlan,
    history: ChatMessage[],
    revertPaths: Set<string>,
  ): { deletedMsgs: number; revertedFiles: string[]; conflictedFiles: string[] } {
    const deletedMsgs = history.length - plan.cutoffIndex;
    history.length = plan.cutoffIndex;

    const picks = new Map<string, Snapshot>();
    const latest = new Map<string, Snapshot>();
    for (const snapshot of this.snapshots) {
      if (snapshot.turnId <= plan.cutoffTurnId || !revertPaths.has(snapshot.path)) continue;
      const latestSnapshot = latest.get(snapshot.path);
      if (
        !latestSnapshot ||
        snapshot.turnId > latestSnapshot.turnId ||
        (snapshot.turnId === latestSnapshot.turnId && (snapshot.sequence ?? -1) > (latestSnapshot.sequence ?? -1))
      ) {
        latest.set(snapshot.path, snapshot);
      }
      const existing = picks.get(snapshot.path);
      if (
        !existing ||
        snapshot.turnId < existing.turnId ||
        (snapshot.turnId === existing.turnId &&
          (snapshot.sequence ?? Number.MAX_SAFE_INTEGER) < (existing.sequence ?? Number.MAX_SAFE_INTEGER))
      ) {
        picks.set(snapshot.path, snapshot);
      }
    }

    const root = this.rootDir();
    const selected: Snapshot[] = [];
    const conflictedFiles: string[] = [];
    for (const snapshot of picks.values()) {
      const expected = latest.get(snapshot.path)?.afterFingerprint;
      const full = this.safeFullPath(root, snapshot.path);
      if (expected && (!full || this.stateFingerprint(this.readState(full)) !== expected))
        conflictedFiles.push(snapshot.path);
      else selected.push(snapshot);
    }
    const removals = selected
      .filter((item) => this.stateFromSnapshot(item).kind === 'missing')
      .sort((a, b) => this.depth(b.path) - this.depth(a.path));
    const restores = selected
      .filter((item) => this.stateFromSnapshot(item).kind !== 'missing')
      .sort((a, b) => this.depth(a.path) - this.depth(b.path));
    const revertedFiles: string[] = [];
    for (const snapshot of [...removals, ...restores]) {
      if (this.restoreSnapshot(root, snapshot)) revertedFiles.push(snapshot.path);
      else if (!conflictedFiles.includes(snapshot.path)) conflictedFiles.push(snapshot.path);
    }

    this.turns = this.turns.filter((turn) => turn.turnId <= plan.cutoffTurnId);
    this.snapshots = this.snapshots.filter((snapshot) => snapshot.turnId <= plan.cutoffTurnId);
    this.currentTurnId = this.turns.at(-1)?.turnId ?? 0;
    return { deletedMsgs, revertedFiles, conflictedFiles };
  }

  /** Desktop confirmation binds file rollback to the exact snapshot set previewed. */
  desktopRollback(prompts: string[], index: number, commit?: string, files: string[] = []) {
    const labels = prompts.map((text) => (text.split('\n')[0] ?? '').slice(0, 40));
    const offset = labels.length - this.turns.length;
    const aligned =
      offset >= 0 &&
      this.turns.length > 0 &&
      !labels.slice(0, offset).includes(this.turns[0]!.firstLine) &&
      this.turns.every(
        (turn, i) => turn.firstLine === labels[offset + i] && turn.turnId > (this.turns[i - 1]?.turnId ?? 0),
      );
    const keep = aligned ? Math.max(0, index - offset) : 0;
    const plan = this.planRollback(keep, []);
    const token = createHash('sha256')
      .update(JSON.stringify([this.turns, this.snapshots, index, prompts]))
      .digest('hex');
    const eligible = new Set<string>();
    const skipped: string[] = [];
    const root = this.rootDir();
    const latest = new Map<string, string>();
    const unsafe = new Set<string>();
    for (const s of this.snapshots) {
      if (s.turnId <= plan.cutoffTurnId) continue;
      if (
        !s.afterFingerprint ||
        s.contentUnavailable ||
        !['file', 'missing'].includes(s.kind ?? '') ||
        (s.kind === 'file' && typeof s.before !== 'string') ||
        !this.turns.some((t) => t.turnId === s.turnId) ||
        (latest.has(s.path) && latest.get(s.path) !== this.stateFingerprint(this.stateFromSnapshot(s)))
      )
        unsafe.add(s.path);
      latest.set(s.path, s.afterFingerprint ?? '');
    }
    for (const [rel, expected] of latest) {
      const full = this.safeFullPath(root, rel);
      let safe =
        aligned &&
        !!full &&
        !unsafe.has(rel) &&
        !path.isAbsolute(rel) &&
        !/(^|[\\/])(\.git|\.mocode|\.\.)([\\/]|$)/i.test(rel);
      if (safe && full) {
        for (let p = full; path.relative(root, p) !== ''; p = path.dirname(p)) {
          try {
            const stat = lstatSync(p);
            if (stat.isSymbolicLink() || (p === full ? !stat.isFile() : !stat.isDirectory())) safe = false;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') safe = false;
          }
        }
        const state = this.readState(full);
        if ((state.kind === 'missing' && existsSync(full)) || this.stateFingerprint(state) !== expected) safe = false;
      }
      if (safe) eligible.add(rel);
      else skipped.push(rel);
    }
    const paths = [...eligible];
    const reverted: string[] = [];
    if (commit !== undefined) {
      if (commit !== token) throw new Error('Snapshot selection changed');
      // Do not remove parent directories when undoing an individual file.
      for (const s of this.snapshots) if (s.turnId > plan.cutoffTurnId) s.createdParents = [];
      const result = this.applyRollback(plan, [], new Set(files.filter((file) => eligible.has(file))));
      reverted.push(...result.revertedFiles);
      skipped.push(...result.conflictedFiles);
    }
    return { token, paths, skipped, reverted, partial: !aligned || index < offset };
  }

  pruneAfterCompaction(history: ChatMessage[]): void {
    // 只数真实用户轮(排除工具附件合成 user 消息);压缩会整体丢弃旧轮,
    // 保留下来的总是最近的轮次,故 turns 同样从尾部对齐截取。
    const count = history.filter((message) => isRealTurnUserMessage(message)).length;
    this.turns = count >= this.turns.length ? this.turns : this.turns.slice(-count);
    const alive = new Set(this.turns.map((turn) => turn.turnId));
    this.snapshots = this.snapshots.filter((snapshot) => alive.has(snapshot.turnId));
  }

  resetState(): void {
    this.turns = [];
    this.snapshots = [];
    this.turnIdCounter = 0;
    this.currentTurnId = 0;
    this.sequenceCounter = 0;
    this.contentCache = new Map();
  }

  rebuildFromHistory(history: ChatMessage[]): void {
    const rebuilt: Turn[] = [];
    for (const message of history) {
      // 跳过工具附件注入的合成 user 消息,否则 turns 比真实轮次多,
      // /rollback 菜单与 history 切点(planRollback 按 turns[n-1])整体错位。
      if (!isRealTurnUserMessage(message)) continue;
      const first = toText((message as { content?: unknown }).content).split('\n')[0] ?? '';
      rebuilt.push({ turnId: rebuilt.length + 1, firstLine: truncateDisplay(first, 40) });
    }
    this.turns = rebuilt;
    this.snapshots = [];
    this.turnIdCounter = rebuilt.length;
    this.currentTurnId = 0;
    this.sequenceCounter = 0;
  }

  private snapshotsPath(id: string): string {
    const sessionsRoot = this.sessionsDir();
    const current = path.join(sessionsRoot, id, 'snapshots.json');
    if (existsSync(current)) return current;
    return path.join(sessionsRoot, `${id}.snapshots.json`);
  }

  persistSnapshots(id: string): void {
    const sessionsRoot = this.sessionsDir();
    const dir = path.join(sessionsRoot, id);
    const current = path.join(dir, 'snapshots.json');
    const legacy = path.join(sessionsRoot, `${id}.snapshots.json`);
    try {
      if (this.turns.length === 0) {
        if (existsSync(current)) unlinkSync(current);
        if (existsSync(legacy)) unlinkSync(legacy);
        return;
      }
      mkdirSync(dir, { recursive: true });
      writeFileSync(current, JSON.stringify({ version: 2, turns: this.turns, snapshots: this.snapshots }), 'utf8');
      if (existsSync(legacy)) unlinkSync(legacy);
    } catch {
      // 落盘失败不阻断会话；只失去跨重启回滚能力。
    }
  }

  loadSnapshots(id: string): boolean {
    const snapshotFile = this.snapshotsPath(id);
    if (!existsSync(snapshotFile)) return false;
    try {
      const record = JSON.parse(readFileSync(snapshotFile, 'utf8')) as { turns?: Turn[]; snapshots?: Snapshot[] };
      if (!record || !Array.isArray(record.turns) || !Array.isArray(record.snapshots)) return false;
      this.turns = record.turns;
      this.snapshots = record.snapshots;
      this.turnIdCounter = this.turns.reduce((max, turn) => Math.max(max, turn.turnId), 0);
      this.sequenceCounter = this.snapshots.reduce((max, snapshot) => Math.max(max, snapshot.sequence ?? 0), 0);
      this.currentTurnId = 0;
      return true;
    } catch {
      return false;
    }
  }
}
