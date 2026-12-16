/**
 * inspect set-of-marks 标注(label ref 画在截图上)与动作后收尾判定(A4)的纯函数单测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { annotateMarks, markRectForElement } from '../../src/runtime/screen-marks.js';
import { shouldRetrySettle } from '../../src/runtime/wait-until.js';
import { decodePng, encodePng, type PngImage } from '../../src/runtime/screen-pipeline.js';

function dark(w: number, h: number): PngImage {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4 + 3] = 255;
  }
  return { width: w, height: h, data };
}

function pixel(img: PngImage, x: number, y: number): [number, number, number] {
  const i = (y * img.width + x) * 4;
  return [img.data[i], img.data[i + 1], img.data[i + 2]];
}

test('markRectForElement: 物理矩形按图像/物理比例换算,越界元素返回 null', () => {
  const g = { physW: 2000, physH: 1000, originX: 0, originY: 0 };
  // 物理右半屏 → 图上右半屏
  assert.deepEqual(markRectForElement({ x: 1000, y: 500, w: 200, h: 100 }, g, 1000, 500), {
    x: 500,
    y: 250,
    w: 100,
    h: 50,
  });
  // 中心在主屏外的元素(副屏)不标
  assert.equal(markRectForElement({ x: 2100, y: 10, w: 50, h: 50 }, g, 1000, 500), null);
  // 空矩形不标
  assert.equal(markRectForElement({ x: 10, y: 10, w: 0, h: 10 }, g, 1000, 500), null);
});

test('annotateMarks: 画黄色边框、不改原图,空 marks 原样返回', () => {
  const img = dark(200, 120);
  assert.deepEqual(annotateMarks(img, []), img);

  const out = annotateMarks(img, [{ label: 'e7', rect: { x: 20, y: 20, w: 60, h: 30 } }]);
  assert.notEqual(out.data, img.data);
  // 原图保持全黑
  assert.deepEqual(pixel(img, 20, 20), [0, 0, 0]);
  // 边框在左下角是黄色(左上角被 ref 标签的深底盖住)
  assert.deepEqual(pixel(out, 20, 49), [255, 196, 0]);
  // 标签画在边框内侧(深底 + 白字):标签区域存在非黑像素
  let hasWhite = false;
  for (let y = 20; y < 50; y++) {
    for (let x = 20; x < 90; x++) {
      const [r, g, b] = pixel(out, x, y);
      if (r === 255 && g === 255 && b === 255) hasWhite = true;
    }
  }
  assert.ok(hasWhite, 'ref label should draw white glyph pixels');
  // 标注后可编码回 PNG
  assert.ok(decodePng(encodePng(out)).width === 200);
});

test('shouldRetrySettle: 仅当有基准、低于阈值、预算内才重抓', () => {
  assert.equal(shouldRetrySettle(0.001, 1, 2, 0.005), true); // 首帧没变化 → 重抓
  assert.equal(shouldRetrySettle(0.001, 2, 2, 0.005), true);
  assert.equal(shouldRetrySettle(0.001, 3, 2, 0.005), false); // 预算用尽
  assert.equal(shouldRetrySettle(0.05, 1, 2, 0.005), false); // 已有变化不重抓
  assert.equal(shouldRetrySettle(undefined, 1, 2, 0.005), false); // 无基准(会话首帧)
  assert.equal(shouldRetrySettle(0.001, 1, 0, 0.005), false); // 关掉收尾
});
