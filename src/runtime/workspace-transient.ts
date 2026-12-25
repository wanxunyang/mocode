// Workspace 中间产物治理:mocode 自己在运行中落盘的临时文件,定存放处 + 定时回收。
//
// 只管 mocode 自己的 `.mocode/` 子目录(scratch/screenshots/previews/dev-servers/browser/bus/
// orchestrations/schedules/runs),绝不碰 `.claude` / `.trae` 等其它 agent 的目录,也不碰
// 会话状态(`sessions/`)、记忆(`memory*`)、配置/预设——那些有各自的 retention。
//
// 两层:
//   ① 存放约定:agent 的临时脚本 / 探测输出 / 调试日志一律写 `.mocode/scratch/<sessionId>/`,
//      不再往项目根目录或 `.mocode/` 根目录随手丢。
//   ② 回收:会话结束(session close)清掉本会话 scratch;启动时限频 GC 按 TTL 清超龄产物。
//
// 纯本地、确定性、零 LLM 成本。失败一律静默(best-effort),治理不能拖垮启动/退出。

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { autoGcEnabled, keepScratch, transientTtlOverride } from '../config/runtime-env.js';

const DAY_MS = 86_400_000;

/** 两次自动清理的最小间隔(限频,避免每次启动都扫)。 */
export const AUTO_TRANSIENT_GC_INTERVAL_MS = 24 * 60 * 60 * 1000;

function autoGcGatePath(workspaceRoot: string): string {
  return path.join(mocodeStateDir(workspaceRoot), '.last-transient-gc');
}

/** 读上次自动清理时间戳;无文件/损坏返回 null。 */
export function readLastAutoTransientGc(workspaceRoot: string): number | null {
  try {
    const v = Number(readFileSync(autoGcGatePath(workspaceRoot), 'utf8').trim());
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

/** 写自动清理时间戳(先建目录,失败静默)。 */
export function writeLastAutoTransientGc(workspaceRoot: string, ts: number = Date.now()): void {
  try {
    mkdirSync(mocodeStateDir(workspaceRoot), { recursive: true });
    writeFileSync(autoGcGatePath(workspaceRoot), String(ts), 'utf8');
  } catch {
    // 闸门写失败只影响限频,不影响治理本身。
  }
}

/** 是否该跑自动清理:距上次 ≥24h(或从未跑过)。MOCODE_AUTO_GC=false 可关闭。 */
export function shouldAutoTransientGc(workspaceRoot: string, now: number = Date.now()): boolean {
  if (!autoGcEnabled()) return false;
  const last = readLastAutoTransientGc(workspaceRoot);
  return last === null || now - last >= AUTO_TRANSIENT_GC_INTERVAL_MS;
}

/** 默认产物 TTL(天)。env MOCODE_TRANSIENT_TTL_DAYS 可覆盖(测试传 0 立刻过期)。 */
export function transientTtlDays(): number {
  const v = transientTtlOverride();
  return Number.isFinite(v) && v >= 0 ? v : 7;
}

/** 托管目录(相对 workspace 根)。都是 mocode 自己的内部产物,不含 sessions / memory / 配置。 */
export const MANAGED_DIRS: readonly string[] = [
  'scratch',
  'screenshots',
  'previews',
  'dev-servers',
  'browser',
  'bus',
  'orchestrations',
  path.join('schedules', 'runs'),
];

/** `<workspace>/.mocode` */
export function mocodeStateDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.mocode');
}

/** 中间产物总根:`<workspace>/.mocode/scratch`。 */
export function scratchRoot(workspaceRoot: string): string {
  return path.join(mocodeStateDir(workspaceRoot), 'scratch');
}

/** 会话级 scratch 目录:`<workspace>/.mocode/scratch/<sessionId>`(agent 临时文件的唯一落点)。 */
export function sessionScratchDir(workspaceRoot: string, sessionId: string): string {
  return path.join(scratchRoot(workspaceRoot), sessionId);
}

export interface TransientGcItem {
  /** 相对 workspace 根的路径(展示用)。 */
  rel: string;
  /** 绝对路径(执行用)。 */
  abs: string;
  ageDays: number;
  sizeBytes: number;
}

export interface TransientGcPlan {
  items: TransientGcItem[];
  bytesReclaimable: number;
}

export interface TransientGcResult {
  removed: number;
  bytesReclaimed: number;
}

function sizeOf(target: string): number {
  let total = 0;
  try {
    const st = statSync(target);
    if (!st.isDirectory()) return st.size;
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      total += sizeOf(path.join(target, entry.name));
    }
  } catch {
    // 统计尽力而为。
  }
  return total;
}

function newestMtime(target: string): number {
  try {
    const st = statSync(target);
    if (!st.isDirectory()) return st.mtimeMs;
    let newest = st.mtimeMs;
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      const child = path.join(target, entry.name);
      const t = newestMtime(child);
      if (t > newest) newest = t;
    }
    return newest;
  } catch {
    return 0;
  }
}

export interface PlanTransientGcOptions {
  ttlDays?: number;
  now?: number;
  /** 当前会话 id:其 scratch 目录不按 TTL 清(会话结束才清)。 */
  excludeSessionId?: string;
}

/**
 * 盘点超龄中间产物:托管目录下的每个一级条目(scratch 下是会话目录,其余是单文件/目录),
 * 以该条目的最新 mtime 计龄,≥ ttlDays 即入计划。不落盘。
 */
export function planTransientGc(workspaceRoot: string, opts: PlanTransientGcOptions = {}): TransientGcPlan {
  const ttlDays = opts.ttlDays ?? transientTtlDays();
  const now = opts.now ?? Date.now();
  const stateDir = mocodeStateDir(workspaceRoot);
  const items: TransientGcItem[] = [];
  for (const dirName of MANAGED_DIRS) {
    const dir = path.join(stateDir, dirName);
    if (!existsSync(dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (dirName === 'scratch' && opts.excludeSessionId && name === opts.excludeSessionId) continue;
      const abs = path.join(dir, name);
      const ageDays = Math.max(0, now - newestMtime(abs)) / DAY_MS;
      if (ageDays < ttlDays) continue;
      items.push({
        rel: path.relative(workspaceRoot, abs).replace(/\\/g, '/'),
        abs,
        ageDays,
        sizeBytes: sizeOf(abs),
      });
    }
  }
  items.sort((a, b) => b.sizeBytes - a.sizeBytes);
  return { items, bytesReclaimable: items.reduce((s, i) => s + i.sizeBytes, 0) };
}

/** 按计划删除。单项失败跳过,不中断其余。 */
export function runTransientGc(plan: TransientGcPlan): TransientGcResult {
  let removed = 0;
  let bytesReclaimed = 0;
  for (const item of plan.items) {
    try {
      rmSync(item.abs, { recursive: true, force: true });
      removed++;
      bytesReclaimed += item.sizeBytes;
    } catch {
      // 被占用/权限不足:下次 GC 再试。
    }
  }
  return { removed, bytesReclaimed };
}

/**
 * 会话结束清理本会话 scratch(运行结束后中间产物不该留下)。
 * `MOCODE_SCRATCH_KEEP=true` 可保留用于调试。返回是否删掉了目录。
 */
export function clearSessionScratch(workspaceRoot: string, sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  if (keepScratch()) return false;
  const dir = sessionScratchDir(workspaceRoot, sessionId);
  if (!existsSync(dir)) return false;
  try {
    rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}
