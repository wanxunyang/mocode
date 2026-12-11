export type DocumentImageResult = { dataUrl?: string; error?: string };
export type ReadDocumentImage = (documentPath: string, imagePath: string) => Promise<DocumentImageResult>;

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico']);

/** 只把本地图片交给 IPC；远端 URL 和应用内 dataURL 保持原样。 */
export function localDocumentImageSource(source: string): string | null {
  const src = source.trim();
  if (!src || /^(?:https?:|data:image\/)/i.test(src)) return null;
  // Windows 绝对路径是本地路径，其它 URI scheme 一律不由文件 IPC 处理。
  if (!/^[A-Za-z]:[\\/]/.test(src) && /^[a-z][a-z\d+.-]*:/i.test(src)) return null;
  if (src.startsWith('//')) return null;
  const clean = src.split('#')[0]!.split('?')[0]!;
  const extension = clean.slice(clean.lastIndexOf('.')).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(extension)) return null;
  try { return decodeURIComponent(clean); } catch { return null; }
}

/** 最多并发读四张，避免一篇多图文档同时把大图片塞进 IPC。 */
export async function loadDocumentImages(
  root: ParentNode,
  documentPath: string,
  readImage: ReadDocumentImage,
): Promise<void> {
  const images = Array.from(root.querySelectorAll<HTMLImageElement>('img[data-doc-image]'));
  let cursor = 0;
  const loadNext = async (): Promise<void> => {
    while (cursor < images.length) {
      const image = images[cursor++]!;
      const source = image.dataset.docImage;
      if (!source) continue;
      const result: DocumentImageResult = await readImage(documentPath, source).catch(() => ({ error: 'read_failed' }));
      // 切换文档后旧节点已断开，旧 IPC 不得回填新稿。
      if (!image.isConnected || image.dataset.docImage !== source) continue;
      if (result.dataUrl) {
        image.src = result.dataUrl;
        image.removeAttribute('data-doc-image-error');
      } else {
        image.dataset.docImageError = 'true';
        image.alt = `${image.alt || source}（图片无法加载）`;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, images.length) }, loadNext));
}
