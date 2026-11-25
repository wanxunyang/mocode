/**
 * 记忆图谱的实时物理仿真（纯函数：无 DOM、无时钟、无随机数）。
 *
 * 为什么不再「算一次就定死」：一次性力导向布局（layoutGraph）画出来是静止的，
 * 拖动只挪被拖的那一个点，周围节点毫无反应 —— 那不是一张图，是一张画。
 * 这里把图当成一个真物理系统，每帧步进一次：
 *
 *   - **边 = 弹簧**：两端被拉向 linkDistance，拖一个点，邻居会被弹簧真的拽着走；
 *   - **所有点互相排斥**（远处截断，避免 O(n²) 还要算无意义的长程力）；
 *   - **速度积分 + 阻尼**：有质量感，松手会带惯性滑行、回弹，最后才静止；
 *   - **按半径的位置硬分离**：每步积分后强制拆开重叠，所以任何一帧都不会有两个球盖在一起；
 *   - **alpha 冷却**：d3 那套。开局 1，每步乘 0.97，慢到看不见就停；拖动 / 重排时重新加热。
 *
 * 确定性：所有力都是位置的函数，初始位置来自 layoutGraph（同样是确定的），
 * 所以「同输入 → 同步数 → 同坐标」。测试直接在 node 里步进断言，不需要浏览器。
 */
import { nodeRadius, type MemoryGraphInput, type MemoryGraphPoint } from './memory-graph.js';

/** 小于这个 alpha 就认为图静止了（面板据此停掉 rAF，不再空转）。 */
export const ALPHA_MIN = 0.002;
/** 每步的 alpha 衰减：从 1 到 ALPHA_MIN 约 200 步（60fps 下 3 秒多），看得见「长出来」的过程。 */
const ALPHA_DECAY = 0.972;
/** 每步速度保留率；1 就是永动，0 就是一停一顿。 */
const VELOCITY_DECAY = 0.7;
/**
 * 理想间距的缩放系数：spacing = sqrt(每个节点分到的面积) × 该系数。
 *
 * 原来这里是一个写死的斥力常数 + 写死的弹簧长度，结果**与节点数无关**：
 * 20 个节点时整张图缩成画布中间一小团（大量空白），240 个时才刚好铺满。
 * 按"每个节点分到多少面积"推理想间距，节点少时自动摊开、多时自动收紧。
 */
const SPACING_SCALE = 1.2;
/**
 * 理想间距的下限：再挤也不能让球和球叠上。
 *
 * 从 82 提到 108：240 个实体铺在 1400×940 的视口里时，82 的间距意味着每个球旁边
 * 只剩 20 来像素的空隙，标签（8 个汉字约 80px 宽）根本放不下 —— 实测大量标签被迫
 * 隐藏，看起来就是"挤成一坨"。加大下限后图会超出视口（Neo4j 那种浏览方式），
 * 但缩放后每个局部都读得清。
 */
const SPACING_MIN = 108;
/** 斥力强度（力 = spacing² / d² × 该系数）。 */
const REPULSION = 1;
/** 斥力截断距离 = spacing × 该系数：更远的两点直接不受力，省掉大半计算。 */
const REPULSION_RANGE_FACTOR = 3.2;
/** 弹簧强度：两端距离每偏离 1px 产生的力。 */
const LINK_STRENGTH = 0.11;
/** 弹簧的自然长度（再叠加两端半径，节点越大连线越长）。 */
const LINK_MIN_DISTANCE = 54;
/** 向心力：没有边连着的孤立点靠它留在画面里，而不是被斥力推到墙角。 */
const CENTER_STRENGTH = 0.0016;
/** 单步最大位移，防止数值爆掉把节点甩飞。 */
const MAX_SPEED = 26;
/**
 * 两球之间额外留的呼吸缝（px）。
 *
 * 9 → 16：这个缝是"球与球之间看起来分得开"的直接来源。9px 时两个大球之间像粘在一起
 * （截图里 `mocode` 与 `万` 就是这种观感）；16px 配合更大的理想间距后，簇内也能看出
 * 每颗球是独立的一颗。
 */
const COLLIDE_GAP = 16;
/** 位置分离迭代次数：球被挤在一起时一遍推不干净（4 遍后残余重叠实测为 0）。 */
const SEPARATION_PASSES = 4;

export interface GraphSimLink {
  /** 端点下标（无向，source < target）。 */
  source: number;
  target: number;
  /** 自然长度。 */
  distance: number;
}

export interface GraphSim {
  width: number;
  height: number;
  padding: number;
  ids: string[];
  index: Map<string, number>;
  x: Float64Array;
  y: Float64Array;
  vx: Float64Array;
  vy: Float64Array;
  radius: Float64Array;
  links: GraphSimLink[];
  /** 理想间距（由节点数与画布面积推出），斥力与弹簧长度都围绕它取值。 */
  spacing: number;
  /** 冷却参数：1 = 正在重排，趋近 ALPHA_MIN = 静止。 */
  alpha: number;
  /** 被拖动钉住的节点下标（-1 = 没有）。钉住的点不受力，位置由指针决定。 */
  pinned: number;
}

export interface GraphSimOptions {
  width?: number;
  height?: number;
  padding?: number;
  /** 初始 alpha（默认 1：打开就带一段动态收敛）。 */
  alpha?: number;
}

/**
 * 从既有布局种下仿真状态。
 *
 * 初始位置用 layoutGraph 的结果（不重叠、形状已经合理），仿真只负责让它「活」起来，
 * 所以打开图谱的第一帧就是可读的，不会先看到一团毛线球。
 */
export function createGraphSim(
  input: MemoryGraphInput,
  seed: Map<string, MemoryGraphPoint>,
  options: GraphSimOptions = {},
): GraphSim {
  const width = options.width ?? 1200;
  const height = options.height ?? 760;
  const padding = options.padding ?? 56;
  const ids: string[] = [];
  const index = new Map<string, number>();
  const xs: number[] = [];
  const ys: number[] = [];
  const rs: number[] = [];
  // 度数决定半径，和 SVG 里的圆完全一致（两处必须用同一个函数，否则碰撞按小半径算、画出来却更大）。
  const degree = new Map<string, number>();
  for (const node of input.nodes) degree.set(node.id, 0);
  for (const edge of input.edges) {
    if (!degree.has(edge.src) || !degree.has(edge.dst)) continue;
    degree.set(edge.src, (degree.get(edge.src) ?? 0) + 1);
    degree.set(edge.dst, (degree.get(edge.dst) ?? 0) + 1);
  }
  for (const node of input.nodes) {
    const point = seed.get(node.id);
    if (!point || index.has(node.id)) continue;
    index.set(node.id, ids.length);
    ids.push(node.id);
    xs.push(point.x);
    ys.push(point.y);
    rs.push(nodeRadius(degree.get(node.id) ?? 0));
  }

  const links: GraphSimLink[] = [];
  const seen = new Set<string>();
  for (const edge of input.edges) {
    const source = index.get(edge.src);
    const target = index.get(edge.dst);
    if (source === undefined || target === undefined || source === target) continue;
    const low = Math.min(source, target);
    const high = Math.max(source, target);
    const key = `${low}:${high}`;
    // 同一对实体之间的多条事实（同义关系）不该让弹簧成倍变硬，只保留一条。
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ source: low, target: high, distance: LINK_MIN_DISTANCE + rs[low]! + rs[high]! });
  }

  // 理想间距：按画布可用面积平摊到每个节点。节点少时自动摊开铺满画布，
  // 节点多时自动收紧（再紧也不会小于球半径之和的量级，见 SPACING_MIN）。
  const usableArea = (width - padding * 2) * (height - padding * 2);
  const spacing = Math.max(SPACING_MIN, Math.sqrt(usableArea / Math.max(1, ids.length)) * SPACING_SCALE);
  for (const link of links) {
    // 弹簧长度围绕理想间距取值，再给两端半径留位置（大球之间连线更长）。
    link.distance = Math.max(link.distance, spacing * 0.62) + rs[link.source]! * 0.3 + rs[link.target]! * 0.3;
  }

  return {
    width,
    height,
    padding,
    ids,
    index,
    x: Float64Array.from(xs),
    y: Float64Array.from(ys),
    vx: new Float64Array(ids.length),
    vy: new Float64Array(ids.length),
    radius: Float64Array.from(rs),
    links,
    spacing,
    alpha: options.alpha ?? 1,
    pinned: -1,
  };
}

/** 每帧调用一次。返回步进后的 alpha（<= ALPHA_MIN 表示可以停 rAF 了）。 */
export function stepGraphSim(sim: GraphSim): number {
  const { x, y, vx, vy, alpha } = sim;
  const count = sim.ids.length;
  if (count === 0) return 0;
  const fx = new Float64Array(count);
  const fy = new Float64Array(count);

  const cx = sim.width / 2;
  const cy = sim.height / 2;
  // 斥力的两个尺度都由 spacing 推出：节点越少 spacing 越大，整张图就摊得越开。
  const repulsionRange = sim.spacing * REPULSION_RANGE_FACTOR;
  const repulsionPower = REPULSION * sim.spacing * sim.spacing;
  const rangeSquared = repulsionRange * repulsionRange;
  const cutoff = 1 / rangeSquared;

  // ── 斥力：先跳过作用范围外的点对。
  for (let i = 0; i < count; i += 1) {
    for (let j = i + 1; j < count; j += 1) {
      const dx = x[j]! - x[i]!;
      const dy = y[j]! - y[i]!;
      if (dx * dx + dy * dy >= rangeSquared) continue;
      const distance = Math.hypot(dx, dy);
      // 完全重合时按下标奇偶拆开（不引随机数，结果仍然可复现）。
      const d = distance < 0.5 ? 0.5 : distance;
      const ux = distance < 0.5 ? ((i + j) % 2 === 0 ? 1 : -1) * 0.7071 : dx / d;
      const uy = distance < 0.5 ? 0.7071 : dy / d;
      // 截断处力归零，避免边缘出现跳变。
      const force = repulsionPower * (1 / (d * d) - cutoff);
      if (force <= 0) continue;
      fx[i]! -= ux * force;
      fy[i]! -= uy * force;
      fx[j]! += ux * force;
      fy[j]! += uy * force;
    }
  }

  // ── 弹簧：边把两端拉向自然长度。
  for (const link of sim.links) {
    const dx = x[link.target]! - x[link.source]!;
    const dy = y[link.target]! - y[link.source]!;
    const distance = Math.hypot(dx, dy);
    if (distance < 0.01) continue;
    const force = (distance - link.distance) * LINK_STRENGTH;
    const ux = dx / distance;
    const uy = dy / distance;
    fx[link.source]! += ux * force;
    fy[link.source]! += uy * force;
    fx[link.target]! -= ux * force;
    fy[link.target]! -= uy * force;
  }

  // ── 向心力 + 积分：alpha 缩放让"热情"递减，图慢慢安静下来。
  for (let i = 0; i < count; i += 1) {
    if (i === sim.pinned) {
      vx[i] = 0;
      vy[i] = 0;
      continue;
    }
    fx[i]! += (cx - x[i]!) * CENTER_STRENGTH;
    fy[i]! += (cy - y[i]!) * CENTER_STRENGTH;
    vx[i] = (vx[i]! + fx[i]! * alpha) * VELOCITY_DECAY;
    vy[i] = (vy[i]! + fy[i]! * alpha) * VELOCITY_DECAY;
    const speed = Math.hypot(vx[i]!, vy[i]!);
    if (speed > MAX_SPEED) {
      vx[i] = (vx[i]! / speed) * MAX_SPEED;
      vy[i] = (vy[i]! / speed) * MAX_SPEED;
    }
    x[i]! += vx[i]!;
    y[i]! += vy[i]!;
  }

  separate(sim);
  sim.alpha = Math.max(ALPHA_MIN, alpha * ALPHA_DECAY);
  return sim.alpha;
}

/**
 * 位置分离。
 *
 * 这一步是「绝不重叠」的保证来源：力的平衡只能让期望距离变大，永远保不住严格不相交
 * （弹簧可以把两个点压得比半径还近）。所以每步最后直接按半径把重叠的一对对推开。
 * 被拖动的点是刚体，只推对方。
 *
 * **没有矩形边界**：早期版本会把每个点夹回 [padding, width-padding]，结果整张图被压成
 * 一个四四方方的方阵、四边贴着一排排球（一看就是"被框住了"而不是自己长出来的）。
 * 现在只靠向心力收束形状 —— 它得到的是一个圆润的团块，边长多少由节点数决定；
 * 画布装不下时由视图层自动缩放到内容范围（见 memory-graph-view.ts 的 fit）。
 */
function separate(sim: GraphSim): void {
  const { x, y, vx, vy, radius, pinned } = sim;
  const count = sim.ids.length;
  for (let pass = 0; pass < SEPARATION_PASSES; pass += 1) {
    let moved = false;
    for (let i = 0; i < count; i += 1) {
      for (let j = i + 1; j < count; j += 1) {
        const minDistance = radius[i]! + radius[j]! + COLLIDE_GAP;
        let dx = x[j]! - x[i]!;
        let dy = y[j]! - y[i]!;
        if (dx * dx + dy * dy >= minDistance * minDistance) continue;
        let distance = Math.hypot(dx, dy);
        if (distance < 0.01) {
          const angle = ((i + j) % 4) * 1.5708 + 0.4;
          dx = Math.cos(angle);
          dy = Math.sin(angle);
          distance = 0.01;
        }
        const ux = dx / distance;
        const uy = dy / distance;
        const overlap = minDistance - distance;
        // 被钉住的一端不动，全部位移由对方承担（否则拖动的点会自己漂走）。
        const shareI = pinned === i ? 0 : pinned === j ? 1 : 0.5;
        const shareJ = 1 - shareI;
        x[i]! -= ux * overlap * shareI;
        y[i]! -= uy * overlap * shareI;
        x[j]! += ux * overlap * shareJ;
        y[j]! += uy * overlap * shareJ;
        // 顺手吃掉互相接近的那部分速度，避免下一步又撞回来（否则会持续抖）。
        const closing = (vx[j]! - vx[i]!) * ux + (vy[j]! - vy[i]!) * uy;
        if (closing < 0) {
          vx[i]! += ux * closing * shareI;
          vy[i]! += uy * closing * shareI;
          vx[j]! -= ux * closing * shareJ;
          vy[j]! -= uy * closing * shareJ;
        }
        moved = true;
      }
    }
    if (!moved) break;
  }
}

/** 钉住一个节点（拖动中）：位置由调用方每帧写给 sim，速度清零。 */
export function pinGraphSimNode(sim: GraphSim, id: string, x: number, y: number): boolean {
  const index = sim.index.get(id);
  if (index === undefined) return false;
  sim.pinned = index;
  sim.x[index] = x;
  sim.y[index] = y;
  sim.vx[index] = 0;
  sim.vy[index] = 0;
  return true;
}

/**
 * 松手：把指针速度交给这个节点，让邻居的弹簧把它拽回去 —— 这就是「有动能」的来源。
 * 不传速度就只是解除钉住，节点会从当前位置开始被弹簧拉走。
 */
export function releaseGraphSimNode(sim: GraphSim, id?: string, velocity?: { x: number; y: number }): void {
  const index = id === undefined ? sim.pinned : (sim.index.get(id) ?? -1);
  if (index < 0) return;
  if (sim.pinned === index) sim.pinned = -1;
  if (velocity) {
    const speed = Math.hypot(velocity.x, velocity.y);
    const scale = speed > MAX_SPEED ? MAX_SPEED / speed : 1;
    sim.vx[index] = velocity.x * scale;
    sim.vy[index] = velocity.y * scale;
  }
}

/** 重新加热（拖动、重排、数据刷新后用），让图再动一会儿。 */
export function reheatGraphSim(sim: GraphSim, alpha = 0.5): void {
  sim.alpha = Math.max(sim.alpha, Math.min(1, alpha));
}

/** 一步到底跑到静止。首帧布局与测试用。 */
export function settleGraphSim(sim: GraphSim, maxSteps = 600): number {
  let steps = 0;
  while (sim.alpha > ALPHA_MIN && steps < maxSteps) {
    stepGraphSim(sim);
    steps += 1;
  }
  return steps;
}

/** 快照当前位置（Map 形状与 layoutGraph 输出一致，方便直接塞回 memoryGraphSvg）。 */
export function graphSimPositions(sim: GraphSim): Map<string, MemoryGraphPoint> {
  const positions = new Map<string, MemoryGraphPoint>();
  for (let i = 0; i < sim.ids.length; i += 1) positions.set(sim.ids[i]!, { x: sim.x[i]!, y: sim.y[i]! });
  return positions;
}

/** 图是否还在动（面板用它决定继续 rAF 还是收工）。 */
export function graphSimActive(sim: GraphSim): boolean {
  return sim.alpha > ALPHA_MIN;
}

/** 两两最小净间距（测试断言"不重叠"用；负数表示有重叠）。 */
export function graphSimMinGap(sim: GraphSim): number {
  const count = sim.ids.length;
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < count; i += 1) {
    for (let j = i + 1; j < count; j += 1) {
      const gap = Math.hypot(sim.x[j]! - sim.x[i]!, sim.y[j]! - sim.y[i]!) - sim.radius[i]! - sim.radius[j]!;
      if (gap < best) best = gap;
    }
  }
  return best;
}

/**
 * 内容包围盒（含球半径）。
 *
 * 仿真没有矩形边界，图会长成自己该有的大小，所以「画布」由内容决定而不是反过来：
 * 视图层拿这个盒子做自动缩放，保证整张图始终完整可见。
 */
export function graphSimBounds(sim: GraphSim): { minX: number; minY: number; maxX: number; maxY: number } {
  if (sim.ids.length === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < sim.ids.length; i += 1) {
    const r = sim.radius[i]!;
    minX = Math.min(minX, sim.x[i]! - r);
    minY = Math.min(minY, sim.y[i]! - r);
    maxX = Math.max(maxX, sim.x[i]! + r);
    maxY = Math.max(maxY, sim.y[i]! + r);
  }
  return { minX, minY, maxX, maxY };
}
