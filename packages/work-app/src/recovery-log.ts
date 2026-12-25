import { closeSync, createReadStream, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { open, readdir, rm, stat } from 'node:fs/promises';
import * as path from 'node:path';
import { createInterface } from 'node:readline';

import type { WorkAttachment } from './attachment-types.js';
import { changeFilesFrom, completedChangeSnapshot, updateChangeSnapshot, type ChangeSnapshot } from './change-snapshot.js';
import { hasSubAgentProgressLine, isSubAgentProgressLine } from './sub-agent-progress.js';
export type RecoveryAttachment = WorkAttachment;
export interface RecoveryEnvelope {
  type: string;
  event?: string;
  requestId?: string;
  payload?: Record<string, unknown>;
  error?: string;
}
export type RecoveryStreamItem =
  | { kind: 'user'; text: string; attachments?: RecoveryAttachment[] }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; id: string; name: string; args: string; output: string; done: boolean; payload?: Record<string, unknown> }
  | { kind: 'error'; message: string }
  /** 系统提示行（如「上下文已压缩」）：既不是错误也不是模型输出，但必须在会话流里留痕，
   *  否则切走再回来就只剩「百分比莫名掉了一截」。文案不落盘 —— 存结构，渲染层按当前语言生成。 */
  | { kind: 'notice'; notice: StreamNotice }
  /**
   * 这一轮改过的文件（挂在对应那条助手消息的尾部）。
   *
   * 为什么统计要跟着事件走、而不是恢复时现算：`git diff HEAD` 算的是「此刻 vs HEAD」，
   * 对历史轮次会变成累计差异（甚至因后续提交而归零）。所以每轮结束时由主进程算一次、
   * 落进日志 —— 回放看到的 +N/-N 就是那一轮当时的数字。
   */
  | ChangeSnapshot;
/** 结构化系统提示：字段是数据，不是译文（恢复日志会跨语言切换存续）。 */
export type StreamNotice =
  | { type: 'agentReview'; text: string; manual: boolean }
  | { type: 'contextCompacted'; beforeTokens?: number; afterTokens?: number; windowTokens?: number; manual?: boolean; summarized?: boolean };
export interface RecoverySnapshot {
  items: RecoveryStreamItem[];
  usagePercent: number | null;
  contextUsage: Record<string, unknown> | null;
  startedAt: number | null;
  pendingApproval: Record<string, unknown> | null;
  /**
   * 本会话最后一次「下一步」候选。
   *
   * 只留最后一条：投的是一条推荐，不是历史（每轮都会被新的覆盖，新一轮开跑即作废）。
   * 不进 `items`，因为它不是转录内容，而是挂在那一轮助手消息尾部的附属块。
   */
  suggestions?: { items: { text: string; label: string }[]; tier: string } | null;
  /** 由主进程按任务记录补充：仅进程仍活着时才为 true。 */
  running?: boolean;
  /** 上次进程退出时仍在运行；恢复现场但不自动重跑。 */
  interrupted?: boolean;
}

type LogEntry =
  | { seq: number; at: string; type: 'user'; text: string; attachments?: RecoveryAttachment[] }
  | { seq: number; at: string; type: 'event'; event: RecoveryEnvelope }
  | { seq: number; at: string; type: 'truncate'; userIndex: number }
  | { seq: number; at: string; type: 'regenerate'; userIndex: number }
  /**
   * 撤回一条还没执行过的用户消息（Tab 排到下一轮又点了撤回）。
   *
   * 只摘掉这一条，不用 truncate：那条排在队尾，后面还有别的排队消息时截断会把它们一起砍掉。
   */
  | { seq: number; at: string; type: 'dropUser'; userIndex: number };

/** 写入口的入参：seq 与 at 由 writer 自己分配，调用方不该也不能指定。 */
type LogEntryInput = LogEntry extends infer Entry
  ? Entry extends LogEntry ? Omit<Entry, 'seq' | 'at'> : never
  : never;

export interface RecoveryLog {
  user(text: string, attachments?: RecoveryAttachment[]): void;
  event(envelope: RecoveryEnvelope): void;
  truncate(userIndex: number): void;
  regenerate(userIndex: number): void;
  /** 撤回：只摘掉这一条用户消息，不影响它后面还排着的那些。 */
  dropUser(userIndex: number): void;
  /** 关掉常开的追加句柄（先 flush 攒下的文本）。删除任务 / 退出应用时调用。 */
  close(): void;
}

/** 任务 id 只能定位到恢复目录的直接子文件，不能借 IPC 参数逃逸出 userData。 */
function recoveryFile(root: string, taskId: string): string {
  const dir = path.resolve(root, 'task-recovery');
  const file = path.resolve(dir, `${taskId}.jsonl`);
  if (path.dirname(file) !== dir) throw new Error('Invalid task id for recovery log');
  return file;
}

/**
 * 每个恢复日志文件一个常开的追加 fd（绝对路径 → fd）。
 *
 * 为什么不再每条 `writeFileSync(flag:'a')`：那是 open→write→close 三次系统调用，实测
 * 2000 条要 329ms，而常开 fd + writeSync 只要 18ms。上下文流式输出期间主进程每秒要写几十条，
 * 这份同步开销全部压在主线程上 —— 表现就是「agent 跑着的时候点哪都顿一下」。
 * 写入仍然同步：进程崩溃最多丢尾部，与原来的 flag:'a' 同语义。
 */
const appendHandles = new Map<string, number>();

function closeAppendHandle(file: string): void {
  const fd = appendHandles.get(file);
  if (fd === undefined) return;
  appendHandles.delete(file);
  try { closeSync(fd); } catch { /* 关闭失败无需处理 */ }
}

/** 取（必要时打开）追加句柄。目录先行创建，第一次写日志时才落目录。 */
function appendHandle(file: string, dir: string): number {
  const existing = appendHandles.get(file);
  if (existing !== undefined) return existing;
  mkdirSync(dir, { recursive: true });
  const fd = openSync(file, 'a');
  appendHandles.set(file, fd);
  return fd;
}

/** 退出前统一收口：不留在 Windows 上占着句柄的文件。 */
export function closeAllRecoveryLogs(): void {
  for (const file of [...appendHandles.keys()]) closeAppendHandle(file);
}

/**
 * 落盘前裁掉事件里的超长文本。
 *
 * 为什么必须在写端裁：真机上的一份恢复日志被 tool_completed / tool_output 撑到 **571MB**
 * （12528 行、平均 47KB/行），而界面展示工具输出本来就封顶 6000 字符（见 renderer 的
 * output.slice(0, 6000)）、工具视图也只画 200 行。存下来的几百 KB 对用户没有任何价值，
 * 却让「点开会话」变成秒级卡顿 —— 这是恢复日志体量的真正主因。
 */
const MAX_LOGGED_FIELD_CHARS = 8_000;
const TRUNCATED_MARKER = '\n…[truncated in recovery log]';

function capField(value: unknown): unknown {
  if (typeof value !== 'string' || value.length <= MAX_LOGGED_FIELD_CHARS) return value;
  return `${value.slice(0, MAX_LOGGED_FIELD_CHARS)}${TRUNCATED_MARKER}`;
}

/** 把一条事件里可能巨大的字段裁到上限（只影响落盘副本，不碰内存里的会话）。 */
function capEntry(entry: LogEntryInput): LogEntryInput {
  if (entry.type !== 'event') return entry;
  const payload = entry.event.payload;
  if (!payload || typeof payload !== 'object') return entry;
  let changed = false;
  const next: Record<string, unknown> = { ...payload };
  for (const key of ['output', 'arguments', 'chunk', 'preWriteOld', 'text']) {
    const capped = capField(next[key]);
    if (capped !== next[key]) { next[key] = capped; changed = true; }
  }
  return changed ? { ...entry, event: { ...entry.event, payload: next } } : entry;
}

/**
 * 超大日志的读取预算。
 *
 * 571MB 的日志就算流式读也要 8 秒，而它发生在点会话那一瞬间 —— 主进程虽然不再被同步 IO 钉死，
 * 用户仍然要等一次完整的全量解析。超过这个体积就只读**尾部**（最近的内容），把打开耗时压到
 * 1 秒级；头部那些几周前的工具输出对「恢复现场」没有意义。
 */
const FULL_READ_MAX_BYTES = 48 * 1024 * 1024;

/** userData 下的私有恢复日志；任务 id 来自主进程 randomUUID，不采用 renderer 传入的路径。 */
export function recoveryLog(root: string, taskId: string): RecoveryLog {
  let file: string;
  try { file = recoveryFile(root, taskId); } catch {
    return { user: () => {}, event: () => {}, truncate: () => {}, regenerate: () => {}, dropUser: () => {}, close: () => {} };
  }
  const dir = path.dirname(file);
  let seq = 0;
  let initialized = false;
  let needsSeparator = false;
  /**
   * 恢复 seq 与「尾行是否完整」。
   *
   * ⚠️ 这里**不能**readFileSync 整份文件：真机上有 107MB 的恢复日志，一次同步读 = 235ms
   * 锁死 Electron 主线程，而这发生在任务的**第一次写日志**时（也就是点开会话后的第一秒）——
   * 看起来就是「点了会话之后整界面顿一下」。日志是 append-only，最后一个完整行的 seq 就是最大值，
   * 所以只读尾部一小段即可。
   */
  const TAIL_BYTES = 64 * 1024;
  /**
   * 从文件尾部往前找最大 seq。
   *
   * ⚠ 窗口必须能扩张：一次 tool_completed 的大输出可能自身就超过 64KB，此时尾窗里
   * **一行完整的记录都切不出来**，seq 会停在 0 —— 之后新写的 seq 1、2… 会被
   * parseRecovery 的「seq <= 已见最大 seq」判成陈旧而**静默丢弃**（会话看起来卡死不动）。
   * 所以窗口里一条 seq 都没解析出来时就翻倍往前读，直到拿到值或读完整个文件。
   * 常态走第一次（64KB 足够覆盖普通记录），异常才付更多 IO，最坏也只是退回原来的整份读。
   */
  const initialize = (): void => {
    if (initialized) return;
    initialized = true;
    let fd = -1;
    try {
      fd = openSync(file, 'r');
      const size = fstatSync(fd).size;
      let length = Math.min(size, TAIL_BYTES);
      for (;;) {
        const start = size - length;
        const buffer = Buffer.allocUnsafe(length);
        readSync(fd, buffer, 0, length, start);
        const tail = buffer.toString('utf8');
        needsSeparator = size > 0 && !tail.endsWith('\n');
        // 从中间截断时第一行可能是半截 —— 只有在 start > 0（确实从中间开始）时才丢它。
        const lines = tail.split('\n');
        if (start > 0) lines.shift();
        let found = false;
        for (const line of lines) {
          if (!line.trim()) continue;
          let value = NaN;
          try { value = Number((JSON.parse(line) as { seq?: unknown }).seq); } catch { /* 坏行只影响它自己 */ }
          if (Number.isFinite(value)) { seq = Math.max(seq, value); found = true; }
        }
        if (found || start === 0) break;
        length = Math.min(size, length * 4);
      }
    } catch { /* 文件不存在 / 读失败：首个事件会创建它，seq 保持 0 */ }
    finally { if (fd >= 0) try { closeSync(fd); } catch { /* 关闭失败无需处理 */ } }
  };
  /**
   * live_usage 的去重闸：它只是「上下文用量」的流式进度，同一轮里每秒可来上百条
   * （实测一条 107MB 的恢复日志里 25 万行 / 101MB 全是它，占 95%）。
   * 只保留**百分比真的变了**的那几条 —— 恢复时百分比从最后一条 live_usage 或
   * run_completed 的快照读回，中间过程值没有任何用途。
   */
  let lastLivePercent: number | null = null;
  const isRedundantLiveUsage = (entry: LogEntryInput): boolean => {
    if (entry.type !== 'event' || entry.event.event !== 'live_usage') return false;
    const usage = entry.event.payload?.contextUsage;
    const percent = usage && typeof usage === 'object' ? Number((usage as { percent?: unknown }).percent) : NaN;
    if (!Number.isFinite(percent)) return false;
    const changed = lastLivePercent === null || Math.round(percent) !== lastLivePercent;
    lastLivePercent = Math.round(percent);
    return !changed;
  };
  /** 真正落盘一条 JSONL；seq 与分隔符在这里统一分配。 */
  const writeLine = (entry: LogEntryInput): void => {
    initialize();
    const line = `${needsSeparator ? '\n' : ''}${JSON.stringify({ ...entry, seq: ++seq, at: new Date().toISOString() })}\n`;
    needsSeparator = false;
    try {
      writeSync(appendHandle(file, dir), line);
    } catch {
      // 句柄失效（被外部截断 / 被回收）就丢掉它，退回一次性写，保证这一条不丢。
      closeAppendHandle(file);
      writeFileSync(file, line, { encoding: 'utf8', flag: 'a' });
    }
  };
  const append = (entry: LogEntryInput): void => {
    try {
      if (isRedundantLiveUsage(entry)) return;
      writeLine(capEntry(entry));
    } catch {
      // 日志失败不能中止 agent；主会话的轮末保存仍然保留。
    }
  };
  /**
   * 每条事件立刻落盘，**不做时间窗合并**。
   *
   * 试过把 text_delta 攒 200ms 再写，收益很小（常开的 fd 已经让单条 writeSync 只有几微秒，
   * 2000 条约 18ms），代价却很实：写完之后同一拍里 `readRecovery` 读不到最后那段文字，
   * 回滚 / 重生成 / 崩溃现场都依赖「写完即可读」。真正的开销在 open/close 与整份重读，
   * 那两处已经分别改成常开 fd 与流式读。
   */
  return {
    user: (text, attachments) => append({ type: 'user', text, ...(attachments?.length ? { attachments } : {}) }),
    event: (event) => append({ type: 'event', event }),
    truncate: (userIndex) => append({ type: 'truncate', userIndex }),
    regenerate: (userIndex) => append({ type: 'regenerate', userIndex }),
    dropUser: (userIndex) => append({ type: 'dropUser', userIndex }),
    close: () => closeAppendHandle(file),
  };
}

export function deleteRecoveryLog(root: string, taskId: string): void {
  try {
    const file = recoveryFile(root, taskId);
    // Windows 上占着句柄的文件删不掉（EBUSY）：先收口再删。
    closeAppendHandle(file);
    rmSync(file, { force: true });
  } catch { /* 删除任务不应被恢复日志清理失败阻断 */ }
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function validUserIndex(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 0;
}

/** 从用户消息序号定位对应的 user 事件；找不到目标时绝不清空日志。 */
function cutAtUser(entries: LogEntry[], userIndex: number, keepUser: boolean): LogEntry[] | null {
  let seen = -1;
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i]!.type !== 'user') continue;
    seen += 1;
    if (seen === userIndex) return entries.slice(0, i + (keepUser ? 1 : 0));
  }
  return null;
}

/** 第 userIndex 条 user 记录在数组里的位置；越界返回 -1（撤回目标不存在时什么都不做）。 */
function userEntryAt(entries: LogEntry[], userIndex: number): number {
  let seen = -1;
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i]!.type !== 'user') continue;
    seen += 1;
    if (seen === userIndex) return i;
  }
  return -1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** JSONL 可能来自崩溃尾部，也可能是旧版本/损坏内容；只接受本模块认识的完整记录。 */
function validEntry(value: unknown): value is LogEntry {
  if (!isRecord(value) || !Number.isInteger(value.seq) || Number(value.seq) <= 0 || typeof value.at !== 'string') return false;
  if (value.type === 'user') {
    return typeof value.text === 'string' && (value.attachments === undefined || Array.isArray(value.attachments)
      && value.attachments.every((item) => isRecord(item) && typeof item.name === 'string'
        && ((typeof item.dataUrl === 'string' && item.text === undefined)
          || (typeof item.text === 'string' && item.text.length <= 100_000 && item.dataUrl === undefined))));
  }
  if (value.type === 'truncate' || value.type === 'regenerate' || value.type === 'dropUser') return validUserIndex(value.userIndex);
  if (value.type !== 'event' || !isRecord(value.event) || typeof value.event.type !== 'string') return false;
  if (value.event.event !== undefined && typeof value.event.event !== 'string') return false;
  if (value.event.payload !== undefined && !isRecord(value.event.payload)) return false;
  return value.event.error === undefined || typeof value.event.error === 'string';
}

/**
 * live_usage 行的固定前缀（本模块 writer 的键序：先 `{type,event}`，再追加 seq/at）。
 *
 * 为什么按前缀短路：live_usage 只是「上下文用量」的流式进度，在真实用户的一份日志里占到
 * 95%（25 万行 / 101MB）。恢复时中间过程值毫无用途，却要逐行 JSON.parse —— 这正是
 * 打开会话让主进程卡 300ms 的主因。命中前缀就整行跳过，不解析。
 * 前缀必须写全（含 payload 之前的那一段），否则一段普通文本里恰好出现 live_usage 字样
 * 的内容也会被误丢。
 */
const LIVE_USAGE_LINE_PREFIX = '{"type":"event","event":{"type":"event","event":"live_usage"';

/**
 * 判断一行是不是 live_usage 事件。
 *
 * 快路：命中 writer 的固定键序前缀，直接返回 —— 真实日志里 95% 的行都走这条。
 * 慢路：键序被改过 / 旧版本写下的行（`seq`、`at` 在前）。只对**含 live_usage 字样**的行
 * 做一次 JSON.parse 确认，既不逐行解析 25 万行，也不会把正文里恰好出现这个词的对话误删。
 */
function isLiveUsageLine(line: string): boolean {
  if (line.startsWith(LIVE_USAGE_LINE_PREFIX)) return true;
  if (!line.includes('"live_usage"')) return false;
  try {
    const entry = JSON.parse(line) as { type?: unknown; event?: { event?: unknown } };
    return entry.type === 'event' && entry.event?.event === 'live_usage';
  } catch {
    // 崩溃留下的半行：既不是 live_usage，也不该被当成 live_usage 丢掉。
    return false;
  }
}

/**
 * 剥掉工具项 payload 里与顶层字段重复的三个键：`arguments` / `output` / `chunk`。
 *
 * `payload` 是整个事件的原始 payload 拷贝，而 `arguments`/`output` 已经提到了
 * `RecoveryStreamItem` 的顶层（args/output）—— 实测真实会话 905/910 个工具项两处内容
 * 逐字相同，占一份 6.54MB 快照的 47%（3.1MB）。这份重复要 stringify、过 IPC、再 parse
 * 一遍，全部发生在点会话那一瞬间。
 *
 * 安全性：渲染层回放时显式传 `arguments: item.args, output: item.output`（覆盖顺序不依赖
 * payload），`chunk` 只在实时 tool_output 事件里用、不走快照。其余只有 payload 才有的
 * 结构化字段（status / code / changedFiles / editStartLine / preWriteOld / multiHunks…）全部保留。
 */
function stripRedundantToolPayload(payload: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!payload) return payload;
  if (payload.arguments === undefined && payload.output === undefined && payload.chunk === undefined) return payload;
  const trimmed = { ...payload };
  delete trimmed.arguments;
  delete trimmed.output;
  delete trimmed.chunk;
  return trimmed;
}

/**
 * 逐行解析恢复日志时的累积状态。
 *
 * 入参是**逐行**而非整份字符串：真机上有 571MB 的恢复日志，一次性 `readFile(utf8)`
 * 会直接抛 `ERR_STRING_TOO_LONG`（上限约 512MB），被 catch 吞成 null —— 会话打开后一片空白，
 * 而且启动时的瘦身也读不出来，永远修不掉。逐行喂进来，峰值内存只跟「保留的条目」成正比。
 */
interface RecoveryScan {
  entries: LogEntry[];
  lastLiveUsageLine: string | null;
}

/** 单行归约：跳过 live_usage（只留最后一条）与损坏行，seq 必须严格递增。 */
function makeScanner(): { scan: (line: string) => void; done: () => RecoveryScan } {
  const entries: LogEntry[] = [];
  let lastSeq = 0;
  // 跳过 live_usage 后仍要能还原上下文用量：记下最后一条原始行，仅在没有任何
  // run_completed 快照时兜底解析它（崩溃/被中止的那一轮只有这里有值）。
  let lastLiveUsageLine: string | null = null;
  const scan = (line: string): void => {
    if (!line.trim()) return;
    if (isLiveUsageLine(line)) { lastLiveUsageLine = line; return; }
    try {
      const entry: unknown = JSON.parse(line);
      if (!validEntry(entry) || entry.seq <= lastSeq) return;
      entries.push(entry); lastSeq = entry.seq;
    } catch {
      // 只忽略损坏行；已成功落盘的前序输出仍可恢复。
    }
  };
  return { scan, done: () => ({ entries, lastLiveUsageLine }) };
}

/** 纯函数：扫描结果 → 现场快照；running 表示主进程确认 host 仍活着（由调用方判断）。 */
function buildSnapshot({ entries, lastLiveUsageLine }: RecoveryScan, running: boolean): RecoverySnapshot | null {
  let effective: LogEntry[] = [];
  for (const entry of entries) {
    if (entry.type === 'truncate' || entry.type === 'regenerate') {
      const cut = cutAtUser(effective, entry.userIndex, entry.type === 'regenerate');
      // 直接赋值而不是 `splice(0, len, ...cut)`：展开传参的实参个数上限约 125k，
      // 超过就 RangeError: Maximum call stack size exceeded —— 长会话的日志（实测 25 万条）
      // 只要有一次回滚就会在打开时抛异常，work:select-task 整条 IPC reject，界面表现为「点了没反应」。
      if (cut) effective = cut;
    } else if (entry.type === 'dropUser') {
      // 撤回：只摘掉这一条，后面排队的消息照留（截断会把它们一起砍掉）。
      const at = userEntryAt(effective, entry.userIndex);
      if (at >= 0) effective.splice(at, 1);
    } else effective.push(entry);
  }
  if (!effective.some((entry) => entry.type === 'user' || entry.type === 'event' && ['text_delta', 'tool_started', 'tool_output', 'tool_completed'].includes(entry.event.event ?? ''))) return null;
  const items: RecoveryStreamItem[] = [];
  let usagePercent: number | null = null;
  let contextUsage: Record<string, unknown> | null = null;
  let startedAt: number | null = null;
  let pendingApproval: Record<string, unknown> | null = null;
  let runOpen = false;
  let interrupted = false;
  let legacyChangesPending = false;
  let suggestions: RecoverySnapshot['suggestions'] = null;
  const settleOpenTools = (): void => {
    for (const item of items) {
      if (item.kind !== 'tool' || item.done) continue;
      item.done = true;
      item.payload = { ...item.payload, status: 'aborted' };
    }
  };
  const event = (envelope: RecoveryEnvelope, at: string): void => {
    const payload = envelope.payload ?? {};
    if (envelope.type === 'error') {
      const message = envelope.error?.trim();
      if (message) items.push({ kind: 'error', message });
      runOpen = false;
      pendingApproval = null;
      settleOpenTools();
      return;
    }
    switch (envelope.event) {
      case 'run_started': {
        legacyChangesPending = false;
        const timestamp = Date.parse(at);
        startedAt = Number.isFinite(timestamp) ? timestamp : null;
        // 新一轮已开始：旧中断只属于上一轮，未完成工具永久定格为中止。
        settleOpenTools();
        pendingApproval = null;
        interrupted = false;
        runOpen = true;
        // 新一轮开跑 = 上一轮的推荐已作废（与渲染层 run_started 同一口径），
        // 本轮若没有再产出候选，恢复后也不该把上一轮的挂回去。
        suggestions = null;
        break;
      }
      case 'text_delta': {
        const text = String(payload.text ?? '');
        const last = items[items.length - 1];
        if (last?.kind === 'text') last.text += text;
        else items.push({ kind: 'text', text });
        break;
      }
      case 'approval_requested':
        pendingApproval = payload;
        break;
      case 'tool_started':
      case 'tool_completed': {
        pendingApproval = null;
        const done = envelope.event === 'tool_completed';
        const id = payload.id == null ? '' : String(payload.id);
        const args = textOf(payload.arguments).trim();
        const output = textOf(payload.output).trim();
        const existing = id ? [...items].reverse().find((item) => item.kind === 'tool' && item.id === id) : undefined;
        if (existing?.kind === 'tool') {
          existing.done = done;
          if (output) {
            // 子 agent 的进度行（tool_output 累积）不能被最终结论盖掉：`▸` 行是「它做过什么」，
            // `[sub-tool]{…}` 机器行还带每次内部调用的入参与输出——丢了就再也展开不出来。
            const progress = existing.output.split('\n').filter(isSubAgentProgressLine).join('\n');
            existing.output = progress && !hasSubAgentProgressLine(output) ? `${output}\n${progress}` : output;
          }
          if (args) existing.args = args;
          existing.payload = { ...existing.payload, ...payload };
        } else items.push({ kind: 'tool', id, name: String(payload.name ?? 'tool'), args, output, done, payload });
        break;
      }
      case 'tool_output': {
        const id = payload.id == null ? '' : String(payload.id);
        const chunk = String(payload.chunk ?? '');
        const existing = id ? [...items].reverse().find((item) => item.kind === 'tool' && item.id === id) : undefined;
        if (existing?.kind === 'tool') existing.output += chunk;
        else items.push({ kind: 'tool', id, name: String(payload.name ?? 'tool'), args: '', output: chunk, done: false, payload });
        break;
      }
      case 'live_usage':
        if (isRecord(payload.contextUsage)) {
          contextUsage = payload.contextUsage;
          if (typeof payload.contextUsage.percent === 'number') usagePercent = payload.contextUsage.percent;
        }
        break;
      case 'context_compacted':
        // 压缩是这轮对话里发生过的事实：恢复现场时和实时一样，在会话流里留一条系统行。
        if (isRecord(payload.contextUsage)) {
          contextUsage = payload.contextUsage;
          if (typeof payload.contextUsage.percent === 'number') usagePercent = payload.contextUsage.percent;
        }
        items.push({
          kind: 'notice',
          notice: {
            type: 'contextCompacted',
            ...(typeof payload.beforeTokens === 'number' ? { beforeTokens: payload.beforeTokens } : {}),
            ...(typeof payload.afterTokens === 'number' ? { afterTokens: payload.afterTokens } : {}),
            ...(typeof payload.contextWindow === 'number' ? { windowTokens: payload.contextWindow } : {}),
            ...(payload.manual === true ? { manual: true } : {}),
            ...(payload.summarized === true ? { summarized: true } : {}),
          },
        });
        break;
      case 'run_completed': {
        if (isRecord(payload.contextUsage)) {
          contextUsage = payload.contextUsage;
          if (typeof payload.contextUsage.percent === 'number') usagePercent = payload.contextUsage.percent;
        }
        runOpen = false;
        pendingApproval = null;
        const snapshot = completedChangeSnapshot(payload);
        if (snapshot) items.push(snapshot);
        legacyChangesPending = !snapshot && typeof payload.changeSnapshotId !== 'string';
        break;
      }
      case 'suggestions': {
        if (runOpen) break;
        // A 档先到、LLM 档后到覆盖同一条：只留最后一份，不按轮累积 ——
        // 它是「这一轮刚答完可以接着问什么」，历史轮次的那份早被新一轮开跑作废了。
        const list = Array.isArray(payload.items) ? payload.items : [];
        const parsed = list.flatMap((item) => {
          if (!isRecord(item) || typeof item.text !== 'string' || !item.text.trim()) return [];
          const label = typeof item.label === 'string' && item.label.trim() ? item.label : item.text;
          return [{ text: item.text, label }];
        });
        suggestions = parsed.length ? { items: parsed, tier: typeof payload.tier === 'string' ? payload.tier : 'rules' } : null;
        break;
      }
      case 'run_changed_files': {
        const files = changeFilesFrom(payload.files);
        if (typeof payload.changeSnapshotId === 'string') {
          updateChangeSnapshot(items, payload.changeSnapshotId, files);
        } else if (legacyChangesPending && files.length) {
          items.push({ kind: 'changes', files });
          legacyChangesPending = false;
        }
        break;
      }
      case 'run_failed':
        items.push({ kind: 'error', message: String(payload.message ?? 'Agent run failed') });
        runOpen = false;
        pendingApproval = null;
        break;
      case 'run_aborted':
        runOpen = false;
        pendingApproval = null;
        interrupted = false;
        settleOpenTools();
        break;
      case 'host_exit':
        interrupted ||= runOpen;
        runOpen = false;
        pendingApproval = null;
        settleOpenTools();
        break;
    }
  };
  for (const entry of effective) {
    if (entry.type === 'user') {
      legacyChangesPending = false;
      items.push({ kind: 'user', text: entry.text, ...(entry.attachments?.length ? { attachments: entry.attachments } : {}) });
    }
    else if (entry.type === 'event') event(entry.event, entry.at);
  }
  // 上面整段跳过了 live_usage 行；若这一轮没有走到 run_completed（崩溃 / 被中止），
  // 上下文百分比的最后一次值只能从被跳过的那条里捞。只解析一条，成本可忽略。
  if (contextUsage === null && lastLiveUsageLine) {
    try {
      const skipped = JSON.parse(lastLiveUsageLine) as { event?: RecoveryEnvelope };
      const snapshot = skipped.event?.payload?.contextUsage;
      if (isRecord(snapshot)) {
        contextUsage = snapshot;
        if (typeof snapshot.percent === 'number') usagePercent = snapshot.percent;
      }
    } catch { /* 坏行就当没有快照，界面上显示 -- */ }
  }
  // 主进程才知道 host 是否仍活着。活动任务保留执行态；终态或崩溃只定格未完成调用，绝不重跑。
  if (!running) {
    pendingApproval = null;
    settleOpenTools();
  }
  for (const item of items) {
    if (item.kind === 'tool') item.payload = stripRedundantToolPayload(item.payload);
  }
  return { items, usagePercent, contextUsage, startedAt, pendingApproval, suggestions, interrupted: interrupted || runOpen };
}

/**
 * 逐行读一个 JSONL 文件（流式，不把整份文件拼成一个字符串）。
 *
 * 主进程与测试共用这一条：以前同步版是 `readFileSync(...).split('\n')`，在 512MB 以上直接抛
 * `ERR_STRING_TOO_LONG`；异步版同病（`readFile(utf8)` 也要先凑出完整字符串）。流式读把
 * 峰值内存压到「一行」，解析再逐行做，超大日志才能被读出来、也才能被瘦身。
 */
async function* readLines(file: string, start = 0): AsyncGenerator<string> {
  const stream = createReadStream(file, { encoding: 'utf8', ...(start > 0 ? { start } : {}) });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of reader) yield line;
  } finally {
    reader.close();
    stream.destroy();
  }
}

/**
 * 把「文件大小 → 起始字节」算成一次尾读的起点，并对齐到行首。
 *
 * 只用于超过 FULL_READ_MAX_BYTES 的超大日志：571MB 全量解析实测 8 秒，而这发生在点会话的
 * 那一瞬间。读尾部能保住「最近发生了什么」，代价是早期轮次不参与回放 —— 那些内容在
 * `.mocode/sessions` 的会话文件里仍然完整，正文回放走的是它、不是恢复日志。
 */
async function tailStart(file: string, size: number): Promise<number> {
  const budget = Math.min(size, FULL_READ_MAX_BYTES);
  const start = size - budget;
  if (start <= 0) return 0;
  // 从任意字节切进去可能落在某一行的中间：读出第一行剩余部分并丢掉，从下一个换行后开始。
  const handle = await open(file, 'r');
  try {
    const probe = Buffer.allocUnsafe(64 * 1024);
    const { bytesRead } = await handle.read(probe, 0, probe.length, start);
    const newline = probe.subarray(0, bytesRead).indexOf(0x0a);
    return newline >= 0 ? start + newline + 1 : size;
  } finally {
    await handle.close();
  }
}

/**
 * 同步读（测试 / 无事件循环压力的小路径）。
 *
 * 主进程**不要**用这个：它会在 Electron 主线程上同步读完整个 JSONL（实测 32MB 日志 = 240ms），
 * 这期间所有 IPC（点击、输入、切会话）全部排队 —— 那正是「agent 跑着的时候点哪都卡」的一半原因。
 * 超大文件在这里返回 null（同步路径没有流式版本，读不动就不该假装读到半份）。
 */
export function readRecovery(root: string, taskId: string, running = false): RecoverySnapshot | null {
  let source: string;
  try { source = readFileSync(recoveryFile(root, taskId), 'utf8'); } catch { return null; }
  const scanner = makeScanner();
  for (const line of source.split('\n')) scanner.scan(line);
  return buildSnapshot(scanner.done(), running);
}

/** 异步读：IO 交给 libuv 线程池，逐行解析，主线程不被落盘日志卡住。主进程走这个。 */
// 手机从尾部按用户轮次向前读。before 为上一页首行字节位置，不受后续追加影响。
export async function mobileRecoveryPage(root: string, taskId: string, running: boolean, before = 0) {
  const file = recoveryFile(root, taskId);
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const { size } = await handle.stat();
    const end = before || size;
    if (end > size || end <= 0) return null;
    const floor = Math.max(0, end - FULL_READ_MAX_BYTES);
    let pos = end;
    const pageSize = before ? 4 : 5;
    let turns = pageSize;
    let start = floor;
    const chunks: Buffer[] = [];
    let carry = Buffer.alloc(0);
    outer: while (pos > floor) {
      const block = Buffer.allocUnsafe(Math.min(pos - floor, 65536));
      pos -= block.length;
      if ((await handle.read(block, 0, block.length, pos)).bytesRead !== block.length) return null;
      chunks.push(block);
      // 只拼跨块行，定位到完整行首后才解码。
      const lines = carry.length ? Buffer.concat([block, carry]) : block;
      let right = lines.length;
      while (right > 0) {
        const left = lines.lastIndexOf(10, right - 1) + 1;
        if (!left && pos > 0) break;
        const text = lines.toString('utf8', left, right);
        right = left - 1;
        if (!/"type"\s*:\s*"(user|truncate|regenerate|dropUser)"/.test(text)) continue;
        let entry: unknown;
        try { entry = JSON.parse(text); } catch { continue; }
        if (!validEntry(entry) || entry.type === 'event') continue;
        // 编辑依赖全局用户序号，改走完整归约再按条目分页。
        if (entry.type !== 'user') { turns = Infinity; continue; }
        if (--turns === 0) { start = pos + left; break outer; }
      }
      carry = lines.subarray(0, Math.max(0, right));
    }
    if (start === floor && floor > 0) start = floor + chunks[chunks.length - 1].indexOf(10) + 1;
    const scanner = makeScanner();
    const bytes = Buffer.concat(chunks.reverse());
    for (const line of bytes.toString('utf8', start - pos).split('\n')) scanner.scan(line);
    const recovery = buildSnapshot(scanner.done(), running);
    if (!recovery) return null;
    if (!before && turns === Infinity) {
      let split = recovery.items.length;
      let remaining = pageSize;
      while (split > 0 && remaining > 0) {
        if (recovery.items[--split].kind === 'user') remaining--;
      }
      if (split > 0) return { recovery: { ...recovery, items: recovery.items.slice(split) }, before: -split };
    }
    return { recovery, before: turns === 0 ? start : 0 };
  } finally { await handle.close(); }
}

export async function readRecoveryAsync(root: string, taskId: string, running = false): Promise<RecoverySnapshot | null> {
  let file: string;
  try { file = recoveryFile(root, taskId); } catch { return null; }
  const scanner = makeScanner();
  try {
    let size = 0;
    try { size = (await stat(file)).size; } catch { return null; }
    const start = size > FULL_READ_MAX_BYTES ? await tailStart(file, size) : 0;
    for await (const line of readLines(file, start)) scanner.scan(line);
  } catch {
    return null;
  }
  return buildSnapshot(scanner.done(), running);
}

/** 超过这个体积的恢复日志才值得重写一次（小文件重写的 IO 比省下的解析更贵）。 */
const COMPACT_THRESHOLD_BYTES = 2 * 1024 * 1024;

/**
 * 单行瘦身：能被解析成事件的行，把超长字段裁到 MAX_LOGGED_FIELD_CHARS。
 *
 * 只处理 `type:event` 行：user / truncate / regenerate 行本来就小，且改它们会碰到
 * validEntry 的字段校验。解析失败（崩溃尾行）原样返回，宁可不瘦也不能弄丢一条记录。
 * 裁的字段与写端 capEntry 完全一致 —— 两处共用同一个常量，避免历史文件和新增文件不同口径。
 */
function shrinkLine(line: string): string {
  if (!line.includes('"type":"event"')) return line;
  let entry: LogEntry;
  try { entry = JSON.parse(line) as LogEntry; } catch { return line; }
  if (!validEntry(entry)) return line;
  const capped = capEntry(entry as unknown as Parameters<typeof capEntry>[0]);
  if (capped === (entry as unknown as Parameters<typeof capEntry>[0])) return line;
  try { return JSON.stringify(capped); } catch { return line; }
}

/**
 * 把历史上写臃肿的恢复日志就地瘦身：只丢掉 live_usage 行，仅保留**最后一条**。
 *
 * 语义安全性：live_usage 不承载任何对话内容，恢复时它的唯一用途是「崩溃那一轮的
 * 上下文百分比」（run_completed / compact_done 各自带快照），所以留最后一条即可。
 * 其余行（user / text_delta / tool_* / truncate / regenerate / 终态事件）全部原样保留，
 * 顺序不变 —— 回滚、重生成、崩溃现场都不受影响。
 *
 * 为什么要做：真机上一份日志被 25 万条 live_usage 撑到 107MB（占 95%），每次点会话
 * 都要同步读它；不清理的话，writer 端的节流只能防未来、救不了已经写坏的文件。
 */
export async function compactRecoveryLog(root: string, taskId: string): Promise<boolean> {
  let file: string;
  try { file = recoveryFile(root, taskId); } catch { return false; }
  let size = 0;
  try { size = (await stat(file)).size; } catch { return false; }
  if (size < COMPACT_THRESHOLD_BYTES) return false;
  const tmp = `${file}.compact-tmp`;
  let out: Awaited<ReturnType<typeof open>> | null = null;
  let liveCount = 0;
  let shrank = 0;
  /** 待写入的「最后一条 live_usage」—— 它出现位置之后还有别的行就得先写掉它。 */
  let pendingLive = '';
  try {
    // 流式拷贝：真机上那份 571MB 的日志用 `readFile(utf8)` 会直接抛 ERR_STRING_TOO_LONG，
    // 于是瘦身永远返回 false、文件永远读不出来。逐行读写把内存压到一行，大文件才能修好。
    out = await open(tmp, 'w');
    for await (const line of readLines(file)) {
      if (!line) continue;
      if (isLiveUsageLine(line)) { liveCount += 1; pendingLive = line; continue; }
      // 保留下来的那条必须待在**它原来的位置**：恢复时它的作用只是「没有 run_completed
      // 快照时兵底取上下文百分比」，顺序不影响结果，但保持原位让「瘦身不改其它内容」
      // 这条不变量（含测试断言）继续成立。
      if (pendingLive) { await out.write(`${pendingLive}\n`); pendingLive = ''; }
      const shrunk = shrinkLine(line);
      if (shrunk.length !== line.length) shrank += line.length - shrunk.length;
      await out.write(`${shrunk}\n`);
    }
    // 两种瘦身都问一遍：live_usage 冗余行（老版本的主问题）、超长工具输出（现在的主问题）。
    // 571MB 那份日志里没有 live_usage，全是几十 KB 的 tool_completed/tool_output —— 只清
    // live_usage 的话它会永远瘦不下来，也就永远读不出来。
    if (liveCount <= 1 && shrank === 0) {
      await out.close();
      out = null;
      await rm(tmp, { force: true });
      return false;
    }
    // 前面每条都在下一个非 live_usage 行到来时写掉了；到这里还留一条，说明它是文件末尾那条。
    if (pendingLive) await out.write(`${pendingLive}\n`);
    await out.close();
    out = null;
    renameSync(tmp, file);
    return true;
  } catch {
    try { await out?.close(); } catch { /* 已在 catch 里，关闭失败不再处理 */ }
    try { await rm(tmp, { force: true }); } catch { /* 临时文件清不掉不影响原文件 */ }
    return false;
  }
}

/**
 * 启动后的一次性存量清理：扫描 task-recovery 目录，把历史上被 live_usage 撑大的日志全部瘦身。
 *
 * 必须放在首屏之后异步跑（调用方 fire-and-forget）：它是维护动作，绝不能挡住启动，
 * 也不能和正在写的任务日志抢同一个文件 —— 只处理体积超阈值的老文件，且用「临时文件 + 改名」
 * 原子替换，写日志的一方最多在窗口期内追加到已被替换的旧 inode（下一轮 start 会重新 init）。
 */
export async function compactRecoveryLogs(root: string): Promise<number> {
  let files: string[] = [];
  // ⚠️ 传 root 而不是 task-recovery 目录：compactRecoveryLog 自己会拼 `<root>/task-recovery`，
  // 早先这里把已拼好的目录又传下去（结果变成 task-recovery/task-recovery），stat 必然 ENOENT，
  // 瘦身静默返回 0 —— 实机验证时表现为「清扫跑过了但文件一个字节都没少」。
  try { files = (await readdir(path.resolve(root, 'task-recovery'))).filter((name) => name.endsWith('.jsonl')); } catch { return 0; }
  let compacted = 0;
  for (const name of files) {
    if (await compactRecoveryLog(root, name.slice(0, -'.jsonl'.length))) compacted += 1;
  }
  return compacted;
}
