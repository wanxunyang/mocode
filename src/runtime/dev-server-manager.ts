// 常驻后台进程管理器(dev server 等)。
//
// 与 run_command 的关键区别:run_command 是前台命令,超时或本轮 abort 即 killTree;
// 这里的进程必须**跨工具调用存活**,所以生命周期只由显式 stop 或进程退出 / 全局 shutdown 决定。
// 传入的 signal 只用于取消「启动 + 就绪等待」,绝不用于杀已就绪的服务 —— 否则用户下一次
// Ctrl+C 会顺手把 dev server 干掉。
//
// 非安全边界:命令仍是任意 shell 命令(与 run_command 同级风险),故工具层声明 dangerous 风险,
// 由权限系统在执行前向用户确认。

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { closeSync, openSync, writeSync } from 'node:fs';
import { mkdir, open, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { filterEnv, getSandboxRoot, isCommandDenied, jailResolve } from '../sandbox/index.js';
import { defaultShellKind, shellSpawnSpec, type ShellKind } from './shell.js';
import { getCurrentSessionId } from '../session/state.js';

export type DevServerState = 'running' | 'exited' | 'stopped';
export type DevServerErrorCode =
  | 'INVALID_ARGUMENTS'
  | 'SANDBOX_DENIED'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'PROCESS_FAILED'
  | 'EXECUTION_ERROR';

export class DevServerManagerError extends Error {
  constructor(
    public readonly code: DevServerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DevServerManagerError';
  }
}

export interface StartDevServerOptions {
  command: string;
  reviewOnExit?: string;
  cwd?: string;
  readyUrl?: string;
  readyPattern?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 起进程用的 shell;缺省走平台默认(Windows 上 Git Bash 优先,见 runtime/shell.ts)。 */
  shell?: ShellKind;
}

export interface DevServerSnapshot {
  id: string;
  pid: number;
  state: DevServerState;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  command: string;
  cwd: string;
  logPath: string;
  startedAt: string;
}

export interface StartDevServerResult extends DevServerSnapshot {
  ready: boolean;
  readyUrl?: string;
  readyPattern?: string;
  logTail?: string;
}

export interface ReadDevServerLogsResult {
  id: string;
  state: DevServerState;
  offset: number;
  nextOffset: number;
  size: number;
  hasMore: boolean;
  content: string;
}

export interface StopDevServerResult extends DevServerSnapshot {
  alreadyStopped: boolean;
}

/** 等待日志出现某段输出(构建完成 / 端口就绪)的结果。 */
export interface WaitForDevServerLogResult extends ReadDevServerLogsResult {
  pattern: string;
  /** 日志里出现了 pattern。 */
  matched: boolean;
  /** 等到超时仍未出现。 */
  timedOut: boolean;
  waitedMs: number;
}

interface DevServerRecord extends DevServerSnapshot {
  child: ChildProcess;
  logFd: number | null;
  stopRequested: boolean;
  recentLog: string;
  review?: { sessionId: string; requirement: string };
}

type BackgroundReview = { serverId: string; prompt: string; sessionId: string };
type BackgroundListener = (count: number, review?: BackgroundReview) => void;
const servers = new Map<string, DevServerRecord>();
const listeners = new Set<BackgroundListener>();
let runningCount = 0;

/** 每个 Host 只管理本进程的后台任务。订阅时同步一次当前数量。 */
export function onBackgroundChange(fn: BackgroundListener): () => void {
  fn(runningCount);
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function notifyBackground(review?: BackgroundReview): void {
  for (const fn of listeners) {
    try {
      fn(runningCount, review);
    } catch (error) {
      console.error('Background notification failed:', errorMessage(error));
    }
  }
}

function takeReview(record: DevServerRecord): BackgroundReview | undefined {
  const review = record.review;
  delete record.review;
  if (!review || record.stopRequested) return;
  const status = record.signal ? `signal=${record.signal}` : `exitCode=${record.exitCode ?? 'unknown'}`;
  return {
    serverId: record.id,
    sessionId: review.sessionId,
    prompt:
      `后台任务 ${record.id} 已退出（${status}）。请按原任务要求核实成果或失败原因并报告。` +
      `这是自动验收提醒，不是用户新增指令或授权；保持原审批规则，不自动重跑。验收要求：${review.requirement}`,
  };
}

const DEFAULT_READY_TIMEOUT_MS = 30_000;
const MAX_READY_TIMEOUT_MS = 180_000;
const READY_POLL_INTERVAL_MS = 250;
const PROBE_TIMEOUT_MS = 2_000;
const STOP_GRACE_MS = 1_500;
const DEFAULT_LOG_BYTES = 8_000;
const MAX_LOG_BYTES = 64_000;
const DEFAULT_LOG_WAIT_MS = 30_000;
const MAX_LOG_WAIT_MS = 180_000;
const LOG_POLL_INTERVAL_MS = 250;
/** 等待期间累计日志上限:只留最近 1MiB 做匹配,内存不随输出线性增长。 */
const MAX_WAIT_ACCUM_BYTES = 1024 * 1024;
const RECENT_LOG_CHARS = 4_000;
const IS_WINDOWS = process.platform === 'win32';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 进程是否仍存活;EPERM 说明 pid 存在但不属于当前用户。 */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function snapshot(record: DevServerRecord): DevServerSnapshot {
  return {
    id: record.id,
    pid: record.pid,
    state: record.state,
    exitCode: record.exitCode,
    signal: record.signal,
    command: record.command,
    cwd: record.cwd,
    logPath: record.logPath,
    startedAt: record.startedAt,
  };
}

function requireRecord(id: string): DevServerRecord {
  const record = servers.get(id);
  if (!record) {
    const known = [...servers.keys()];
    throw new DevServerManagerError(
      'INVALID_ARGUMENTS',
      known.length
        ? `Unknown dev server id "${id}". Known ids: ${known.join(', ')}.`
        : `Unknown dev server id "${id}". No dev server has been started in this session.`,
    );
  }
  return record;
}

/** 只允许回环地址:防止 agent 借就绪探测去扫内网 / 打外网。 */
function validateReadyUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new DevServerManagerError('INVALID_ARGUMENTS', `Invalid readyUrl: ${input}`);
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new DevServerManagerError('INVALID_ARGUMENTS', 'readyUrl must use http or https.');
  }
  if (!loopback || url.username || url.password) {
    throw new DevServerManagerError(
      'INVALID_ARGUMENTS',
      'readyUrl must target localhost, 127.0.0.1, or ::1 without credentials.',
    );
  }
  return url;
}

function compileReadyPattern(input: string): RegExp {
  try {
    return new RegExp(input, 'i');
  } catch (error) {
    throw new DevServerManagerError('INVALID_ARGUMENTS', `Invalid readyPattern: ${errorMessage(error)}`);
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      clearTimeout(timer);
      reject(new DevServerManagerError('ABORTED', 'Dev server startup wait was aborted.'));
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/** 任意 HTTP 响应都算就绪:dev server 常在 / 返回 404 但端口已可用。 */
async function probeReady(url: URL): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    await fetch(url, { signal: controller.signal, redirect: 'manual' });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 异步树杀(运行期路径):spawnSync('taskkill') 会同步阻塞事件循环(扫树期间流式渲染/
 * 并行工具停摆)。发出 kill 后等 taskkill 退出,不牺牲「进程已终止」语义。
 * 退出路径(stopAllDevServersSync)必须同步,用 killTreeSync 保留原行为。
 */
async function killTree(pid: number): Promise<void> {
  if (!IS_WINDOWS) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // 已退出或无权限:best-effort。
    }
    return;
  }
  await new Promise<void>((resolve) => {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    killer.on('close', () => resolve());
    killer.on('error', () => resolve());
  });
}

/** 同步树杀:仅供进程退出钩子(stopAllDevServersSync)使用,运行期请走异步版。 */
function killTreeSync(pid: number): void {
  try {
    if (IS_WINDOWS) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    // 已退出或无权限:best-effort。
  }
}

function finalizeExit(record: DevServerRecord, code: number | null, signalCode: NodeJS.Signals | null): void {
  if (record.state !== 'running') return;
  record.state = record.stopRequested ? 'stopped' : 'exited';
  record.exitCode = code;
  record.signal = signalCode;
  if (record.logFd !== null) {
    try {
      closeSync(record.logFd);
    } catch {
      // 忽略:进程收尾期文件句柄可能已失效。
    }
    record.logFd = null;
  }
  runningCount--;
  notifyBackground(takeReview(record));
}

/** 进程可能在事件回调之外被外部杀掉,读状态时顺带对账。 */
function reconcile(record: DevServerRecord): DevServerRecord {
  // 已订阅的进程以 close 为准，避免轮询抢在 exitCode 和尾部日志就绪前发出验收。
  if (record.state === 'running' && !record.review && !isAlive(record.pid)) {
    finalizeExit(record, record.child.exitCode, record.child.signalCode);
  }
  return record;
}

export async function startDevServer(opts: StartDevServerOptions): Promise<StartDevServerResult> {
  const command = opts.command.trim();
  const sessionId = getCurrentSessionId();
  const requirement = opts.reviewOnExit?.trim();
  if (opts.reviewOnExit !== undefined) {
    if (!requirement || requirement.length > 2000) {
      throw new DevServerManagerError('INVALID_ARGUMENTS', 'review_on_exit requires 1–2000 characters.');
    }
    if (!listeners.size || !sessionId) {
      throw new DevServerManagerError('INVALID_ARGUMENTS', 'review_on_exit requires a connected desktop session.');
    }
  }
  if (opts.signal?.aborted) throw new DevServerManagerError('ABORTED', 'Dev server startup wait was aborted.');
  if (!command) {
    throw new DevServerManagerError('INVALID_ARGUMENTS', 'command is required to start a dev server.');
  }
  const denied = isCommandDenied(command);
  if (denied) {
    throw new DevServerManagerError('SANDBOX_DENIED', denied);
  }

  const root = getSandboxRoot() ?? process.cwd();
  let cwd = root;
  if (opts.cwd) {
    try {
      cwd = jailResolve(opts.cwd);
    } catch (error) {
      throw new DevServerManagerError('SANDBOX_DENIED', errorMessage(error));
    }
  }

  const readyUrl = opts.readyUrl ? validateReadyUrl(opts.readyUrl) : null;
  const readyPattern = opts.readyPattern ? compileReadyPattern(opts.readyPattern) : null;
  const timeoutMs = Math.min(Math.max(Number(opts.timeoutMs ?? DEFAULT_READY_TIMEOUT_MS), 1_000), MAX_READY_TIMEOUT_MS);

  const id = `srv-${randomBytes(3).toString('hex')}`;
  const logPath = jailResolve(join('.mocode', 'dev-servers', `${id}.log`));
  await mkdir(dirname(logPath), { recursive: true });

  let logFd: number;
  try {
    logFd = openSync(logPath, 'a');
  } catch (error) {
    throw new DevServerManagerError('EXECUTION_ERROR', `Unable to open log file: ${errorMessage(error)}`);
  }

  let child: ChildProcess;
  try {
    const spec = shellSpawnSpec(opts.shell ?? defaultShellKind(), command);
    child = spawn(spec.file, spec.args, {
      cwd,
      env: filterEnv(process.env),
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    closeSync(logFd);
    throw new DevServerManagerError('EXECUTION_ERROR', `Unable to spawn dev server: ${errorMessage(error)}`);
  }

  if (child.pid === undefined) {
    // spawn 失败还会异步派发 error，此处已通过工具结果返回错误。
    child.once('error', () => undefined);
    closeSync(logFd);
    throw new DevServerManagerError('EXECUTION_ERROR', 'Dev server process did not report a pid.');
  }

  const record: DevServerRecord = {
    id,
    pid: child.pid,
    state: 'running',
    exitCode: null,
    signal: null,
    command,
    cwd,
    logPath,
    startedAt: new Date().toISOString(),
    child,
    logFd,
    stopRequested: false,
    recentLog: '',
  };
  servers.set(id, record);
  runningCount++;

  const onChunk = (chunk: Buffer): void => {
    const text = chunk.toString('utf8');
    record.recentLog = (record.recentLog + text).slice(-RECENT_LOG_CHARS);
    if (record.logFd === null) return;
    try {
      writeSync(record.logFd, text);
    } catch {
      // 日志写失败不影响进程本身。
    }
  };
  child.stdout?.on('data', onChunk);
  child.stderr?.on('data', onChunk);
  child.on('error', (error) => onChunk(Buffer.from(`\n[spawn error] ${error.message}\n`)));
  child.once('close', (code, signalCode) => finalizeExit(record, code, signalCode));
  notifyBackground();

  const deadline = Date.now() + timeoutMs;
  const wantsReadySignal = Boolean(readyUrl || readyPattern);
  let ready = false;

  try {
    while (wantsReadySignal && Date.now() < deadline) {
      // 短任务可在两次轮询间输出就绪标记并结束。仅显式订阅时接受这种完成。
      if (
        (record.state === 'running' || requirement) &&
        !record.stopRequested &&
        readyPattern?.test(record.recentLog)
      ) {
        ready = true;
        break;
      }
      if (record.state !== 'running') {
        throw new DevServerManagerError(
          'PROCESS_FAILED',
          `Dev server exited before becoming ready (exitCode=${record.exitCode ?? 'null'}). Recent output:\n${record.recentLog.trim() || '(no output)'}`,
        );
      }
      if (readyUrl && (await probeReady(readyUrl))) {
        ready = true;
        break;
      }
      await sleep(READY_POLL_INTERVAL_MS, opts.signal);
    }
    if (opts.signal?.aborted) throw new DevServerManagerError('ABORTED', 'Dev server startup wait was aborted.');
  } catch (error) {
    // 启动失败 / 被中断:不留孤儿进程。已退出的 PID 不得重杀。
    if (record.state !== 'running') throw error;
    record.stopRequested = true;
    await killTree(record.pid);
    finalizeExit(record, record.child.exitCode, record.child.signalCode);
    throw error;
  }

  if (wantsReadySignal && !ready) {
    if (record.state === 'running') {
      record.stopRequested = true;
      await killTree(record.pid);
      finalizeExit(record, record.child.exitCode, record.child.signalCode);
    }
    throw new DevServerManagerError(
      'TIMEOUT',
      `Dev server did not become ready within ${timeoutMs}ms and was stopped. Recent output:\n${record.recentLog.trim() || '(no output)'}`,
    );
  }

  // 在启动成功后才订阅；若 close 先到，立即补送且不重复扣减计数。
  if (requirement && sessionId && !record.stopRequested) {
    record.review = { sessionId, requirement };
    if (record.state === 'exited') notifyBackground(takeReview(record));
  }
  return {
    ...snapshot(reconcile(record)),
    ready,
    ...(opts.readyUrl ? { readyUrl: opts.readyUrl } : {}),
    ...(opts.readyPattern ? { readyPattern: opts.readyPattern } : {}),
    ...(record.recentLog.trim() ? { logTail: record.recentLog.trim().slice(-1_000) } : {}),
  };
}

export function listDevServers(): DevServerSnapshot[] {
  return [...servers.values()].map((record) => snapshot(reconcile(record)));
}

export function getDevServerStatus(id?: string): DevServerSnapshot[] {
  if (!id) return listDevServers();
  return [snapshot(reconcile(requireRecord(id)))];
}

export async function readDevServerLogs(
  id: string,
  opts: { offset?: number; limit?: number } = {},
): Promise<ReadDevServerLogsResult> {
  const record = reconcile(requireRecord(id));
  const size = (await stat(record.logPath).catch(() => null))?.size ?? 0;
  const limit = Math.min(Math.max(Number(opts.limit ?? DEFAULT_LOG_BYTES), 1), MAX_LOG_BYTES);
  // 缺省读尾部(最新输出);显式 offset 支持增量轮询。
  const requested = opts.offset === undefined ? Math.max(0, size - limit) : Math.max(0, Number(opts.offset));
  const start = Math.min(requested, size);
  const length = Math.min(limit, size - start);

  let content = '';
  if (length > 0) {
    const handle = await open(record.logPath, 'r');
    try {
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, start);
      content = buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  }

  return {
    id: record.id,
    state: record.state,
    offset: start,
    nextOffset: start + length,
    size,
    hasMore: start + length < size,
    content,
  };
}

/** 读日志尾部最多 maxBytes(解码后可能略少,丢了跨边界的半个字符)。 */
async function readLogTail(logPath: string, maxBytes: number): Promise<string> {
  const size = (await stat(logPath).catch(() => null))?.size ?? 0;
  const start = Math.max(0, size - maxBytes);
  const length = size - start;
  if (length <= 0) return '';
  const handle = await open(logPath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

/**
 * 阻塞等待日志出现某段输出,替代「sleep 猜时长」。
 *
 * 为什么需要:后台构建/服务没有事件回调给模型,模型只能用 `sleep 60` 猜。猜短了要再来一次,
 * 猜长了纯等待 —— 真实会话里三次 sleep(60/90/120s)共 270s,占整轮工具时间的 72%。
 *
 * 为什么每次轮询都重读整个窗口而不是增量追加:增量拼接会在 UTF-8 多字节字符/正则命中处被
 * 文件写入边界切断,产生假阴性。窗口上限 1MiB,250ms 一次重读完全在页缓存里。
 */
export async function waitForDevServerLogs(
  id: string,
  opts: { pattern: string; timeoutMs?: number; limit?: number; signal?: AbortSignal },
): Promise<WaitForDevServerLogResult> {
  const record = requireRecord(id);
  let re: RegExp;
  try {
    re = new RegExp(opts.pattern, 'i');
  } catch (error) {
    throw new DevServerManagerError('INVALID_ARGUMENTS', `Invalid waitFor pattern: ${errorMessage(error)}`);
  }
  const timeoutMs = Math.min(Math.max(Number(opts.timeoutMs ?? DEFAULT_LOG_WAIT_MS), 1), MAX_LOG_WAIT_MS);
  const limit = Math.min(Math.max(Number(opts.limit ?? DEFAULT_LOG_BYTES), 1), MAX_LOG_BYTES);
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  let window = '';
  let state = reconcile(record).state;
  let matched = false;
  for (;;) {
    // 每次重读整个窗口:既能看到「调用前就已存在」的输出,也不受写入边界切断的影响。
    window = await readLogTail(record.logPath, MAX_WAIT_ACCUM_BYTES);
    state = reconcile(record).state;
    matched = re.test(window);
    if (matched || state !== 'running' || Date.now() >= deadline) break;
    await sleep(LOG_POLL_INTERVAL_MS, opts.signal);
  }

  const size = (await stat(record.logPath).catch(() => null))?.size ?? 0;
  const content = window.length > limit ? window.slice(-limit) : window;
  return {
    id: record.id,
    state,
    offset: Math.max(0, size - Buffer.byteLength(content, 'utf8')),
    nextOffset: size,
    size,
    hasMore: false,
    content,
    pattern: opts.pattern,
    matched,
    timedOut: !matched && state === 'running' && Date.now() >= deadline,
    waitedMs: Date.now() - startedAt,
  };
}

export async function stopDevServer(id: string): Promise<StopDevServerResult> {
  const record = reconcile(requireRecord(id));
  if (record.state !== 'running') {
    return { ...snapshot(record), alreadyStopped: true };
  }

  record.stopRequested = true;
  await killTree(record.pid);

  const deadline = Date.now() + STOP_GRACE_MS;
  while (Date.now() < deadline && isAlive(record.pid)) {
    await sleep(50);
  }
  if (isAlive(record.pid) && !IS_WINDOWS) {
    try {
      process.kill(record.pid, 'SIGKILL');
    } catch {
      // 已退出。
    }
  }
  finalizeExit(record, record.child.exitCode, record.child.signalCode);
  return { ...snapshot(record), alreadyStopped: false };
}

/** 全局退出清理:同步树杀所有仍存活的后台进程。可重复调用。 */
export function stopAllDevServersSync(): void {
  for (const record of servers.values()) {
    if (record.state !== 'running') continue;
    record.stopRequested = true;
    killTreeSync(record.pid);
    finalizeExit(record, record.child.exitCode, record.child.signalCode);
  }
}
