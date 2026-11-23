/**
 * 文件树的建树与分层渲染 —— 纯函数、无 DOM 依赖，可单独验证。
 *
 * 为什么单独成一个模块：面板现在要**列出全部文件**（不再有 5000 的上限），十万级文件
 * 一次性铺成 DOM 会把渲染进程卡死。因此树改成两级：
 *   1. `buildFileTreeIndex` 把拍平路径一次建成「目录 → 直接子目录 / 直接文件」索引；
 *   2. `treeChildrenHtml` 只铺**某一层**的子项，收起的目录只留一个空 `<details>`，
 *      展开时才铺它的下一层。
 * 建索引与铺 markup 都不碰 DOM，所以这层逻辑能在 node 里直接跑断言。
 */
import { compareProjectFilePaths } from '../file-priority.js';

/** 一个目录的直接内容；path 是相对项目根的目录路径，根是空串。 */
export interface DirEntry {
  dirs: string[];
  files: string[];
}

export type FileTreeIndex = Map<string, DirEntry>;

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' };
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]!);
}

function baseName(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut < 0 ? path : path.slice(cut + 1);
}

/**
 * 拍平路径列表 → 目录索引。每层的目录与文件各自按统一优先级排好（源码优先、`.xxx` 沉底），
 * 所以后续铺 markup 时不需要再排序。
 */
export function buildFileTreeIndex(files: readonly string[]): FileTreeIndex {
  const index: FileTreeIndex = new Map();
  // 去重只在建索引时用 Set：直接往数组里 includes 是 O(n²)，大目录（几千个同级文件）会明显卡。
  const dirSeen = new Map<string, Set<string>>();
  const ensure = (path: string): DirEntry => {
    let entry = index.get(path);
    if (!entry) {
      entry = { dirs: [], files: [] };
      index.set(path, entry);
    }
    return entry;
  };
  ensure('');
  for (const file of files) {
    if (!file) continue;
    const parts = file.split('/');
    let dir = '';
    for (let position = 0; position < parts.length - 1; position += 1) {
      const child = dir ? `${dir}/${parts[position]}` : parts[position];
      const parent = ensure(dir);
      let seen = dirSeen.get(dir);
      if (!seen) {
        seen = new Set();
        dirSeen.set(dir, seen);
      }
      if (!seen.has(child)) {
        seen.add(child);
        parent.dirs.push(child);
      }
      ensure(child);
      dir = child;
    }
    ensure(dir).files.push(file);
  }
  for (const entry of index.values()) {
    entry.dirs.sort(compareProjectFilePaths);
    entry.files.sort(compareProjectFilePaths);
  }
  return index;
}

/**
 * 单链压缩：沿「只有一个子目录、且自己没有文件」的链条一路下潜，
 * 返回链条末端（真正有内容的目录）与合并后的显示名 —— 与 VS Code 的文件树一致。
 * 根目录也会被压缩：整个项目都在 `src/` 下时，根就显示成 `src`。
 */
export function compressDir(index: FileTreeIndex, dirPath: string): { tip: string; label: string } {
  let tip = dirPath;
  let label = dirPath ? baseName(dirPath) : '';
  for (;;) {
    const entry = index.get(tip);
    if (!entry || entry.files.length || entry.dirs.length !== 1) break;
    const child = entry.dirs[0];
    tip = child;
    label = label ? `${label}/${baseName(child)}` : baseName(child);
  }
  return { tip, label };
}

/**
 * 铺 `dirPath` 这一层的子项：目录（可折叠）在前，文件在后。
 *
 * 只有 `openPaths` 里记着的目录才**同时铺它的下一层**；其余目录留一个空的 `<details>`，
 * 等用户展开时由调用方补（见 renderer 的 toggle 监听）。`data-tip` / `data-depth` /
 * `data-rendered` 是懒渲染要用的：展开时据此知道该铺哪一层、铺过没有。
 */
export function treeChildrenHtml(index: FileTreeIndex, dirPath: string, depth: number, openPaths: Set<string>, baseRoot: string): string {
  const entry = index.get(dirPath);
  if (!entry) return '';
  const base = escapeHtml(baseRoot);
  let html = '';
  for (const dir of entry.dirs) {
    const { tip, label } = compressDir(index, dir);
    const open = openPaths.has(dir);
    const nested = open ? treeChildrenHtml(index, tip, depth + 1, openPaths, baseRoot) : '';
    html += `<details class="tree-dir"${open ? ' open data-rendered="1"' : ''} data-path="${escapeHtml(dir)}" data-tip="${escapeHtml(tip)}" data-depth="${depth}" data-path-base="${base}" data-path-kind="directory" style="--depth:${depth}"><summary>${escapeHtml(label)}</summary>${nested}</details>`;
  }
  for (const file of entry.files) {
    html += `<button class="inspector-row tree-file" data-action="file" data-path="${escapeHtml(file)}" data-path-base="${base}" data-path-kind="file" style="--depth:${depth}">${escapeHtml(baseName(file))}</button>`;
  }
  return html;
}