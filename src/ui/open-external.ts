import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { extname, isAbsolute, resolve } from 'node:path';
import { platform } from 'node:process';

/**
 * 把文件 / 目录 / URL 交给系统默认程序打开(叶子模块:只依赖 node 内置)。
 *
 * 存在理由:正文里出现的产出物路径(如桌面的 docx)以前只是一段不可点文本,
 * 用户只能手动复制到资源管理器。渲染层不能靠终端原生超链接(OSC 8)——content-write
 * 的逐字符分类会把 OSC 整段跳过且不喂缓冲,回看重画会丢链接;所以点击命中在应用层做
 * (见 content.pathAt),本模块只负责"命中之后怎么打开"。
 *
 * **不经 shell 拼串**:参数一律走数组,同 runtime/shell.ts 的 verbatim 约定。
 * Windows 上必须 `cmd /c start "" <target>`——start 的第一个带引号参数会被当成窗口标题,
 * 留空占位再传目标,否则含空格路径只会弹一个空窗口(与 orchestrator/terminal.ts 同因)。
 */

/** 路径里夹带的 `:行:列` 后缀(点击时剥掉再落盘):`a.ts:12:5` / `a.ts:12`。 */
const LINE_SUFFIX = /(:\d+){1,2}$/;

/**
 * 拒绝直接执行的扩展名。
 *
 * `start` / `open` 走文件关联,对 .exe/.bat/.ps1 这类等于"双击运行",而路径来源是模型
 * 生成的正文——误点就执行任意命令。只允许打开文档/图片/目录;真要跑程序由用户显式在
 * 终端里做。lnk/url 同样拦:它们能间接拉起任意目标。
 */
const EXECUTABLE_EXT = new Set([
  '.exe',
  '.com',
  '.bat',
  '.cmd',
  '.ps1',
  '.psm1',
  '.vbs',
  '.vbe',
  '.js',
  '.jse',
  '.wsf',
  '.wsh',
  '.msi',
  '.scr',
  '.cpl',
  '.hta',
  '.reg',
  '.lnk',
  '.url',
  '.pif',
  '.jar',
]);

export type OpenResult =
  | { ok: true; kind: 'url' | 'dir' | 'file'; target: string }
  | { ok: false; reason: 'not-found' | 'blocked' | 'spawn-failed'; target: string };

/** 是否是外部 URL(http/https;file:// 也认,但不再二次校验)。 */
export function isExternalUrl(text: string): boolean {
  return /^(https?:\/\/|file:\/\/)/i.test(text);
}

/** 剥掉 `:行:列` 后缀(只对非 URL 生效)。 */
export function stripLineSuffix(text: string): string {
  return isExternalUrl(text) ? text : text.replace(LINE_SUFFIX, '');
}

/** 起一个分离的打开器;失败只回调不抛(点击不该让 TUI 崩)。 */
function launch(cmd: string, args: string[]): boolean {
  try {
    const child = spawn(cmd, args, {
      stdio: 'ignore',
      windowsHide: true,
      // 分离交给 `start` / `explorer` 自己,这里不设 detached(detached 在无控制台时会让
      // powershell 这类子进程启动即退,见 orchestrator/terminal.ts 的实测记录)。
    });
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** 平台对应的"用默认程序打开"命令。目录在 Windows 上必须走 explorer,start 对目录行为会被 cmd 重解析。 */
function openerFor(target: string, isDir: boolean): { cmd: string; args: string[] } {
  if (platform === 'win32') {
    if (isDir) return { cmd: 'explorer.exe', args: [target] };
    // 第一个空参数是 start 的窗口标题占位(见文件头注释)。
    return { cmd: 'cmd.exe', args: ['/c', 'start', '', target] };
  }
  if (platform === 'darwin') return { cmd: 'open', args: [target] };
  return { cmd: 'xdg-open', args: [target] };
}

/**
 * 打开一个路径或 URL。
 *
 * @param raw  正文里被点中的原始文本(可带 `:行:列` 后缀、可含首尾引号/反引号)
 * @param opts.cwd 相对路径的解析基准;默认进程 cwd(`/cd` 会同步改它)
 */
export function openExternal(raw: string, opts: { cwd?: string } = {}): OpenResult {
  const trimmed = raw.trim().replace(/^[`'"]+|[`'"]+$/g, '');
  if (!trimmed) return { ok: false, reason: 'not-found', target: trimmed };

  if (isExternalUrl(trimmed)) {
    const { cmd, args } = openerFor(trimmed, false);
    return launch(cmd, args)
      ? { ok: true, kind: 'url', target: trimmed }
      : { ok: false, reason: 'spawn-failed', target: trimmed };
  }

  const stripped = stripLineSuffix(trimmed);
  const abs = isAbsolute(stripped) ? stripped : resolve(opts.cwd ?? process.cwd(), stripped);
  if (!existsSync(abs)) return { ok: false, reason: 'not-found', target: abs };

  let isDir = false;
  try {
    isDir = statSync(abs).isDirectory();
  } catch {
    return { ok: false, reason: 'not-found', target: abs };
  }
  if (!isDir && EXECUTABLE_EXT.has(extname(abs).toLowerCase())) {
    return { ok: false, reason: 'blocked', target: abs };
  }

  const { cmd, args } = openerFor(abs, isDir);
  if (!launch(cmd, args)) return { ok: false, reason: 'spawn-failed', target: abs };
  return { ok: true, kind: isDir ? 'dir' : 'file', target: abs };
}
