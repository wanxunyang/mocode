import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export type DocumentImageResult = { dataUrl?: string; error?: string };

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};
const MAX_DOCUMENT_IMAGE_BYTES = 8 * 1024 * 1024;

/** 本地图片只能落在已打开文档的目录树下；显式绝对路径沿用文件预览的既有能力。 */
export function documentImageTarget(documentPath: string, source: string): string | null {
  if (path.isAbsolute(source)) return path.resolve(source);
  if (!path.isAbsolute(documentPath) || source.startsWith('/') || source.startsWith('\\')) return null;
  const target = path.resolve(path.dirname(documentPath), source);
  const relative = path.relative(path.dirname(documentPath), target);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? target : null;
}

/** 只读白名单中的图片，先 stat 限大小，避免大文件把主进程或 IPC 堵住。 */
export async function readDocumentImage(documentPath: string, source: string): Promise<DocumentImageResult> {
  const target = documentImageTarget(documentPath, source);
  if (!target) return { error: 'outside' };
  const mime = IMAGE_MIME[path.extname(target).toLowerCase()];
  if (!mime) return { error: 'unsupported' };
  try {
    const info = await stat(target);
    if (!info.isFile()) return { error: 'read_failed' };
    if (info.size > MAX_DOCUMENT_IMAGE_BYTES) return { error: 'too_large' };
    const data = await readFile(target);
    // SVG 只进入 <img> 图片上下文，不当 HTML 插入；其中脚本不会执行。
    return { dataUrl: `data:${mime};base64,${data.toString('base64')}` };
  } catch {
    return { error: 'read_failed' };
  }
}
