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
 *   - **拖空白**：平移整张图（移动镜头容器，世界坐标不动）；
 *   - **滚轮**：以光标为中心缩放（0.05x ～ 3x）；
 *   - **点节点**：选中并回调 onSelect；点空白：取消选中；
 *   - **悬停**：临时高亮相邻节点与边，不变更选中态。
 *
 * 拖动与点击必须分开：位移超过 DRAG_THRESHOLD 的 pointerup 不算点击，
 * 否则每次拖完都会顺手把右侧详情切到那个节点。
 */
import { GRAPH_HEIGHT, GRAPH_WIDTH, declutterLabels, labelOffsetY } from './memory-graph.js';
import type { MemoryGraphInput, MemoryGraphPoint } from './memory-graph.js';
import { attachMemoryGraphSurface } from './memory-graph-surface.js';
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

/**
 * 滚轮缩放下限。
 *
 * 原来是 0.35，大盘（几百个实体）的内容包围盒往往要缩到 0.2 以下才装得下，
 * 于是滚轮到 0.35 就再也没有反馈 —— 观感是「只能放大、不能缩小」，看不了全局。
 * 放开到 0.05：缩到极小时标签会糊成灰条，但那是看全局时该有的观感，
 * 好过根本退不出去。自动取景的下限（FIT_MIN_ZOOM）不受影响。
 */
const MIN_ZOOM = 0.05;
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
  /** 搜索定位时平移到节点，沿用当前缩放。 */
  reveal(nodeId: string): void;
  /** 回到初始布局：清掉拖动结果与平移缩放，重新播一遍收敛动画。 */
  reset(): void;
  destroy(): void;
}

interface DragState {
  pointerId: number;
  nodeId: string;
  /** 按下时的指针位置（viewBox 坐标）。 */
  start: { x: number; y: number };
  /**
   * 抓取偏移（世界坐标）：球心 − 按下点。
   *
   * 没有它就是 bug：按下瞬间把球心吸到指针位置，点球边缘（半径 20 的球，点在离球心
   * 15px 处）球会瞬移 15px，手感是"点哪跳哪"。实测点球边缘偏 3.9px，球心立刻跳 4.0px。
   * 保留偏移后球只跟着指针平移同样的距离，抓哪就是哪。
   */
  grab: { x: number; y: number };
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
  const viewport = svg.parentElement;
  if (!viewport) throw new Error('memory graph: missing viewport');
  const camera = document.createElement('div');
  camera.className = 'memory-graph-camera';
  svg.before(camera);
  camera.append(svg);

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
  let viewportRect: DOMRectReadOnly;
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
  let outlined: string | null = null;
  let focusPainted: string | null = null;
  let relatedNodes = new Set<SVGGElement>();
  let relatedEdges = new Set<SVGGElement>();
  let drag: DragState | null = null;
  let pan: PanState | null = null;
  let frame = 0;
  let viewportDirty = false;
  let hoverDirty = false;
  let declutterTick = 0;
  const large = input.nodes.length >= 400;
  const declutterEvery = large ? 3 : 1;
  svg.classList.toggle('is-large', large);
  let destroyed = false;
  /**
   * 上一帧每个标签实际用的偏移方向。
   *
   * 传回 `declutterLabels` 让它优先沿用同一侧：内容垂直中心逐帧小幅漂移时，
   * 贴着中心的节点会逐帧上下换边，进而和别的球互压、又反复隐藏 —— 屏幕上就是
   * 一片标签一闪一闪（实测收敛期 3 秒 929 次 class 翻转）。
   */
  let lastOffsets = new Map<string, number>();
  /**
   * 上一帧真正显示出来的标签集合（迟滞用）。
   *
   * 这是闪烁的主因修复：位置每帧都在微动，逐帧重新贪心分配会让同一对标签轮流抢到
   * 同一块空位（A 显示 → B 被挤掉 → 下一帧 B 先挑 → A 被挤掉），屏幕上就是一对对
   * 标签手拉手地反复显现/消失。实测收敛期 3 秒内 class 翻转 874 次。
   */
  let lastVisible: ReadonlySet<string> = new Set(labelEls.keys());
  /** 镜头是否跟随内容。用户一旦自己缩放/平移就交还控制权，不再抢镜头。 */
  let autoFit = true;

  const applyWorld = (): void => {
    camera.style.transform = `translate3d(${translateX}px, ${translateY}px, 0) scale(${zoom})`;
    drawSurface();
  };

  /**
   * 视口同步：viewBox 与容器像素尺寸一致。
   *
   * 这是「别固定死一块长方形区域」的关键 —— 之前 viewBox 恒为 1200×760，再靠
   * preserveAspectRatio 塞进容器，比例一不符就出现两条白边，看起来永远像"框里的图"。
   * 现在 viewBox 就是容器本身，坐标 1:1，图在整块空间里自由生长（也自由溢出，靠平移看）。
   */
  const syncViewport = (): void => {
    const rect = viewport.getBoundingClientRect();
    viewportRect = rect;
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
   * 复用最近一次视口测量，避免滚轮和指针事件迫使浏览器同步布局。
   */
  const toViewBox = (event: { clientX: number; clientY: number }): { x: number; y: number } => {
    const rect = viewportRect;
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

  const nodeAtPointer = (event: PointerEvent): string | null => {
    if (!surface) {
      return (event.target as Element | null)?.closest?.('[data-node-id]')?.getAttribute('data-node-id') ?? null;
    }
    const point = toWorld(toViewBox(event));
    for (let index = sim.ids.length - 1; index >= 0; index -= 1) {
      const dx = sim.x[index]! - point.x;
      const dy = sim.y[index]! - point.y;
      const radius = sim.radius[index]! + (sim.ids[index] === selected ? 1.25 : 0.75);
      if (dx * dx + dy * dy <= radius * radius) return sim.ids[index]!;
    }
    return null;
  };

  const edgePositions = edgeEls.flatMap((edge) => {
    const fromIndex = sim.index.get(edge.from);
    const toIndex = sim.index.get(edge.to);
    return fromIndex === undefined || toIndex === undefined || !edge.line
      ? []
      : [{ fromIndex, toIndex, line: edge.line, label: edge.label, group: edge.group }];
  });
  const surface = large ? attachMemoryGraphSurface(viewport, svg, sim, nodeEls, edgePositions) : null;
  const drawSurface = (): void => {
    surface?.draw({
      width, height, x: translateX, y: translateY, zoom, selected, focused: focusPainted !== null,
      relatedNodes, relatedEdges, visibleLabels: lastVisible, labelOffsets: lastOffsets,
    });
  };
  const renderedX = new Float64Array(sim.ids.length).fill(NaN);
  const renderedY = new Float64Array(sim.ids.length).fill(NaN);
  const moved = new Uint8Array(sim.ids.length);
  const nodeTransforms = sim.ids.map((id) => nodeEls.get(id)?.transform.baseVal.getItem(0));

  const syncEdges = (): void => {
    for (const { fromIndex, toIndex, line, label } of edgePositions) {
      if (moved[fromIndex]) {
        line.x1.baseVal.value = renderedX[fromIndex]!;
        line.y1.baseVal.value = renderedY[fromIndex]!;
      }
      if (moved[toIndex]) {
        line.x2.baseVal.value = renderedX[toIndex]!;
        line.y2.baseVal.value = renderedY[toIndex]!;
      }
      if (label && (moved[fromIndex] || moved[toIndex])) {
        label.setAttribute('x', ((renderedX[fromIndex]! + renderedX[toIndex]!) / 2).toFixed(1));
        label.setAttribute('y', ((renderedY[fromIndex]! + renderedY[toIndex]!) / 2 - 3).toFixed(1));
      }
    }
  };

  /**
   * 标签布局 + 内侧朝向：位置每帧都在变，所以朝向与「该不该显示」也必须复算。
   *
   * 选中/悬停的节点通过 `priorityIds` 参与挑位，而不是"算完再强行显示"——后者会让它的
   * 标签压在被挤掉的那个标签的位置上，甚至压在别人的球上（截图里「不可绕过 edi…」
   * 就压在一颗球上）。
   */
  const syncLabels = (): void => {
    const positions = graphSimPositions(sim);
    const priorityIds: string[] = [];
    if (selected) priorityIds.push(selected);
    if (hovered && hovered !== selected) priorityIds.push(hovered);
    // 运动期只显示重点标签（见 declutterLabels 的 motionOnly）：收敛时节点每帧跳 20px，
    // 标签无论怎么加迟滞都会反复切换；而那时的小字本来就读不清。
    // 判定用 alpha 而不是"上次是否静止"：alpha 见底就一次放手放出全部标签，只切换一次。
    const moving = sim.alpha > ALPHA_MIN || drag !== null;
    const { visible, offsetY } = declutterLabels(input, positions, {
      priorityIds,
      previousOffsets: lastOffsets,
      // 迟滞：把上一帧显示的集合交回去，让"已经在的标签"优先留下、隐藏的更难复现。
      // 不加这个，位置每帧微动一次就会让一对标签轮流抢位（实测 3 秒 874 次翻转）。
      previousVisible: lastVisible,
      motionOnly: moving,
    });
    // 基准只在需要给隐藏标签补默认值时用，循环外算一次（原来是每节点算一遍）。
    const bounds = graphSimBounds(sim);
    const centerY = (bounds.minY + bounds.maxY) / 2;
    for (const [id, element] of labelEls) {
      const index = sim.index.get(id);
      if (index === undefined) continue;
      const radius = radiusById.get(id) ?? 8;
      const offset = offsetY.get(id);
      // 没显示的标签也要记住方向：它下一帧重新出现时应当留在同一侧，
      // 否则隐藏→显示会伴随一次上下跳动（又是一闪）。
      const effective = offset ?? lastOffsets.get(id) ?? labelOffsetY(sim.y[index]!, radius, centerY);
      const y = effective.toFixed(1);
      if (element.getAttribute('y') !== y) element.setAttribute('y', y);
      element.classList.toggle('is-hidden', !visible.has(id));
    }
    // 只保留本帧仍存在的 id，避免拖动后 Map 无限增长。
    const nextOffsets = new Map<string, number>();
    for (const [id] of labelEls) {
      const offset = offsetY.get(id) ?? lastOffsets.get(id);
      if (offset !== undefined) nextOffsets.set(id, offset);
    }
    lastOffsets = nextOffsets;
    lastVisible = visible;
  };

  /**
   * 高亮：focus=null 时全部复原；有 focus 时只保留它和一跳邻居，其余降到 18% 透明度。
   * 选中态与悬停走同一个函数，区别只是调用方传的是 selected 还是临时 id。
   */
  const paint = (focus: string | null): void => {
    if (outlined !== selected) {
      if (outlined) nodeEls.get(outlined)?.classList.remove('is-selected');
      if (selected) nodeEls.get(selected)?.classList.add('is-selected');
      outlined = selected;
    }
    if (focusPainted === focus) return;
    focusPainted = focus;
    const nextNodes = new Set<SVGGElement>();
    const nextEdges = new Set<SVGGElement>();
    if (focus) {
      const addNode = (id: string): void => {
        const element = nodeEls.get(id);
        if (element) nextNodes.add(element);
      };
      addNode(focus);
      for (const edge of edgeEls) {
        if (edge.from !== focus && edge.to !== focus) continue;
        nextEdges.add(edge.group);
        addNode(edge.from === focus ? edge.to : edge.from);
      }
    }
    for (const node of relatedNodes) if (!nextNodes.has(node)) node.classList.remove('is-related');
    for (const node of nextNodes) if (!relatedNodes.has(node)) node.classList.add('is-related');
    for (const edge of relatedEdges) if (!nextEdges.has(edge)) edge.classList.remove('is-active');
    for (const edge of nextEdges) if (!relatedEdges.has(edge)) edge.classList.add('is-active');
    relatedNodes = nextNodes;
    relatedEdges = nextEdges;
    svg.classList.toggle('has-focus', focus !== null);
  };

  const select = (nodeId: string | null): void => {
    selected = nodeId;
    hoverDirty = false;
    paint(hovered ?? nodeId);
    syncLabels();
    drawSurface();
    options.onSelect?.(nodeId);
  };

  /** 把仿真状态写进 DOM。一帧只读一次 sim，避免边和节点读到不同时刻的坐标。 */
  const syncDom = (forceLabels = false): void => {
    moved.fill(0);
    for (let index = 0; index < sim.ids.length; index += 1) {
      const x = Math.round(sim.x[index]! * 10) / 10;
      const y = Math.round(sim.y[index]! * 10) / 10;
      if (x === renderedX[index] && y === renderedY[index]) continue;
      nodeTransforms[index]?.setTranslate(x, y);
      renderedX[index] = x;
      renderedY[index] = y;
      moved[index] = 1;
    }
    syncEdges();
    // 动画中给大图的 SVG 更新让出一部分时间，静止和点选时立即更新标签。
    if (declutterTick++ % declutterEvery === 0 || forceLabels || sim.alpha <= ALPHA_MIN) syncLabels();
    drawSurface();
  };

  /** 一帧：只有图还在动才继续排队；alpha 见底就收工，等下一次扰动重新点着。 */
  const tick = (): void => {
    frame = 0;
    if (destroyed) return;
    // ResizeObserver 在容器尺寸改变时同步，避免动画帧反复查询布局。
    if (!resizeObserver) syncViewport();
    const movingViewport = viewportDirty;
    if (movingViewport) {
      viewportDirty = false;
      applyWorld();
    }
    const updateHover = hoverDirty && !(large && movingViewport);
    if (updateHover) {
      hoverDirty = false;
      paint(hovered ?? selected);
    }
    // 大图先响应镜头操作，空白处平移期间保持节点坐标，松手后继续收敛。
    const panning = large && pan?.moved;
    const active = sim.alpha > ALPHA_MIN || drag?.moved;
    if (panning || (large && movingViewport) || !active) {
      if (updateHover) {
        syncLabels();
        drawSurface();
      }
      if (!panning && (active || hoverDirty)) kick();
      return;
    }
    // 拖动期间强制保持"热"：手还按着，图就该持续跟手。
    if (drag) reheatGraphSim(sim, 0.35);
    stepGraphSim(sim);
    syncDom(updateHover);
    if (sim.alpha > ALPHA_MIN) frame = requestAnimationFrame(tick);
    else {
      // **只在静止后取景**，不每帧跟。曾经每帧追着内容缩放，结果是甩动一个节点的瞬间
      // 包围盒变大、镜头猛地缩小，整张图糊成一片小点 —— 动的时候别动镜头。
      if (autoFit) fitToContent();
    }
  };
  const kick = (): void => {
    if (frame === 0 && !destroyed) frame = requestAnimationFrame(tick);
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    syncViewport();
    const viewBoxPoint = toViewBox(event);
    const nodeId = nodeAtPointer(event);
    event.preventDefault();
    viewport.setPointerCapture(event.pointerId);
    // 按下即清掉悬停高亮：否则按住 A 拖到别处时，整张图会一直保持"按 A 悬停"的变暗状态，
    // 松手后还残留（截图里看着像一半节点被禁用）。
    if (hovered !== null) {
      hovered = null;
      viewport.removeAttribute('title');
      paint(selected);
      drawSurface();
    }
    if (nodeId) {
      const worldPoint = toWorld(viewBoxPoint);
      const index = sim.index.get(nodeId);
      // 钉在球**当前位置**，并记住"球心 − 按下点"的偏移。
      // 直接把球心吸到指针上是 bug：点一个半径 20 的球，只要偏离球心 15px，
      // 按下瞬间球就跳 15px（实测偏 3.9px → 跳 4.0px），手感是"点哪跳哪"。
      const grab =
        index === undefined ? { x: 0, y: 0 } : { x: sim.x[index]! - worldPoint.x, y: sim.y[index]! - worldPoint.y };
      if (index !== undefined) pinGraphSimNode(sim, nodeId, sim.x[index]!, sim.y[index]!);
      drag = {
        pointerId: event.pointerId,
        nodeId,
        start: viewBoxPoint,
        grab,
        last: { x: viewBoxPoint.x, y: viewBoxPoint.y, at: performance.now(), vx: 0, vy: 0 },
        moved: false,
      };
      nodeEls.get(nodeId)?.classList.add('is-dragging');
      viewport.classList.add('is-dragging');
      // 按下不再加热：单击只是"看一眼"，图不该因此整片漂移（实测单击会让 240 个节点
      // 全体移动，最多 25px，于是想连点第二个球时坐标已经变了，点不中）。
      // 真正的加热发生在拖起来的那一刻（见 onPointerMove）。
      return;
    }
    pan = {
      pointerId: event.pointerId,
      start: viewBoxPoint,
      translate: { x: translateX, y: translateY },
      moved: false,
    };
    viewport.classList.add('is-panning');
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (drag && event.pointerId === drag.pointerId) {
      const point = toViewBox(event);
      const dx = point.x - drag.start.x;
      const dy = point.y - drag.start.y;
      if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      if (!drag.moved) {
        // 真正拖起来的这一刻才加热：图该跟着动，而单击不该让整片漂移。
        drag.moved = true;
        reheatGraphSim(sim, 0.35);
      }
      const worldPoint = toWorld(point);
      // 没有矩形边界：节点可以拖到任何地方，图会跟着长（镜头在静止后再重新取景）。
      // 加抓取偏移：球保持"手抓在哪个点"，而不是让球心追着指针跑。
      pinGraphSimNode(sim, drag.nodeId, worldPoint.x + drag.grab.x, worldPoint.y + drag.grab.y);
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
      viewportDirty = true;
      kick();
      return;
    }
    // 未按下时悬停高亮；拖拽过程中不做（否则整屏闪）。
    if (event.buttons === 0) {
      const nodeId = nodeAtPointer(event);
      if (nodeId === hovered) return;
      hovered = nodeId;
      if (surface) viewport.title = (nodeId && nodeEls.get(nodeId)?.querySelector('title')?.textContent) || '';
      hoverDirty = true;
      kick();
    }
  };

  const finish = (event: PointerEvent): void => {
    if (drag && event.pointerId === drag.pointerId) {
      const { nodeId, moved, last } = drag;
      drag = null;
      nodeEls.get(nodeId)?.classList.remove('is-dragging');
      viewport.classList.remove('is-dragging');
      if (viewport.hasPointerCapture(event.pointerId)) viewport.releasePointerCapture(event.pointerId);
      // 没拖动 = 点击：只取消钉住并选中，**不加热**。
      //
      // 这里原来无条件 reheat(0.55)，于是单击也会让整张图重新排布 —— 实测 240 个节点
      // 里 239 个在松手后 500ms 内移动（最多 29px）。用户想连着点第二个球时，坐标已经
      // 变了，看起来就是"这几个球点不了"。
      if (!moved) {
        releaseGraphSimNode(sim, nodeId);
        select(nodeId);
        return;
      }
      const stale = performance.now() - last.at > VELOCITY_WINDOW_MS;
      // 松手交接初速度：整张图接着滑一段（"有动能"就是这一行给的）。
      releaseGraphSimNode(sim, nodeId, stale ? undefined : { x: last.vx, y: last.vy });
      reheatGraphSim(sim, 0.55);
      kick();
      return;
    }
    if (pan && event.pointerId === pan.pointerId) {
      const moved = pan.moved;
      pan = null;
      viewport.classList.remove('is-panning');
      if (viewport.hasPointerCapture(event.pointerId)) viewport.releasePointerCapture(event.pointerId);
      if (!moved) select(null);
      if (sim.alpha > ALPHA_MIN) kick();
    }
  };

  const onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const point = toViewBox(event);
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom * Math.exp(-event.deltaY * 0.0015)));
    if (next === zoom) return;
    // 以光标为中心缩放：先换算光标下的世界坐标，再让它缩放后仍停在光标下。
    const anchor = toWorld(point);
    autoFit = false;
    zoom = next;
    translateX = point.x - anchor.x * zoom;
    translateY = point.y - anchor.y * zoom;
    viewportDirty = true;
    kick();
  };

  const onPointerLeave = (): void => {
    if (drag) return;
    if (hovered === null) return;
    hovered = null;
    viewport.removeAttribute('title');
    hoverDirty = true;
    kick();
  };

  // 屏蔽浏览器默认的图片拖拽（SVG 里长按会触发）。
  const onDragStart = (event: DragEvent): void => event.preventDefault();

  viewport.addEventListener('pointerdown', onPointerDown);
  viewport.addEventListener('pointermove', onPointerMove);
  viewport.addEventListener('pointerup', finish);
  viewport.addEventListener('pointercancel', finish);
  viewport.addEventListener('pointerleave', onPointerLeave);
  viewport.addEventListener('wheel', onWheel, { passive: false });
  viewport.addEventListener('dragstart', onDragStart);
  window.addEventListener('resize', syncViewport);

  // 视口跟着容器尺寸走：弹窗拉伸、窗口缩放都要重算 viewBox，否则图会被拉变形或错位。
  const resizeObserver =
    typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(() => {
          syncViewport();
        });
  resizeObserver?.observe(viewport);

  syncViewport();
  applyWorld();
  syncDom();
  kick();

  return {
    select,
    reveal(nodeId: string): void {
      const index = sim.index.get(nodeId);
      if (index === undefined) return;
      autoFit = false;
      translateX = width / 2 - sim.x[index]! * zoom;
      translateY = height / 2 - sim.y[index]! * zoom;
      applyWorld();
      select(nodeId);
    },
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
      window.removeEventListener('resize', syncViewport);
      viewport.removeEventListener('pointerdown', onPointerDown);
      viewport.removeEventListener('pointermove', onPointerMove);
      viewport.removeEventListener('pointerup', finish);
      viewport.removeEventListener('pointercancel', finish);
      viewport.removeEventListener('pointerleave', onPointerLeave);
      viewport.removeEventListener('wheel', onWheel);
      viewport.removeEventListener('dragstart', onDragStart);
      viewport.classList.remove('is-panning', 'is-dragging');
      viewport.removeAttribute('title');
      surface?.destroy();
      camera.remove();
    },
  };
}
