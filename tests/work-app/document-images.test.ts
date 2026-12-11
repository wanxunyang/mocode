/// <reference lib="dom" />
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { documentImageTarget, readDocumentImage } from '../../packages/work-app/src/document-images.js';
import { loadDocumentImages, localDocumentImageSource } from '../../packages/work-app/src/renderer/doc-images.js';
import { renderMarkdown } from '../../packages/work-app/src/renderer/markdown.js';

function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mocode-document-images-'));
  return run(root).finally(() => fs.rmSync(root, { recursive: true, force: true }));
}

test('Markdown 本地图片保留逻辑路径，远程图片与危险协议不走文件读取', () => {
  const html = renderMarkdown(
    ['![架构](./figs/architecture.svg)', '![远程](https://example.com/a.png)', '![脚本](javascript:alert(1))'].join(
      '\n\n',
    ),
  );
  assert.match(html, /data-doc-image="\.\/figs\/architecture\.svg"/);
  assert.match(html, /src="https:\/\/example\.com\/a\.png"/);
  assert.doesNotMatch(html, /javascript:/);
  assert.equal(localDocumentImageSource('./%E6%9E%B6%E6%9E%84.svg?v=1#diagram'), './架构.svg');
  assert.equal(localDocumentImageSource('C:\\docs\\diagram.svg'), 'C:\\docs\\diagram.svg');
  assert.equal(localDocumentImageSource('data:image/svg+xml;base64,AAAA'), null);
});

test('相对图片按文档目录解析，目录外与不支持格式被拒绝', () =>
  withRoot(async (root) => {
    const docDir = path.join(root, 'docs');
    fs.mkdirSync(path.join(docDir, 'figs'), { recursive: true });
    const documentPath = path.join(docDir, 'design.md');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"></svg>';
    fs.writeFileSync(path.join(docDir, 'figs', 'architecture.svg'), svg);
    fs.writeFileSync(path.join(root, 'outside.svg'), svg);
    assert.equal(
      documentImageTarget(documentPath, './figs/architecture.svg'),
      path.join(docDir, 'figs', 'architecture.svg'),
    );
    assert.deepEqual(await readDocumentImage(documentPath, './figs/architecture.svg'), {
      dataUrl: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
    });
    assert.deepEqual(await readDocumentImage(documentPath, '../outside.svg'), { error: 'outside' });
    assert.deepEqual(await readDocumentImage(documentPath, './design.md'), { error: 'unsupported' });
    assert.deepEqual(await readDocumentImage(documentPath, './missing.svg'), { error: 'read_failed' });
  }));

test('图片异步加载成功回填，失败保留可读 alt，断开的旧节点不回填', async () => {
  const images = ['./ok.svg', './missing.svg', './old.svg'].map((source) => ({
    dataset: { docImage: source, docImageError: undefined as string | undefined },
    alt: source,
    isConnected: source !== './old.svg',
    src: '',
    removeAttribute(name: string) {
      if (name === 'data-doc-image-error') delete this.dataset.docImageError;
    },
  })) as unknown as HTMLImageElement[];
  const root = { querySelectorAll: () => images } as unknown as ParentNode;
  const calls: string[] = [];
  await loadDocumentImages(root, 'docs/design.md', async (_documentPath, source) => {
    calls.push(source);
    return source === './ok.svg' ? { dataUrl: 'data:image/svg+xml;base64,AAAA' } : { error: 'read_failed' };
  });
  // Windows 短字符串按区域排序，比较集合而不绑定其字典序。
  assert.deepEqual(new Set(calls), new Set(['./ok.svg', './missing.svg', './old.svg']));
  assert.equal(images[0]!.src, 'data:image/svg+xml;base64,AAAA');
  assert.equal(images[1]!.dataset.docImageError, 'true');
  assert.match(images[1]!.alt, /图片无法加载/);
  assert.equal(images[2]!.src, '');
  assert.equal(images[2]!.dataset.docImageError, undefined);
});
