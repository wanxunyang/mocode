/**
 * 记忆图谱的交互层（DOM）。
 *
 * 为什么与 memory-graph.ts / memory-graph-sim.ts 分开：那两个模块是纯函数（布局 + 物理），
 * 能在 node 里直接断言；拖动、平移、缩放、每帧同步必须碰 DOM。混在一起，
 * 纯函数测试就会被 DOM 类型拖进根 tsconfig（那里没有 DOM lib）。
 *
 * 交互契约：
 *   - **物理常驻**：每帧步进一次仿真，图会自己舒展、被扰动后带惯性晃回去，静止后停掉 rAF
 *     （静止的图不该白烧 CPU）；
 *   - **拖节点**：钉住这个节点，其余节点被弹簧真的拽着走；松手按指针速度给它一个初速度，
 *     于是整张图继续滑行一段才停 —— 这是「有动能」的手感来源；
 *   - **拖空白**：平移整张图（改 .mg-world 的 transform，世界坐标不动）；
 *   - **滚轮**：以光标为中心缩放（0.35x ～ 3x）；
 *   - **点节点**：选中并回调 onSelect；点空白：取消选中；
 *   - **悬停**：临时高亮相邻节点与边，不变更选中态。
 *
 * 拖动与点击必须分开：位移超过 DRAG_THRESHOLD 的 pointerup 不算点击，
 * 否则每次拖完都会顺手把右侧详情切到那个节点。
 */
import { GRAPH_HEIGHT, GRAPH_WIDTH, declutterLabels, labelOffsetY } from './memory-graph.js';
import type { MemoryGraphInput, MemoryGraphPoint } from './memory-graph.js';
import {
  ALPHA_MIN,
  createGraphSim,
  graphSimBounds,
  graphSimPositions,
  pinGraphSimNode,
  reheatGraphSim,
  releaseGraphSimNode,
  stepGraphSim,
  type GraphSim,
} from './memory-graph-sim.js';

const MIN_ZOOM = 0.35;
const MAX_ZOOM = 3;
/** 位移超过这个像素数就算拖动，不再触发选中（触控板抖动也不会误判）。 */
const DRAG_THRESHOLD = 4;
/**
 * 自动取景的边距（视口像素）。
 *
 * 图没有矩形边界（见 memory-graph-sim.ts 的 separate），尺寸由节点数与连线自然长出来。
 * 视口的 viewBox 也跟着容器的真实像素走（见 syncViewport），所以 1 个世界单位 = 1 CSS 像素，
 * 不会出现「固定 1200×760 的框 + 上下留白」那种一看就被框住的观感。
 * 用户一旦自己缩放或平移就停手（autoFit = false），不再抢镜头。
 */
const FIT_MARGIN = 40;
/** 自动取景最多放大到这么大：节点很少时没必要把两个球放到糊住屏幕。 */
const FIT_MAX_ZOOM = 1.6;
/** 自动取景最多缩到这么小：再小标签就糊成灰条，宁可让大盘溢出视口、靠拖空白浏览。 */
const FIT_MIN_ZOOM = 0.45;
/** 指针停下超过这个毫秒数再松手就不算甩动（就地落下，不要自己飞出去）。 */
const VELOCITY_WINDOW_MS = 90;
/**
 * 标签避让每几帧重算一次。
 *
 * 取 1（每帧都算）：位置每帧都在变，隔帧算就会在拖动时留下 1~3 帧的旧判定 ——
 * 实测能看到一两处标签互相压住，松手又自己散开，很跳。233 个实体时一次约 1ms，不值得省。
 */
const DECLUTTER_EVERY = 1;
/** 指针 px/ms 换算成每步位移的系数。 */
const FLING_SCALE = 12;

export interface MemoryGraphViewOptions {
  width?: number;
  height?: number;
  /** 选中变化（null = 取消选中）。右侧详情由调用方渲染。 */
  onSelect?: (nodeId: string | null) => void;
}

export interface MemoryGraphView {
  /** 程序化选中（右侧详情里点「关联实体」时用）。 */
  select(nodeId: string | null): void;
  /** 回到初始布局：清掉拖动结果与平移缩放，重新播一遍收敛动画。 */
  reset(): void;
  destroy(): void;
}

interface DragState {
  pointerId: number;
  nodeId: string;
  /** 按下时的指针位置（viewBox 坐标）。 */
  start: { x: number; y: number };
  /** 最近一次指针采样，用来算松手初速度。 */
  last: { x: number; y: number; at: number; vx: number; vy: number };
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
  const world = svg.querySelector<SVGGElement>('.mg-world');
  if (!world) throw new Error('memory graph: missing .mg-world');

  const initial = new Map(layout);
  // 仿真的画布尺寸只用来定"向心力的中心"，与视口无关（图没有边界，尺寸自己长）。
  const sim: GraphSim = createGraphSim(input, initial, {
    width: options.width ?? GRAPH_WIDTH,
    height: options.height ?? GRAPH_HEIGHT,
  });
  /**
   * 视口尺寸（CSS 像素）。viewBox 与它保持一致，于是 1 世界单位 = 1 像素：
   * 画面永远不会出现「1200×760 的框缩放到容器里、上下留两条白边」的观感。
   */
  let width = options.width ?? GRAPH_WIDTH;
  let height = options.height ?? GRAPH_HEIGHT;
  const radiusById = new Map(sim.ids.map((id, index) => [id, sim.radius[index]!]));

  const nodeEls = new Map<string, SVGGElement>();
  const labelEls = new Map<string, SVGTextElement>();
  svg.querySelectorAll<SVGGElement>('[data-node-id]').forEach((element) => {
    const id = element.dataset.nodeId;
    if (!id) return;
    nodeEls.set(id, element);
    const text = element.querySelector<SVGTextElement>('text');
    if (text) labelEls.set(id, text);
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
  let hovered: string | null = null;
  let drag: DragState | null = null;
  let pan: PanState | null = null;
  let frame = 0;
  let declutterTick = 0;
  let destroyed = false;
  /** 镜头是否跟随内容。用户一旦自己缩放/平移就交还控制权，不再抢镜头。 */
  let autoFit = true;

  const applyWorld = (): void => {
    world.setAttribute(
      'transform',
      `translate(${translateX.toFixed(2)} ${translateY.toFixed(2)}) scale(${zoom.toFixed(3)})`,
    );
  };

  /**
   * 视口同步：viewBox 与容器像素尺寸一致。
   *
   * 这是「别固定死一块长方形区域」的关键 —— 之前 viewBox 恒为 1200×760，再靠
   * preserveAspectRatio 塞进容器，比例一不符就出现两条白边，看起来永远像"框里的图"。
   * 现在 viewBox 就是容器本身，坐标 1:1，图在整块空间里自由生长（也自由溢出，靠平移看）。
   */
  const syncViewport = (): void => {
    const rect = svg.getBoundingClientRect();
    const nextWidth = Math.max(160, Math.round(rect.width));
    const nextHeight = Math.max(160, Math.round(rect.height));
    if (nextWidth === width && nextHeight === height) return;
    width = nextWidth;
    height = nextHeight;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    // 向心力中心也跟着视口走：图围绕"看得见的中间"生长，而不是围绕一个写死的 1200×760。
    sim.width = width;
    sim.height = height;
    if (autoFit) fitToContent();
    kick();
  };

  /**
   * 自动取景：按内容包围盒反推平移与缩放，让整张图落在视口里。
   *
   * 图没有矩形边界（见 memory-graph-sim.ts 的 separate），尺寸由节点数与连线自然长出来，
   * 所以「画布」必须跟着内容走，而不是把内容塞进一个固定方框 —— 后者正是之前
   * 节点排成四边贴合方阵的原因。
   *
   * 缩放下限保到 0.45：再小标签就糊成灰条了。大盘（几百个实体）因此会超出视口，
   * 拖空白平移即可 —— 这也是 Neo4j 那种浏览器的做法。
   */
  const fitToContent = (): void => {
    const bounds = graphSimBounds(sim);
    const contentWidth = Math.max(1, bounds.maxX - bounds.minX);
    const contentHeight = Math.max(1, bounds.maxY - bounds.minY);
    const fit = Math.min(
      (width - FIT_MARGIN * 2) / contentWidth,
      (height - FIT_MARGIN * 2) / contentHeight,
    );
    const targetZoom = Math.min(FIT_MAX_ZOOM, Math.max(FIT_MIN_ZOOM, fit));
    zoom = targetZoom;
    translateX = width / 2 - ((bounds.minX + bounds.maxX) / 2) * targetZoom;
    translateY = height / 2 - ((bounds.minY + bounds.maxY) / 2) * targetZoom;
    applyWorld();
  };

  /**
   * 客户端坐标 → viewBox 坐标。
   *
   * viewBox 与容器像素一致（见 syncViewport），所以这是一次纯线性换算；
   * 仍然留 rect 兜底，因为视口同步要等下一帧 ResizeObserver，
   * 尺寸变化的第一时间拖拽不能错位。
   */
  const toViewBox = (event: { clientX: number; clientY: number }): { x: number; y: number } => {
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    return {
      x: ((event.clientX - rect.left) / rect.width) * width,
      y: ((event.clientY - rect.top) / rect.height) * height,
    };
  };
  const toWorld = (point: { x: number; y: number }): { x: number; y: number } => ({
    x: (point.x - translateX) / zoom,
    y: (point.y - translateY) / zoom,
  });

  const syncEdges = (nodeId?: string): void => {
    for (const edge of edgeEls) {
      if (nodeId && edge.from !== nodeId && edge.to !== nodeId) continue;
      const fromIndex = sim.index.get(edge.from);
      const toIndex = sim.index.get(edge.to);
      if (fromIndex === undefined || toIndex === undefined || !edge.line) continue;
      const fromX = sim.x[fromIndex]!;
      const fromY = sim.y[fromIndex]!;
      const toX = sim.x[toIndex]!;
      const toY = sim.y[toIndex]!;
      edge.line.setAttribute('x1', fromX.toFixed(1));
      edge.line.setAttribute('y1', fromY.toFixed(1));
      edge.line.setAttribute('x2', toX.toFixed(1));
      edge.line.setAttribute('y2', toY.toFixed(1));
      if (edge.label) {
        edge.label.setAttribute('x', ((fromX + toX) / 2).toFixed(1));
        edge.label.setAttribute('y', ((fromY + toY) / 2 - 3).toFixed(1));
      }
    }
  };

  /** 标签避让 + 内侧朝向：位置每帧都在变，所以朝向与「该不该显示」也必须复算。 */
  const syncLabels = (): void => {
    const positions = graphSimPositions(sim);
    const visible = declutterLabels(input, positions);
    // 基准是内容自身的垂直中心：图没有固定画布，用画布中点会让偏一侧的标签全朝同一边叠。
    const bounds = graphSimBounds(sim);
    const centerY = (bounds.minY + bounds.maxY) / 2;
    for (const [id, element] of labelEls) {
      const index = sim.index.get(id);
      if (index === undefined) continue;
      const radius = radiusById.get(id) ?? 8;
      element.setAttribute('y', labelOffsetY(sim.y[index]!, radius, centerY).toFixed(1));
      // 选中/悬停的标签永远显示 —— 用户正看着它，挤一点也不该消失。
      const keep = id === selected || id === hovered;
      element.classList.toggle('is-hidden', !visible.has(id) && !keep);
    }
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
    paint(hovered ?? nodeId);
    syncLabels();
    options.onSelect?.(nodeId);
  };

  /** 把仿真状态写进 DOM。一帧只读一次 sim，避免边和节点读到不同时刻的坐标。 */
  const syncDom = (): void => {
    for (const [id, element] of nodeEls) {
      const index = sim.index.get(id);
      if (index === undefined) continue;
      element.setAttribute('transform', `translate(${sim.x[index]!.toFixed(1)} ${sim.y[index]!.toFixed(1)})`);
    }
    syncEdges();
    declutterTick += 1;
    if (declutterTick % DECLUTTER_EVERY === 0) syncLabels();
  };

  /** 一帧：只有图还在动才继续排队；alpha 见底就收工，等下一次扰动重新点着。 */
  const tick = (): void => {
    frame = 0;
    if (destroyed) return;
    // 先对齐视口：SVG 的像素尺寸可能因为布局/滚动条变化而变，而 ResizeObserver 在
    // "首次布局尚未稳定"时不一定会报（实测 viewBox 会比容器小二十来像素，拖拽就偏）。
    // 动画期间本来就在跑 rAF，顺手量一次最省事，静止后不会再烧。
    syncViewport();
    // 拖动期间强制保持"热"：手还按着，图就该持续跟手。
    if (drag) reheatGraphSim(sim, 0.35);
    stepGraphSim(sim);
    syncDom();
    if (sim.alpha > ALPHA_MIN) frame = requestAnimationFrame(tick);
    else {
      // **只在静止后取景**，不每帧跟。曾经每帧追着内容缩放，结果是甩动一个节点的瞬间
      // 包围盒变大、镜头猛地缩小，整张图糊成一片小点 —— 动的时候别动镜头。
      if (autoFit) fitToContent();
      syncLabels();
    }
  };
  const kick = (): void => {
    if (frame === 0 && !destroyed) frame = requestAnimationFrame(tick);
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    const target = (event.target as Element | null)?.closest?.('[data-node-id]');
    const viewBoxPoint = toViewBox(event);
    const nodeId = target instanceof Element ? target.getAttribute('data-node-id') : null;
    event.preventDefault();
    svg.setPointerCapture(event.pointerId);
    // 按下即清掉悬停高亮：否则按住 A 拖到别处时，整张图会一直保持"按 A 悬停"的变暗状态，
    // 松手后还残留（截图里看着像一半节点被禁用）。
    if (hovered !== null) {
      hovered = null;
      paint(selected);
    }
    if (nodeId) {
      const worldPoint = toWorld(viewBoxPoint);
      pinGraphSimNode(sim, nodeId, worldPoint.x, worldPoint.y);
      drag = {
        pointerId: event.pointerId,
        nodeId,
        start: viewBoxPoint,
        last: { x: viewBoxPoint.x, y: viewBoxPoint.y, at: performance.now(), vx: 0, vy: 0 },
        moved: false,
      };
      nodeEls.get(nodeId)?.classList.add('is-dragging');
      svg.classList.add('is-dragging');
      reheatGraphSim(sim, 0.35);
      kick();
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
      const worldPoint = toWorld(point);
      // 没有矩形边界：节点可以拖到任何地方，图会跟着长（镜头在静止后再重新取景）。
      pinGraphSimNode(sim, drag.nodeId, worldPoint.x, worldPoint.y);
      // 指数平滑的指针速度：直接用相邻两帧差分会把抖动当成甩动。
      const now = performance.now();
      const elapsed = Math.max(1, now - drag.last.at);
      const vx = ((point.x - drag.last.x) / elapsed) * FLING_SCALE;
      const vy = ((point.y - drag.last.y) / elapsed) * FLING_SCALE;
      drag.last = {
        x: point.x,
        y: point.y,
        at: now,
        vx: drag.last.vx * 0.6 + vx * 0.4,
        vy: drag.last.vy * 0.6 + vy * 0.4,
      };
      kick();
      return;
    }
    if (pan && event.pointerId === pan.pointerId) {
      const point = toViewBox(event);
      const dx = point.x - pan.start.x;
      const dy = point.y - pan.start.y;
      if (!pan.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      pan.moved = true;
      // 用户自己平移 = 接管镜头，自动取景停手（否则一松手图就被拽回中间，很烦）。
      autoFit = false;
      translateX = pan.translate.x + dx;
      translateY = pan.translate.y + dy;
      applyWorld();
      return;
    }
    // 未按下时悬停高亮；拖拽过程中不做（否则整屏闪）。
    if (event.buttons === 0) {
      const target = (event.target as Element | null)?.closest?.('[data-node-id]');
      const nodeId = target instanceof Element ? target.getAttribute('data-node-id') : null;
      if (nodeId === hovered) return;
      hovered = nodeId;
      paint(nodeId ?? selected);
      syncLabels();
    }
  };

  const finish = (event: PointerEvent): void => {
    if (drag && event.pointerId === drag.pointerId) {
      const { nodeId, moved, last } = drag;
      drag = null;
      nodeEls.get(nodeId)?.classList.remove('is-dragging');
      svg.classList.remove('is-dragging');
      if (svg.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId);
      const stale = performance.now() - last.at > VELOCITY_WINDOW_MS;
      // 松手交接初速度：整张图接着滑一段（"有动能"就是这一行给的）。
      releaseGraphSimNode(sim, nodeId, stale ? undefined : { x: last.vx, y: last.vy });
      reheatGraphSim(sim, 0.55);
      kick();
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
    if (drag) return;
    if (hovered === null) return;
    hovered = null;
    paint(selected);
    syncLabels();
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

  // 视口跟着容器尺寸走：弹窗拉伸、窗口缩放都要重算 viewBox，否则图会被拉变形或错位。
  const resizeObserver =
    typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(() => {
          syncViewport();
        });
  resizeObserver?.observe(svg);

  syncViewport();
  applyWorld();
  syncDom();
  syncLabels();
  kick();

  return {
    select,
    reset(): void {
      // 回到种子位置并重新加热：点「重新布局」应该看到图重新舒展一遍，
      // 而不是所有点瞬移到另一处（那看起来像数据变了）。
      releaseGraphSimNode(sim);
      for (let index = 0; index < sim.ids.length; index += 1) {
        const point = initial.get(sim.ids[index]!);
        if (!point) continue;
        sim.x[index] = point.x;
        sim.y[index] = point.y;
        sim.vx[index] = 0;
        sim.vy[index] = 0;
      }
      sim.alpha = 1;
      // 重置也要把镜头交还给自动取景：用户平移过之后点「重新布局」，
      // 期望的是"回到原来的样子"，不是"在原地重放一遍"。
      autoFit = true;
      select(null);
      syncDom();
      kick();
    },
    destroy(): void {
      destroyed = true;
      if (frame !== 0) cancelAnimationFrame(frame);
      frame = 0;
      resizeObserver?.disconnect();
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