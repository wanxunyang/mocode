// 打包前清掉上一次的解包目录。
//
// 为什么需要在 electron-builder 之前单独做：它会去删 `release/<平台>-unpacked`，
// 一旦里面的 app.asar 被句柄占着（孤儿进程、仍在运行的那份打包产物、安全软件扫描），
// 就抛一段 Go 栈 + `ERR_ELECTRON_BUILDER_CANNOT_EXECUTE`，看不出该做什么。
// 这里提前清，失败时直接说清是哪个文件被占、该关掉什么，并把退出码留在打包流程里。
//
// 用法：node scripts/clean-pack.mjs [win|mac|linux|dir]
//   缺省按当前平台；目录名跟 electron-builder 的输出保持一致。
//   MOCODE_PACK_OUTPUT=<dir> 改输出根（对应 -c.directories.output，默认 release）。

import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 平台 → electron-builder 的解包目录名（mac 会按架构换后缀，全部列出来）。 */
const TARGETS = {
  win: ['win-unpacked'],
  mac: ['mac', 'mac-arm64', 'mac-universal'],
  linux: ['linux-unpacked'],
};

const requested = (process.argv[2] ?? '').toLowerCase();
const platform = ['win', 'mac', 'linux', 'dir'].includes(requested)
  ? (requested === 'dir' ? (process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux') : requested)
  : (process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux');

// 输出根默认 release；用 -c.directories.output 换了目录时这里必须跟着换，
// 否则清的是老目录、真正被占的是新目录，等于没修。
const releaseRoot = process.env.MOCODE_PACK_OUTPUT
  ? path.resolve(appRoot, process.env.MOCODE_PACK_OUTPUT)
  : path.join(appRoot, 'release');
const names = TARGETS[platform] ?? TARGETS.win;

/** 单个文件的锁会让整个 rmSync 失败；先把可删的删掉，剩下删不动的说明是哪一批。 */
function removeUnpacked(dir) {
  if (!existsSync(dir)) return { removed: false, blocked: [] };
  try {
    // maxRetries 只对 EPERM/EBUSY/ENOTEMPTY 生效，正好覆盖「文件刚被放掉」的抖动。
    rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
    return { removed: true, blocked: [] };
  } catch {
    const blocked = listFiles(dir).filter((file) => !tryUnlink(file));
    return { removed: false, blocked };
  }
}

function listFiles(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, out);
    else out.push(full);
  }
  return out;
}

function tryUnlink(file) {
  try {
    rmSync(file, { force: true, maxRetries: 3, retryDelay: 150 });
    return true;
  } catch {
    return false;
  }
}

const blocked = [];
for (const name of names) {
  const dir = path.join(releaseRoot, name);
  const result = removeUnpacked(dir);
  const label = path.relative(appRoot, dir) || dir;
  if (result.removed) console.log(`[clean-pack] 已清空 ${label}`);
  else if (result.blocked.length) blocked.push(...result.blocked);
}

if (blocked.length) {
  const sample = blocked.slice(0, 5).map((file) => `  ${path.relative(appRoot, file)}`).join('\n');
  console.error([
    '[clean-pack] 打包输出目录被占用，无法清空：',
    sample,
    blocked.length > 5 ? `  …还有 ${blocked.length - 5} 个` : '',
    '',
    '处理办法（任选其一）：',
    '  1. 关掉从 release/ 里启动的 MoCode Work（包括托盘里的残留进程）；',
    '  2. 重启一次终端/机器 —— 孤儿句柄只能靠进程消失回收；',
    '  3. 确认没有其它打包任务在跑。',
    '',
    '说明：这类占用是 Windows 上进程已退出但句柄未释放导致的，',
    '删除/重命名都会报 sharing violation，而查询占用者可能查不到（Restart Manager 返回空）。',
  ].filter(Boolean).join('\n'));
  process.exit(1);
}

// 顺带提示：装过的旧安装包不会被这里删掉，electron-builder 会原地覆盖。
const installers = existsSync(releaseRoot)
  ? readdirSync(releaseRoot).filter((name) => /\.(exe|dmg|AppImage|deb|blockmap)$/.test(name))
  : [];
if (installers.length) console.log(`[clean-pack] 保留安装包 ${installers.length} 个（将在打包时覆盖）`);