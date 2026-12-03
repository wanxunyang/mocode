// ripgrep 子进程客户端:grep 工具的快速路径。
//
// 为什么不是 Node 逐文件读:fast-glob 枚举 + readFile 全量进内存 + 逐行正则是串行的,
// .venv / node_modules 这类目录能把一次全库 grep 拖到 7 分钟以上(Windows Defender 还会
// 对每个被读文件再扫一遍)。ripgrep 是流式并行目录遍历,默认尊重 .gitignore、跳过二进制
// 与隐藏目录,速度快一到两个数量级。二进制随 @vscode/ripgrep 按平台安装,不依赖用户 PATH。
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { IGNORE } from './constants.js';
import { getSandboxRoot, isInsideRoot, isStrictSandbox } from '../sandbox/index.js';

const require = createRequire(import.meta.url);
const isWin = process.platform === 'win32';

/** stdout 采集上限，超出即杀进程并标 truncated。 */
const MAX_RG_OUTPUT_BYTES = 8 * 1024 * 1024;

export interface RgLineEvent {
  line: number;
  text: string;
}
export interface RgFileEvents {
  path: string;
  matches: RgLineEvent[];
  contexts: RgLineEvent[];
}

export type RgResult =
  | { status: 'ok'; files: RgFileEvents[]; scanned: number; truncated: boolean }
  | { status: 'paths'; paths: string[]; truncated: boolean }
  | { status: 'no-match'; scanned: number; truncated: boolean }
  | { status: 'regex_error'; message: string }
  | { status: 'aborted' }
  | { status: 'unavailable' };

export interface RgParams {
  pattern: string;
  /** fast-glob 口径的 glob;**\/* 视为不限定。 */
  glob: string;
  context: number;
  /** 启用 -l 后按命中文件计费，达到上限后仍观察是否存在下一份文件。 */
  maxFiles?: number;
  /** 已收齐这么多命中后，下一份文件的结果不再需要。已返回文件保留完整行号。 */
  maxMatches?: number;
  /**
   * 放开 VCS ignore(.gitignore)。默认遵守 .gitignore(配合 --no-require-git,
   * 非 git 项目也生效)——.mocode/ 在 .gitignore 里,故模型用 glob 显式限定
   * `.mocode/...`(回捞压缩归档等)时必须置 true,否则 rg 一个文件都不搜,
   * 以 exit 2 "No files were searched" 收尾。仅在 glob 显式指向 .mocode 时开启,
   * 避免普通搜索意外扫入整个会话目录。
   */
  noIgnoreVcs?: boolean;
  /**
   * 搜索根(位置参数)。给绝对路径时可以搜工作区外:`-g` 只匹配相对 cwd 的路径,
   * 绝对 glob 传进去实测零命中,所以调用方必须把它拆成「根目录 + 相对 glob」。
   */
  searchRoot?: string;
}

/**
 * 定位 rg 可执行文件:MOCODE_RG_PATH 显式覆盖 → @vscode/ripgrep 随包二进制 → PATH 上的 rg。
 * 返 null = 三条路都没有,调用方应退 Node 兜底。
 */
export function resolveRgPath(): string | null {
  const override = process.env.MOCODE_RG_PATH;
  if (override && existsSync(override)) return override;
  try {
    const mod = require('@vscode/ripgrep') as { rgPath?: unknown };
    if (typeof mod.rgPath === 'string' && existsSync(mod.rgPath)) return mod.rgPath;
  } catch {
    // 可选依赖没装上(如 --no-optional / 不支持的平台),落到 PATH 探测。
  }
  const probe = spawnSync(isWin ? 'rg.exe' : 'rg', ['--version'], { stdio: 'ignore', windowsHide: true });
  return probe.status === 0 ? (isWin ? 'rg.exe' : 'rg') : null;
}

// 异步树杀:spawnSync('taskkill') 会同步阻塞事件循环(扫树期间流式渲染/并行工具停摆)。
// 两处调用都是 fire-and-forget(结果由 close 事件收口,finish 有 settled 守卫)。
function killTree(child: ReturnType<typeof spawn>): void {
  try {
    if (isWin && child.pid != null) {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        // 进程已退出或终止失败,尽力而为。
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // 进程已退出或终止失败,尽力而为。
  }
}

/** 去掉 rg 路径前缀 ./ 并把反斜杠归一为 /(与旧 fast-glob 输出口径一致)。 */
function normalizePath(p: string): string {
  return p.replace(/^\.[\\/]/, '').replace(/\\/g, '/');
}

/**
 * 跑一次 ripgrep，收集每文件的行事件或 NUL 分隔的命中文件路径。
 * 进程起不来 → unavailable;非法正则 → regex_error;signal 中止 → aborted。
 */
export function runRipgrep(params: RgParams, signal?: AbortSignal): Promise<RgResult> {
  if (signal?.aborted) return Promise.resolve({ status: 'aborted' });
  const rgPath = resolveRgPath();
  if (!rgPath) return Promise.resolve({ status: 'unavailable' });

  const cwd = getSandboxRoot() ?? process.cwd();
  const maxFiles = params.maxFiles;
  const pathsOnly = maxFiles !== undefined;
  // --no-require-git:rg 默认只在 git 仓库内才读 .gitignore;加上后非 git 项目的 .gitignore
  // 同样生效(实测不加时 ignored/ 会被扫到)。
  const args = [
    ...(pathsOnly ? ['--no-json', '--files-with-matches', '--null', '--color', 'never'] : ['--json']),
    '--hidden',
    '--no-require-git',
    '--path-separator',
    '/',
  ];
  // glob 显式指向 gitignore 内的 .mocode(回捞压缩归档等)时放开 VCS ignore。
  if (params.noIgnoreVcs) args.push('--no-ignore-vcs');
  if (!pathsOnly && params.context > 0) args.push('-C', String(params.context));
  if (params.glob && params.glob !== '**/*') args.push('-g', params.glob);
  for (const entry of IGNORE) args.push('-g', `!${entry}`);
  args.push('-e', params.pattern);
  // 位置参数 = 搜索根。用 `--` 收尾,避免以 - 开头的路径被当成 flag。
  if (params.searchRoot) args.push('--', params.searchRoot);

  return new Promise<RgResult>((resolve) => {
    const child = spawn(rgPath, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let settled = false;
    let collected = 0;
    let truncated = false;
    let stderr = '';
    let buffer = '';
    const byPath = new Map<string, RgFileEvents>();
    const matchedPaths = new Set<string>();
    let scanned = 0;
    let completeMatches = 0;

    const finish = (result: RgResult): void => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = (): void => {
      killTree(child);
      finish({ status: 'aborted' });
    };
    const stopCollecting = (): void => {
      truncated = true;
      buffer = '';
      killTree(child);
    };

    const handleRecord = (line: string): void => {
      if (maxFiles !== undefined) {
        const path = isWin ? normalizePath(line) : line.replace(/^\.\//, '');
        if ((isStrictSandbox() && !isInsideRoot(path)) || matchedPaths.has(path)) return;
        if (matchedPaths.size >= maxFiles) stopCollecting();
        else matchedPaths.add(path);
        return;
      }
      let evt: { type?: string; data?: Record<string, unknown> };
      try {
        evt = JSON.parse(line) as { type?: string; data?: Record<string, unknown> };
      } catch {
        return; // 末行被截断,忽略
      }
      const data = evt.data;
      if (!data) return;
      if (evt.type === 'summary') {
        // end 事件只来自命中文件；零命中时由 summary 区分「搜过」和「没有文件可搜」。
        const searches = (data.stats as { searches?: number } | undefined)?.searches;
        if (typeof searches === 'number') scanned = searches;
        return;
      }
      const pathText = (data.path as { text?: string } | undefined)?.text;
      if (typeof pathText !== 'string') return;
      if (evt.type === 'end') {
        scanned++;
        completeMatches += byPath.get(normalizePath(pathText))?.matches.length ?? 0;
        return;
      }
      if (evt.type !== 'match' && evt.type !== 'context') return;
      const lineNo = data.line_number;
      const linesText = (data.lines as { text?: string } | undefined)?.text;
      if (typeof lineNo !== 'number' || typeof linesText !== 'string') return;
      const path = normalizePath(pathText);
      let bucket = byPath.get(path);
      if (!bucket) {
        if (isStrictSandbox() && !isInsideRoot(path)) return;
        if (params.maxMatches !== undefined && completeMatches >= params.maxMatches) {
          stopCollecting();
          return;
        }
        bucket = { path, matches: [], contexts: [] };
        byPath.set(path, bucket);
      }
      const event: RgLineEvent = { line: lineNo, text: linesText.replace(/\r?\n$/, '') };
      if (evt.type === 'match') bucket.matches.push(event);
      else bucket.contexts.push(event);
    };

    child.stdout.setEncoding('utf8');
    const separator = pathsOnly ? '\0' : '\n';
    child.stdout.on('data', (chunk: string) => {
      if (settled || truncated) return;
      collected += Buffer.byteLength(chunk);
      if (collected > MAX_RG_OUTPUT_BYTES) {
        stopCollecting();
        return;
      }
      buffer += chunk;
      let idx: number;
      while (!truncated && (idx = buffer.indexOf(separator)) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        if (line) handleRecord(line);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (error) => {
      // ENOENT / EACCES / exec 格式错误 = 二进制不可用,交给 Node 兜底。
      const code = (error as { code?: string }).code;
      finish({ status: code === 'ENOENT' || code === 'EACCES' || code === 'ENOEXEC' ? 'unavailable' : 'aborted' });
    });
    child.on('close', (code) => {
      if (!pathsOnly && buffer.trim()) handleRecord(buffer.trim());
      // exit 2 + stderr = 正则/参数错误;无命中事件时按 regex_error 上报。
      if (code === 2 && byPath.size === 0 && matchedPaths.size === 0 && stderr.trim()) {
        const message = stderr.trim();
        // 过滤器把所有文件排除(典型:glob 指向 .gitignore 内的 .mocode 却没放开 ignore)
        // 不是正则错误——按无匹配处理,避免误导模型去改 pattern。
        //
        // 搜索根不存在/不可读也是 exit 2,但同样不是正则问题:报 regex_error 会让模型去改
        // pattern,而不是改 path —— 与「path 被静默丢弃」一样是误导方向。按无命中收尾。
        if (/No files were searched/i.test(message) || /IO error|No such file|os error 2|os error 3/i.test(message)) {
          finish(pathsOnly ? { status: 'paths', paths: [], truncated } : { status: 'no-match', scanned, truncated });
          return;
        }
        finish({ status: 'regex_error', message });
        return;
      }
      if (pathsOnly) {
        finish({ status: 'paths', paths: [...matchedPaths], truncated: truncated || (code !== 0 && code !== 1) });
        return;
      }
      if (byPath.size === 0) {
        finish({ status: 'no-match', scanned, truncated });
        return;
      }
      finish({ status: 'ok', files: [...byPath.values()], scanned, truncated: truncated || code !== 0 });
    });
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
