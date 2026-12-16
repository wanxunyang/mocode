/**
 * inspect 截图上的 ref 标记(set-of-marks)。
 *
 * 纯函数层:把 inspect 已经算好的元素矩形映射到截图像素,并在图上画出边框 + ref 标签,
 * 模型直接读图上的编号,不必拿文本里的坐标表和画面自己对齐。只做 RGBA 缓冲区操作,
 * 不碰屏幕/进程,可离线单测。
 */
import type { PngImage } from './screen-pipeline.js';

export interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MarkBox {
  label: string;
  rect: PixelRect;
}

/** 元素物理矩形 → 截图像素矩形;元素中心不在图内(副屏 / 被裁掉)返回 null。 */
export function markRectForElement(
  rect: PixelRect,
  geometry: { physW: number; physH: number; originX: number; originY: number },
  imgW: number,
  imgH: number,
): PixelRect | null {
  if (geometry.physW <= 0 || geometry.physH <= 0) return null;
  if (rect.w <= 0 || rect.h <= 0) return null;
  const x0 = ((rect.x - geometry.originX) / geometry.physW) * imgW;
  const y0 = ((rect.y - geometry.originY) / geometry.physH) * imgH;
  const x1 = ((rect.x + rect.w - geometry.originX) / geometry.physW) * imgW;
  const y1 = ((rect.y + rect.h - geometry.originY) / geometry.physH) * imgH;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  if (cx < 0 || cx >= imgW || cy < 0 || cy >= imgH) return null;
  const x = Math.max(0, Math.floor(x0));
  const y = Math.max(0, Math.floor(y0));
  const xEnd = Math.min(imgW, Math.ceil(x1));
  const yEnd = Math.min(imgH, Math.ceil(y1));
  return { x, y, w: Math.max(1, xEnd - x), h: Math.max(1, yEnd - y) };
}

// ── 5×7 点阵字形(只需 ref 会出现的字符:e 与 0-9)──────────────────────

const GLYPH_W = 5;
const GLYPH_H = 7;
const GLYPHS: Record<string, readonly string[]> = {
  e: ['00000', '00000', '01110', '10001', '11111', '10000', '01110'],
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
};

function putPixel(
  data: Buffer,
  imgW: number,
  imgH: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
): void {
  if (x < 0 || y < 0 || x >= imgW || y >= imgH) return;
  const i = (y * imgW + x) * 4;
  data[i] = r;
  data[i + 1] = g;
  data[i + 2] = b;
  data[i + 3] = 255;
}

function fillRect(data: Buffer, imgW: number, imgH: number, rect: PixelRect, r: number, g: number, b: number): void {
  for (let y = rect.y; y < rect.y + rect.h; y++) {
    for (let x = rect.x; x < rect.x + rect.w; x++) putPixel(data, imgW, imgH, x, y, r, g, b);
  }
}

function strokeRect(data: Buffer, imgW: number, imgH: number, rect: PixelRect, r: number, g: number, b: number): void {
  const xEnd = rect.x + rect.w - 1;
  const yEnd = rect.y + rect.h - 1;
  for (let x = rect.x; x <= xEnd; x++) {
    putPixel(data, imgW, imgH, x, rect.y, r, g, b);
    putPixel(data, imgW, imgH, x, yEnd, r, g, b);
  }
  for (let y = rect.y; y <= yEnd; y++) {
    putPixel(data, imgW, imgH, rect.x, y, r, g, b);
    putPixel(data, imgW, imgH, xEnd, y, r, g, b);
  }
}

/** 在 (x, y) 画一个深底白字的 ref 标签;越界自动收回图内。 */
function drawLabel(data: Buffer, imgW: number, imgH: number, label: string, x: number, y: number, scale: number): void {
  const chars = [...label].filter((c) => GLYPHS[c] !== undefined);
  if (chars.length === 0) return;
  const pad = scale;
  const tagW = (chars.length * (GLYPH_W + 1) - 1) * scale + pad * 2;
  const tagH = GLYPH_H * scale + pad * 2;
  const tx = Math.max(0, Math.min(Math.max(0, imgW - tagW), x));
  const ty = Math.max(0, Math.min(Math.max(0, imgH - tagH), y));
  fillRect(data, imgW, imgH, { x: tx, y: ty, w: tagW, h: tagH }, 20, 20, 20);
  chars.forEach((c, ci) => {
    const rows = GLYPHS[c];
    for (let ry = 0; ry < GLYPH_H; ry++) {
      for (let rx = 0; rx < GLYPH_W; rx++) {
        if (rows[ry][rx] !== '1') continue;
        fillRect(
          data,
          imgW,
          imgH,
          {
            x: tx + pad + (ci * (GLYPH_W + 1) + rx) * scale,
            y: ty + pad + ry * scale,
            w: scale,
            h: scale,
          },
          255,
          255,
          255,
        );
      }
    }
  });
}

/** 克隆一张图,给每个 mark 画黄色边框 + 左上角 ref 标签;原图不变。 */
export function annotateMarks(img: PngImage, marks: readonly MarkBox[]): PngImage {
  const out: PngImage = { width: img.width, height: img.height, data: Buffer.from(img.data) };
  if (marks.length === 0) return out;
  const scale = Math.max(1, Math.round(img.width / 520));
  for (const mark of marks) {
    strokeRect(out.data, out.width, out.height, mark.rect, 255, 196, 0);
    drawLabel(out.data, out.width, out.height, mark.label, mark.rect.x, mark.rect.y, scale);
  }
  return out;
}
