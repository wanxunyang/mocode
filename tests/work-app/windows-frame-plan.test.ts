/**
 * WM_NCCALCSIZE 的客户区矩形计算。
 *
 * 为什么值得单测：这段逻辑实跑在一个 Win32 窗口过程回调里，那里抛异常会让整个应用
 * 以 0xc000041d 直接消失（2026-11-25 连炸三次）。所以真正的调用点已经尽量不做事，
 * 把所有分支判断都收到这个纯函数里；这里覆盖的每个「返回 null」都是一条**不该动手**的路径。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { planFrameRect, type Rect } from '../../packages/work-app/src/windows-window-frame.js';

const rect = (left: number, top: number, right: number, bottom: number): Rect => ({ left, top, right, bottom });

test('客户区正好贴满建议范围时不动手：算完还是同一个矩形', () => {
  const proposed = rect(0, 0, 1000, 700);
  // 只收不放：客户区已经贴着建议范围，往外扩也没有余量，结果与现状相同。
  assert.equal(
    planFrameRect({ proposed, client: proposed, zoomed: false, taskbarCanReveal: false, work: null, frame: 8 }),
    null,
  );
});

test('客户区被内缩时向外扩到包含原生缩放边框，上下沿也一起补', () => {
  const proposed = rect(0, 0, 1000, 700);
  const client = rect(20, 10, 960, 680);
  const fitted = planFrameRect({ proposed, client, zoomed: false, taskbarCanReveal: false, work: null, frame: 8 });
  assert.deepEqual(fitted, rect(8, 10, 992, 692));
});

test('算完和当前客户区一致时返回 null：调用点不该白改一次窗口', () => {
  const proposed = rect(0, 0, 1000, 700);
  const client = rect(8, 0, 992, 692);
  assert.equal(planFrameRect({ proposed, client, zoomed: false, taskbarCanReveal: false, work: null, frame: 8 }), null);
});

test('最大化且任务栏不可让位时完全不动手', () => {
  const proposed = rect(0, 0, 1920, 1040);
  const client = rect(0, 0, 1920, 1040);
  const work = rect(0, 0, 1920, 1000);
  assert.equal(planFrameRect({ proposed, client, zoomed: true, taskbarCanReveal: false, work, frame: 8 }), null);
});

test('最大化且工作区可用时铺满工作区（任务栏那 40px 必须留着）', () => {
  const proposed = rect(0, 0, 1920, 1040);
  const client = rect(0, 0, 1920, 1040);
  const work = rect(0, 0, 1920, 1000);
  assert.deepEqual(planFrameRect({ proposed, client, zoomed: true, taskbarCanReveal: true, work, frame: 8 }), work);
});

test('最大化但工作区比建议范围还大时不接管：那是系统在全屏或做动画', () => {
  const proposed = rect(0, 0, 1920, 1000);
  const client = rect(0, 0, 1920, 1000);
  const work = rect(0, 0, 1920, 1040);
  assert.equal(planFrameRect({ proposed, client, zoomed: true, taskbarCanReveal: true, work, frame: 8 }), null);
});

test('最大化时工作区与客户区一致就返回 null', () => {
  const work = rect(0, 0, 1920, 1000);
  assert.equal(
    planFrameRect({ proposed: work, client: work, zoomed: true, taskbarCanReveal: true, work, frame: 8 }),
    null,
  );
});

test('副屏负坐标扫过整个客户区也不产生 NaN 或越界', () => {
  const proposed = rect(-1920, -200, 0, 900);
  const client = rect(-1900, -190, -20, 890);
  const fitted = planFrameRect({ proposed, client, zoomed: false, taskbarCanReveal: false, work: null, frame: 8 });
  assert.deepEqual(fitted, rect(-1912, -190, -8, 892));
});

test('客户区与建议范围完全重合时不改：跨屏拖动时每帧都会走到这里', () => {
  const proposed = rect(-1920, -200, 0, 900);
  assert.equal(
    planFrameRect({ proposed, client: proposed, zoomed: false, taskbarCanReveal: false, work: null, frame: 8 }),
    null,
  );
});
