/**
 * 记忆图谱的交互层（DOM）。
 *
 * 为什么与 memory-graph.ts 分开：布局 + SVG 生成是纯函数，能在 node 里直接断言；
 * 拖动/平移/缩放必须碰 DOM。混在一个文件里，纯函数测试就会被迫拉进 DOM 类型
 * （根 tsconfig 的 lib 里没有 DOM，tests/renderer 那套测试会直接编译不过）。
 *
 * 交互契约：
 *   - **拖节点**：只改这个节点的 transform 与相连的边，松手即固定，不会弹回原处；
 *   - **拖空白**：平移整张图（改 .mg-world 的 transform，世界坐标不动）；
 *   - **滚轮**：以光标为中心缩放（0.35x ～ 3x）；
 *   - **点节点**：选中并回调 onSelect；点空白：取消选中；
 *   - **悬停**：临时高亮相邻节点与边，不变更选中态。
 *
 * 拖动与点击必须分开：位移超过 DRAG_THRESHOLD 的 pointerup 不算点击，
 * 否则每次拖完都会顺手把右侧详情切到那个节点。
 */
import type { MemoryGraphInput, MemoryGraphPoint } from './memory-graph.js';

const MIN_ZOOM = 0.35;
const MAX_ZOOM = 3;
/** 位移超过这个像素数就算拖动，不再触发选中（触控板抖动也不会误判）。 */
const DRAG_THRESHOLD = 4;
/** 拖节点时留一点边距，避免把节点拖到画布外面找不回来。 */
const NODE_MARGIN = 18;

export interface MemoryGraphViewOptions {
  width?: number;
  height?: number;
  /** 选中变化（null = 取消选中）。右侧详情由调用方渲染。 */
  onSelect?: (nodeId: string | null) => void;
}

export interface MemoryGraphView {
  /** 程序化选中（右侧详情里点「关联实体」时用）。 */
  select(nodeId: string | null): void;
  /** 回到初始布局：清掉拖动结果与平移缩放。 */
  reset(): void;
  destroy(): void;
}

interface DragState {
  pointerId: number;
  nodeId: string;
  /** 按下时节点的世界坐标。 */
  origin: { x: number; y: number };
  /** 按下时的指针位置（viewBox 坐标）。 */
  start: { x: number; y: number };
  moved: boolean;
}

interface PanState {
  pointerId: number;
  start: { x: number; y: number };
  translate: { x: number; y: number };
  moved: boolean;
}

/**
 * 挂上交互。调用方保证 `svg` 里存在 `.mg-world`、`[data-node-id]` 与 `.mg-edge-group`，
 * 且节点的世界坐标以 `transform="translate(x y)"` 表示（见 memoryGraphSvg）。
 */
export function attachMemoryGraphView(
  svg: SVGSVGElement,
  input: MemoryGraphInput,
  layout: Map<string, MemoryGraphPoint>,
  options: MemoryGraphViewOptions = {},
): MemoryGraphView {
  const width = options.width ?? 960;
  const height = options.height ?? 560;
  const world = svg.querySelector<SVGGElement>('.mg-world');
  if (!world) throw new Error('memory graph: missing .mg-world');

  const initial = new Map(layout);
  const positions = new Map(layout);

  const nodeEls = new Map<string, SVGGElement>();
  svg.querySelectorAll<SVGGElement>('[data-node-id]').forEach((element) => {
    const id = element.dataset.nodeId;
    if (id) nodeEls.set(id, element);
  });
  const edgeEls = Array.from(svg.querySelectorAll<SVGGElement>('.mg-edge-group')).map((element) => ({
    from: element.dataset.edgeFrom ?? '',
    to: element.dataset.edgeTo ?? '',
    line: element.querySelector<SVGLineElement>('line'),
    label: element.querySelector<SVGTextElement>('text'),
    group: element,
  }));

  let translateX = 0;
  let translateY = 0;
  let zoom = 1;
  let selected: string | null = null;
  let drag: DragState | null = null;
  let pan: PanState | null = null;

  const applyWorld = (): void => {
    world.setAttribute(
      'transform',
      `translate(${translateX.toFixed(2)} ${translateY.toFixed(2)}) scale(${zoom.toFixed(3)})`,
    );
  };

  /** 客户端坐标 → viewBox 坐标。宽度 100% + 高度 auto 意味着矩形比例与 viewBox 一致，线性换算即可。 */
  const toViewBox = (event: { clientX: number; clientY: number }): { x: number; y: number } => {
    const rect = svg.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / Math.max(1, rect.width)) * width,
      y: ((event.clientY - rect.top) / Math.max(1, rect.height)) * height,
    };
  };
  const toWorld = (point: { x: number; y: number }): { x: number; y: number } => ({
    x: (point.x - translateX) / zoom,
    y: (point.y - translateY) / zoom,
  });

  const syncEdges = (nodeId?: string): void => {
    for (const edge of edgeEls) {
      if (nodeId && edge.from !== nodeId && edge.to !== nodeId) continue;
      const from = positions.get(edge.from);
      const to = positions.get(edge.to);
      if (!from || !to || !edge.line) continue;
      edge.line.setAttribute('x1', from.x.toFixed(1));
      edge.line.setAttribute('y1', from.y.toFixed(1));
      edge.line.setAttribute('x2', to.x.toFixed(1));
      edge.line.setAttribute('y2', to.y.toFixed(1));
      if (edge.label) {
        edge.label.setAttribute('x', ((from.x + to.x) / 2).toFixed(1));
        edge.label.setAttribute('y', ((from.y + to.y) / 2 - 3).toFixed(1));
      }
    }
  };

  const moveNode = (nodeId: string, x: number, y: number): void => {
    const clamped = {
      x: Math.min(width - NODE_MARGIN, Math.max(NODE_MARGIN, x)),
      y: Math.min(height - NODE_MARGIN, Math.max(NODE_MARGIN, y)),
    };
    positions.set(nodeId, clamped);
    nodeEls.get(nodeId)?.setAttribute('transform', `translate(${clamped.x.toFixed(1)} ${clamped.y.toFixed(1)})`);
    syncEdges(nodeId);
  };

  /**
   * 高亮：focus=null 时全部复原；有 focus 时只保留它和一跳邻居，其余降到 18% 透明度。
   * 选中态与悬停走同一个函数，区别只是调用方传的是 selected 还是临时 id。
   */
  const paint = (focus: string | null): void => {
    const related = new Set<string>();
    if (focus) {
      related.add(focus);
      for (const edge of edgeEls) {
        if (edge.from === focus) related.add(edge.to);
        if (edge.to === focus) related.add(edge.from);
      }
    }
    for (const [id, element] of nodeEls) {
      element.classList.toggle('is-selected', id === selected);
      element.classList.toggle('is-dim', focus !== null && !related.has(id));
    }
    for (const edge of edgeEls) {
      const touched = focus !== null && (edge.from === focus || edge.to === focus);
      edge.group.classList.toggle('is-active', touched);
      edge.group.classList.toggle('is-dim', focus !== null && !touched);
    }
  };

  const select = (nodeId: string | null): void => {
    selected = nodeId;
    paint(nodeId);
    options.onSelect?.(nodeId);
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    const target = (event.target as Element | null)?.closest?.('[data-node-id]');
    const viewBoxPoint = toViewBox(event);
    const nodeId = target instanceof Element ? target.getAttribute('data-node-id') : null;
    event.preventDefault();
    svg.setPointerCapture(event.pointerId);
    if (nodeId) {
      const current = positions.get(nodeId);
      drag = {
        pointerId: event.pointerId,
        nodeId,
        origin: current ? { x: current.x, y: current.y } : { x: 0, y: 0 },
        start: viewBoxPoint,
        moved: false,
      };
      nodeEls.get(nodeId)?.classList.add('is-dragging');
      svg.classList.add('is-dragging');
      return;
    }
    pan = {
      pointerId: event.pointerId,
      start: viewBoxPoint,
      translate: { x: translateX, y: translateY },
      moved: false,
    };
    svg.classList.add('is-panning');
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (drag && event.pointerId === drag.pointerId) {
      const point = toViewBox(event);
      const dx = point.x - drag.start.x;
      const dy = point.y - drag.start.y;
      if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      drag.moved = true;
      // 指针在 viewBox 坐标里移动，节点世界坐标要除掉 zoom。
      moveNode(drag.nodeId, drag.origin.x + dx / zoom, drag.origin.y + dy / zoom);
      return;
    }
    if (pan && event.pointerId === pan.pointerId) {
      const point = toViewBox(event);
      const dx = point.x - pan.start.x;
      const dy = point.y - pan.start.y;
      if (!pan.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      pan.moved = true;
      translateX = pan.translate.x + dx;
      translateY = pan.translate.y + dy;
      applyWorld();
      return;
    }
    // 未按下时悬停高亮；拖拽过程中不做（否则整屏闪）。
    if (event.buttons === 0) {
      const target = (event.target as Element | null)?.closest?.('[data-node-id]');
      const nodeId = target instanceof Element ? target.getAttribute('data-node-id') : null;
      paint(nodeId ?? selected);
    }
  };

  const finish = (event: PointerEvent): void => {
    if (drag && event.pointerId === drag.pointerId) {
      const nodeId = drag.nodeId;
      const moved = drag.moved;
      drag = null;
      nodeEls.get(nodeId)?.classList.remove('is-dragging');
      svg.classList.remove('is-dragging');
      if (svg.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId);
      // 没拖动 = 点击：选中；拖过就不改选中态（拖动不该顺手切换右侧详情）。
      if (!moved) select(nodeId);
      return;
    }
    if (pan && event.pointerId === pan.pointerId) {
      const moved = pan.moved;
      pan = null;
      svg.classList.remove('is-panning');
      if (svg.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId);
      if (!moved) select(null);
    }
  };

  const onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const point = toViewBox(event);
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom * Math.exp(-event.deltaY * 0.0015)));
    if (next === zoom) return;
    // 以光标为中心缩放：先换算光标下的世界坐标，再让它缩放后仍停在光标下。
    const anchor = toWorld(point);
    zoom = next;
    translateX = point.x - anchor.x * zoom;
    translateY = point.y - anchor.y * zoom;
    applyWorld();
  };

  const onPointerLeave = (): void => {
    if (!drag) paint(selected);
  };

  // 屏蔽浏览器默认的图片拖拽（SVG 里长按会触发）。
  const onDragStart = (event: DragEvent): void => event.preventDefault();

  svg.addEventListener('pointerdown', onPointerDown);
  svg.addEventListener('pointermove', onPointerMove);
  svg.addEventListener('pointerup', finish);
  svg.addEventListener('pointercancel', finish);
  svg.addEventListener('pointerleave', onPointerLeave);
  svg.addEventListener('wheel', onWheel, { passive: false });
  svg.addEventListener('dragstart', onDragStart);
  applyWorld();

  return {
    select,
    reset(): void {
      translateX = 0;
      translateY = 0;
      zoom = 1;
      applyWorld();
      for (const [id, point] of initial) moveNode(id, point.x, point.y);
      select(null);
    },
    destroy(): void {
      svg.removeEventListener('pointerdown', onPointerDown);
      svg.removeEventListener('pointermove', onPointerMove);
      svg.removeEventListener('pointerup', finish);
      svg.removeEventListener('pointercancel', finish);
      svg.removeEventListener('pointerleave', onPointerLeave);
      svg.removeEventListener('wheel', onWheel);
      svg.removeEventListener('dragstart', onDragStart);
    },
  };
}