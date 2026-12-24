import { createHash } from 'node:crypto';
import { lstatSync, unlinkSync, type Stats } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { getCurrentSessionId } from '../session/state.js';

const rotation = /^sessions\/([a-zA-Z0-9_][a-zA-Z0-9_-]{0,159})\/trace\.[1-9]\d*\.jsonl\.gz$/;
const retention = 30 * 86400000;
type Candidate = { token: string; path: string; bytes: number; reason: string };

function classify(relative: string) {
  const [folder, , item] = relative.split('/');
  if (['models', 'datasets', 'jev-train', 'android-tools'].includes(folder)) return '模型、训练数据与工具';
  if (folder === 'memory-graph.json') return '知识图谱';
  if (/^memory[.-]/.test(folder)) return '记忆与采纳记录';
  if (folder === 'scratch') return '临时工作区';
  if (folder === 'cache' || folder === 'indexes') return '缓存与索引';
  if (folder === 'screenshots' || /\.(png|jpe?g|webp|gif|bmp)$/i.test(relative)) return '截图与图片';
  if (folder === 'logs' || /\.log$/i.test(relative) || (folder === 'sessions' && /^(trace\.|usage\.)/.test(item)))
    return '运行日志';
  if (folder === 'sessions' && item === 'snapshots.json') return '回滚快照';
  if (folder === 'sessions') return '历史会话与附件';
  return '其他文件';
}

// 只接受扫描得到的路径。移动、轮转、同名替换、项目切换均使旧令牌失效。
function token(root: string, relative: string, stat: Stats) {
  return createHash('sha256')
    .update(JSON.stringify([root, relative, stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs]))
    .digest('hex');
}

function inactive(root: string, session: string, cutoff: number) {
  if (session === 'archive' || session === getCurrentSessionId()) return false;
  const dir = path.join(root, 'sessions', session);
  for (const folder of [root, path.join(root, 'sessions'), dir]) {
    if (!lstatSync(folder).isDirectory()) return false;
  }
  for (const name of ['session.json', 'trace.jsonl']) {
    const stat = lstatSync(path.join(dir, name), { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.mtimeMs >= cutoff) return false;
  }
  return true;
}

async function references(root: string) {
  const parts: string[] = [];
  for (const file of ['memory.jsonl', 'memory-graph.json']) {
    const target = path.join(root, file);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error('Cannot verify references');
    parts.push((await readFile(target, 'utf8')).replace(/\\+/g, '/').toLowerCase());
  }
  return parts.join('\n');
}

export async function scanStorage(): Promise<{
  groups: { name: string; bytes: number }[];
  candidates: Candidate[];
  partial: boolean;
  total: number;
}> {
  const root = path.resolve('.mocode');
  const groups = new Map<string, number>();
  const candidates: Candidate[] = [];
  let partial = false;
  let total = 0;
  const cutoff = Date.now() - retention;
  const stack = [''];
  const logs: { relative: string; stat: Stats }[] = [];
  while (stack.length) {
    const parent = stack.pop()!;
    const dir = path.join(root, parent);
    try {
      if (!(await lstat(dir)).isDirectory()) {
        partial = true;
        continue;
      }
      const entries = await readdir(dir, { withFileTypes: true });
      for (let i = 0; i < entries.length; i += 32) {
        await Promise.all(
          entries.slice(i, i + 32).map(async (entry) => {
            const relative = parent ? `${parent}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
              stack.push(relative);
              return;
            }
            if (!entry.isFile()) {
              partial = true;
              return;
            }
            try {
              const stat = await lstat(path.join(root, relative));
              if (!stat.isFile()) {
                partial = true;
                return;
              }
              total += stat.size;
              const group = classify(relative);
              groups.set(group, (groups.get(group) ?? 0) + stat.size);
              if (rotation.test(relative) && stat.mtimeMs < cutoff && stat.nlink === 1) logs.push({ relative, stat });
            } catch {
              partial = true;
            }
          }),
        );
      }
    } catch {
      partial = true;
    }
  }
  if (logs.length) {
    try {
      if (!lstatSync(root).isDirectory()) throw new Error('Invalid project directory');
      const refs = await references(root);
      for (const { relative, stat } of logs) {
        const [, session, file] = relative.split('/');
        if (refs.includes(file) || !inactive(root, session, cutoff)) continue;
        candidates.push({
          token: token(root, relative, stat),
          path: relative,
          bytes: stat.size,
          reason: '会话与跟踪日志均已闲置超过 30 天，项目记忆及图谱未引用此轮转日志',
        });
      }
    } catch {
      partial = true;
    }
  }
  return {
    groups: [...groups].map(([name, bytes]) => ({ name, bytes })).sort((a, b) => b.bytes - a.bytes),
    candidates,
    partial,
    total,
  };
}

export async function cleanStorage(tokens: string[]): Promise<{ removed: number; bytes: number; skipped: number }> {
  const root = path.resolve('.mocode');
  const requested = new Set(tokens);
  const result = { removed: 0, bytes: 0, skipped: tokens.length };
  if (!requested.size) return result;
  const { candidates } = await scanStorage();
  if (root !== path.resolve('.mocode')) return result;
  const cutoff = Date.now() - retention;
  // 扫描后同步复核，不在检查与 unlink 之间切换当前会话。
  for (const item of candidates) {
    if (!requested.has(item.token)) continue;
    try {
      const match = rotation.exec(item.path);
      if (!match || !inactive(root, match[1], cutoff)) continue;
      const file = path.join(root, item.path);
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.mtimeMs >= cutoff || token(root, item.path, stat) !== item.token)
        continue;
      unlinkSync(file);
      result.removed++;
      result.skipped--;
      result.bytes += stat.size;
    } catch {
      /* 路径变化或文件被占用：保留并计入 skipped。 */
    }
  }
  return result;
}
