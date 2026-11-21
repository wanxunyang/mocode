/**
 * 记忆知识图谱的布局与 SVG（纯函数：无 DOM、无 i18n 运行时）。
 *
 * 为什么单独一个模块：布局算法是**确定性**的（同样的图永远画出同样的样子），
 * 这样才能在 node 里直接断言，而不是只能靠肉眼看截图。面板只负责取数、交互和文案。
 *
 * 布局用 Fruchterman–Reingold：边像弹簧把两端拉近，所有点互相排斥，外加一点向心力。
 * 初始位置不用随机数，而是由 id 的哈希 + 黄金角撒在圆环上 —— 同一张图每次打开都在原位，
 * 用户第二次看不会「整张图重新洗牌」。
 *
 * 规模边界：实体数 > MAX_NODES 时按度数取前 MAX_NODES 个（度数相同按 id 排，保证确定性）。
 * 记忆库正常情况下只有几十个实体，这条只是防止异常数据把面板卡住。
 */

export interface MemoryGraphNode {
  id: string;
  name: string;
  type?: string;
  scope?: string;
  summary?: string;
  updatedAt?: string;
}

export interface MemoryGraphEdge {
  id: string;
  src: string;
  dst: string;
  relation: string;
  fact?: string;
  scope?: string;
  /** 溯源与置信只用于边的高亮/透明度，不参与布局。 */
  prov?: string | null;
  confidence?: number | null;
}

export interface MemoryGraphInput {
  nodes: readonly MemoryGraphNode[];
  edges: readonly MemoryGraphEdge[];
}

/** 节点信息量打分：用来在同一个 id 出现多份时决定留哪份（只用于挑代表，不删数据）。 */
function nodeRichness(node: MemoryGraphNode): number {
  let score = 0;
  const type = (node.type ?? '').trim();
  if (type && type !== 'unknown') score += 4;
  if ((node.summary ?? '').trim()) score += 2;
  // 名字等于 id 说明它只是 slug 的复述，信息量低于有真名的同一实体（实测 `person-primary`
  // 在项目图里叫 slug、在全局图里叫「万」，该显示「万」）。
  if (node.name.trim() && node.name.trim().toLowerCase() !== node.id.toLowerCase()) score += 1;
  return score;
}

/**
 * 归一化图输入：按 id 去重、丢掉端点不存在的边与自环。
 *
 * 为什么必须做（真 bug，不是洁癖）：全局图与项目图是两个文件，同一个实体可能在两边各存一份
 * （实测 6 个：`hangzhou`、`mocode`、`person-primary`…）。host 合并后发出 305 个节点但只有
 * 299 个唯一 id，而渲染层的 `nodeEls` 是 `Map<id, element>` —— 第二个 `<g>` 直接覆盖第一个，
 * **第一个 `<g>` 再也收不到 transform 更新，永久冻结在种子位置**，看起来就是一颗不动的碎点。
 * 6 个重复 id = 6 颗假孤点，完全凭空产生。
 *
 * 去重只删重复的**副本**，不隐藏任何真实节点；两份信息取更全的那份（见 nodeRichness）。
 */
export function normalizeGraphInput(input: MemoryGraphInput): MemoryGraphInput {
  const byId = new Map<string, MemoryGraphNode>();
  for (const node of input.nodes) {
    const id = (node.id ?? '').trim();
    if (!id) continue;
    const current = byId.get(id);
    if (!current || nodeRichness(node) > nodeRichness(current)) byId.set(id, { ...node, id });
  }
  const seenEdges = new Set<string>();
  const edges: MemoryGraphEdge[] = [];
  for (const edge of input.edges) {
    const src = (edge.src ?? '').trim();
    const dst = (edge.dst ?? '').trim();
    if (!src || !dst || src === dst) continue;
    if (!byId.has(src) || !byId.has(dst)) continue;
    // 同一条边可能被两个 scope 各发一次：按 (src,relation,dst) 去重，保留先到的。
    const key = `${src}\u0000${edge.relation}\u0000${dst}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    edges.push(edge);
  }
  return { nodes: [...byId.values()], edges };
}

export interface MemoryGraphPoint {
  x: number;
  y: number;
}

export interface MemoryGraphLayoutOptions {
  width?: number;
  height?: number;
  padding?: number;
  /** 迭代次数；默认按节点数自适应。 */
  iterations?: number;
}

/** 画布逻辑尺寸（SVG viewBox）。CSS 再把它拉伸到容器宽度。 */
export const GRAPH_WIDTH = 1200;
export const GRAPH_HEIGHT = 760;

/** 节点之间最少留的呼吸缝（半径之外）。布局与物理仿真共用。 */
export const LABEL_GAP = 12;

/** 超过这个实体数就裁掉度数最低的，避免 O(n²) 布局拖死面板。 */
export const MAX_NODES = 240;
const MAX_ITERATIONS = 240;
const MIN_ITERATIONS = 160;

/**
 * 实体球的半径：度数越高球越大（重要节点一眼看得出）。
 *
 * 这是**唯一**的半径来源 —— SVG 的 `<circle r>`、碰撞分离、标签避让全都读它。
 * 三处各写一遍的代价是：碰撞按 8px 算、画出来却是 18px，于是「明明没重叠却压在一起」。
 */
export function nodeRadius(degree: number): number {
  return 8 + Math.min(Math.max(0, degree), 8) * 1.9;
}

/** 标签用的估算字宽（10px 字号下 CJK 约 10px/字，拉丁约 5.6px/字）。 */
export function estimateLabelWidth(text: string): number {
  const chars = [...text];
  let width = 0;
  for (const char of chars) width += /[\u3000-\u9fff\uff00-\uffef]/.test(char) ? 10 : 5.6;
  return width;
}

/** 32 位 FNV-1a：只需要稳定，不需要密码学强度。 */
function fnv1a(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/** 稳定映射到 [0,1)。 */
function unit(seed: string, salt: number): number {
  return (fnv1a(`${salt}:${seed}`) % 100_000) / 100_000;
}

/** 每个实体的度数（度数决定节点半径与「重要节点」的视觉权重）。 */
export function degreeMap(input: MemoryGraphInput): Map<string, number> {
  const degree = new Map<string, number>();
  for (const node of input.nodes) degree.set(node.id, 0);
  for (const edge of input.edges) {
    if (!degree.has(edge.src) || !degree.has(edge.dst)) continue;
    degree.set(edge.src, (degree.get(edge.src) ?? 0) + 1);
    degree.set(edge.dst, (degree.get(edge.dst) ?? 0) + 1);
  }
  return degree;
}

/**
 * 计算每个节点的坐标。
 *
 * 返回的坐标保证落在 `[padding, width-padding]` 内；输入为空返回空 Map（调用方画空状态）。
 */
export function layoutGraph(
  input: MemoryGraphInput,
  options: MemoryGraphLayoutOptions = {},
): Map<string, MemoryGraphPoint> {
  const width = options.width ?? GRAPH_WIDTH;
  const height = options.height ?? GRAPH_HEIGHT;
  const padding = options.padding ?? 96;
  const degree = degreeMap(input);

  // 裁剪：按 (度数, id) 排序取前 MAX_NODES，保证同样输入得到同样子集。
  const nodes = [...input.nodes]
    .sort((left, right) => (degree.get(right.id) ?? 0) - (degree.get(left.id) ?? 0) || left.id.localeCompare(right.id))
    .slice(0, MAX_NODES);
  const ids = new Set(nodes.map((node) => node.id));
  const edges = input.edges.filter((edge) => ids.has(edge.src) && ids.has(edge.dst) && edge.src !== edge.dst);
  const positions = new Map<string, MemoryGraphPoint>();
  if (nodes.length === 0) return positions;

  const cx = width / 2;
  const cy = height / 2;
  if (nodes.length === 1) {
    positions.set(nodes[0]!.id, { x: cx, y: cy });
    return positions;
  }

  // 初始位置：黄金角螺旋，半径随序号增长。顺序固定（先按度数排序），所以完全可复现。
  const golden = Math.PI * (3 - Math.sqrt(5));
  const spawnRadius = Math.min(width, height) / 2 - padding;
  const points = nodes.map((node, index) => {
    const angle = index * golden + unit(node.id, 1) * 0.35;
    const radius = spawnRadius * (0.35 + 0.65 * Math.sqrt((index + 1) / nodes.length));
    return {
      id: node.id,
      r: nodeRadius(degree.get(node.id) ?? 0),
      x: cx + Math.cos(angle) * radius,
      y: cy + Math.sin(angle) * radius,
    };
  });
  const indexOf = new Map(points.map((point, index) => [point.id, index]));

  /**
   * 两点之间必须留的间距：各自半径 + 呼吸缝。
   * 原来的常数间距 64px 在高度数的大球旁边等于没留 —— 球本身半径就有 20px,
   * 默认径向排布下标签会压在一起。碰撞按半径算，SVG 与物理仿真共用同一个 nodeRadius。
   */
  const gapBetween = (left: { r: number }, right: { r: number }): number => left.r + right.r + LABEL_GAP;
  const maxR = points.reduce((max, point) => Math.max(max, point.r), 0);

  const area = (width - padding * 2) * (height - padding * 2);
  const ideal = Math.max(maxR * 2 + LABEL_GAP, Math.sqrt(area / points.length) * 1.2);
  const dx = new Float64Array(points.length);
  const dy = new Float64Array(points.length);
  const iterations = options.iterations ?? (points.length > 120 ? MIN_ITERATIONS : MAX_ITERATIONS);

  for (let step = 0; step < iterations; step += 1) {
    const cooling = Math.max(0.05, 1 - step / iterations);
    dx.fill(0);
    dy.fill(0);

    // 排斥：所有点两两相推。n 上限 240，所以最坏 28k 对/轮，可接受。
    for (let i = 0; i < points.length; i += 1) {
      for (let j = i + 1; j < points.length; j += 1) {
        let vx = points[i]!.x - points[j]!.x;
        let vy = points[i]!.y - points[j]!.y;
        let distance = Math.hypot(vx, vy);
        if (distance < 0.01) {
          // 完全重合时按 id 顺序拆开，避免除零与节点叠死。
          vx = (unit(points[i]!.id, 7) - 0.5) * 0.1;
          vy = (unit(points[j]!.id, 11) - 0.5) * 0.1;
          distance = 0.01;
        }
        const force = (ideal * ideal) / distance;
        const fx = (vx / distance) * force;
        const fy = (vy / distance) * force;
        dx[i]! += fx;
        dy[i]! += fy;
        dx[j]! -= fx;
        dy[j]! -= fy;
      }
    }

    // 吸引：边把两端拉近，孤立点只受排斥（会被推到外圈，正好表达「还没连上来」）。
    for (const edge of edges) {
      const from = indexOf.get(edge.src);
      const to = indexOf.get(edge.dst);
      if (from === undefined || to === undefined) continue;
      const vx = points[to]!.x - points[from]!.x;
      const vy = points[to]!.y - points[from]!.y;
      const distance = Math.max(0.01, Math.hypot(vx, vy));
      const force = (distance * distance) / ideal;
      const fx = (vx / distance) * force;
      const fy = (vy / distance) * force;
      dx[from]! += fx;
      dy[from]! += fy;
      dx[to]! -= fx;
      dy[to]! -= fy;
    }

    // 位移：限幅为 ideal * cooling，防止早期几步把节点甩出画布。
    for (let i = 0; i < points.length; i += 1) {
      const magnitude = Math.max(0.01, Math.hypot(dx[i]!, dy[i]!));
      const limit = Math.min(magnitude, ideal * cooling);
      points[i]!.x += (dx[i]! / magnitude) * limit * 0.5;
      points[i]!.y += (dy[i]! / magnitude) * limit * 0.5;
    }

    // 向心力：让整张图往中间收，否则散点会把布局顶到四角。
    for (const point of points) {
      point.x += (cx - point.x) * 0.004 * cooling;
      point.y += (cy - point.y) * 0.004 * cooling;
    }
  }

  /**
   * 最小间距补一遍：力导向的常见副作用是两个点数相近的节点最终叠在一起，
   * 画出来就是「标签互相盖住、看起来少了一个实体」。这里按固定顺序两两推开，
   * 不引入随机数，结果仍然确定。
   */
  for (let pass = 0; pass < 24; pass += 1) {
    let moved = false;
    for (let i = 0; i < points.length; i += 1) {
      for (let j = i + 1; j < points.length; j += 1) {
        let vx = points[j]!.x - points[i]!.x;
        let vy = points[j]!.y - points[i]!.y;
        let distance = Math.hypot(vx, vy);
        const minGap = gapBetween(points[i]!, points[j]!);
        if (distance >= minGap) continue;
        if (distance < 0.01) {
          const angle = (i + j) % 2 === 0 ? 0.7 : 2.4;
          vx = Math.cos(angle);
          vy = Math.sin(angle);
          distance = 0.01;
        }
        const push = (minGap - distance) / 2 + 0.5;
        const ux = vx / distance;
        const uy = vy / distance;
        points[i]!.x -= ux * push;
        points[i]!.y -= uy * push;
        points[j]!.x += ux * push;
        points[j]!.y += uy * push;
        moved = true;
      }
    }
    if (!moved) break;
  }

  /**
   * 收尾：先夹回画布，再处理「推挤 + 夹回」造成的残影。
   *
   * 只夹一次是不够的：两个节点被推到同一个角落时会被夹到**完全相同**的坐标，
   * 画出来就是少了一个实体（后画的盖住先画的）。所以按固定顺序逐个落位，
   * 撞上已落位的节点就按网格扫描找最近空位 —— 确定性、且保证每个节点都看得见。
   */
  const placed: Array<{ x: number; y: number; r: number }> = [];
  const columns = Math.max(18, Math.ceil(points.length / 11));
  const rows = Math.max(11, Math.ceil(points.length / 18));
  const cellW = (width - padding * 2) / columns;
  const cellH = (height - padding * 2) / rows;
  for (const point of points) {
    point.x = Math.min(width - padding, Math.max(padding, point.x));
    point.y = Math.min(height - padding, Math.max(padding, point.y));
    const taken = placed.some((other) => Math.hypot(other.x - point.x, other.y - point.y) < gapBetween(other, point));
    if (taken) {
      // 在所有空网格里挑**离原位置最近**的一个：从角上开始扫会把所有冲突节点排成一行，
      // 看起来像被谁摆过一遍。最近空位只做「微调」，保留力导向的形状。
      let bestX = point.x;
      let bestY = point.y;
      let bestDistance = Number.POSITIVE_INFINITY;
      let found = false;
      for (let row = 0; row < rows; row += 1) {
        for (let column = 0; column < columns; column += 1) {
          const x = padding + (column + 0.5) * cellW;
          const y = padding + (row + 0.5) * cellH;
          if (!placed.every((other) => Math.hypot(other.x - x, other.y - y) >= gapBetween(other, { r: point.r }))) continue;
          const distance = (x - point.x) ** 2 + (y - point.y) ** 2;
          if (distance < bestDistance) {
            bestDistance = distance;
            bestX = x;
            bestY = y;
            found = true;
          }
        }
      }
      if (found) {
        point.x = bestX;
        point.y = bestY;
      }
    }
    placed.push(point);
    positions.set(point.id, { x: point.x, y: point.y });
  }
  return positions;
}

/** SVG 文本转义（节点名、关系名都是用户数据，必须转义）。 */
export function escapeSvg(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 展示用截断：中文按字符数截断即可，SVG 里不换行。 */
function clip(value: string, max: number): string {
  const chars = [...value];
  return chars.length <= max ? value : `${chars.slice(0, max).join('')}…`;
}

/** 节点标签固定截断到这么多字符：再长就靠 title 与右侧详情看全名。 */
export const LABEL_MAX_CHARS = 8;

/**
 * 标签的垂直偏移：位于图上半部的球把标签放下面、下半部放上面。
 *
 * 原来按节点下标奇偶交替，结果是「谁上下」取决于渲染顺序，拖动后完全对不上。
 * 按位置决定则不管怎么动（图没有固定边界，会长成任意大小），标签都朝图的内侧让。
 *
 * `referenceCenterY` 是「内侧」的判断基准 —— 传当前内容的垂直中心，而不是画布高度的一半。
 */
export function labelOffsetY(centerY: number, radius: number, referenceCenterY: number): number {
  return centerY < referenceCenterY ? radius + 13 : -(radius + 8);
}

interface LabelBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function overlaps(left: LabelBox, right: LabelBox): boolean {
  return left.x0 < right.x1 && right.x0 < left.x1 && left.y0 < right.y1 && right.y0 < left.y1;
}

export interface LabelDeclutterOptions {
  /**
   * 标签占位框额外内边距（世界单位）。
   *
   * 估算的框按字宽算出来是"逻辑尺寸"，而真正渲染出来的文字还带着
   * `paint-order: stroke` 的 3px 描边（CSS 里用来让压在连线上的字也读得清）。
   * 不补这一圈，浏览器里的实测就会冒出几处 1~2px 的压字 —— 肉眼刚好能看出来。
   */
  pad?: number;
}

/**
 * 标签避让：算出哪些节点的标签该显示。
 *
 * 球本身靠物理碰撞永不重叠，但标签比球宽得多 —— 两个球相距 40px 不重叠，
 * 它们的 8 字标签（约 80px）照样会糊成一片。这里按优先级（度数高的先占位）
 * 贪心放标签：和已放下的标签或**任何一个球**相交就隐藏。
 *
 * 纯函数且只依赖位置，所以每帧都能重算一遍：拖动时被挤走的标签会自己让开，
 * 而不是像静态布局那样留下永远压着的那一对。
 */
export function declutterLabels(
  input: MemoryGraphInput,
  positions: Map<string, MemoryGraphPoint>,
  options: LabelDeclutterOptions = {},
): Set<string> {
  const pad = options.pad ?? 3;
  const degree = degreeMap(input);
  const circles: Array<LabelBox & { id: string }> = [];
  const entries: Array<{ id: string; name: string; point: MemoryGraphPoint; radius: number; priority: number }> = [];
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const node of input.nodes) {
    const point = positions.get(node.id);
    if (!point) continue;
    minY = Math.min(minY, point.y);
    maxY = Math.max(maxY, point.y);
  }
  // 标签朝「图的内侧」让：基准是内容自身的垂直中心。图没有固定画布，用画布中点会让
  // 整张图偏向一侧时标签全部朝同一边叠。
  const centerY = Number.isFinite(minY) && Number.isFinite(maxY) ? (minY + maxY) / 2 : 0;
  for (const node of input.nodes) {
    const point = positions.get(node.id);
    if (!point) continue;
    const links = degree.get(node.id) ?? 0;
    const radius = nodeRadius(links);
    circles.push({ id: node.id, x0: point.x - radius, y0: point.y - radius, x1: point.x + radius, y1: point.y + radius });
    entries.push({ id: node.id, name: clip(node.name || node.id, LABEL_MAX_CHARS), point, radius, priority: links });
  }
  entries.sort((left, right) => right.priority - left.priority || left.id.localeCompare(right.id));

  const visible = new Set<string>();
  const taken: LabelBox[] = [];
  for (const entry of entries) {
    const width = estimateLabelWidth(entry.name);
    const baseline = entry.point.y + labelOffsetY(entry.point.y, entry.radius, centerY);
    const box: LabelBox = {
      x0: entry.point.x - width / 2 - pad,
      x1: entry.point.x + width / 2 + pad,
      y0: baseline - 9 - pad,
      y1: baseline + 3 + pad,
    };
    // 自己的球不可能相交（偏移已经让开半径），所以这里一视同仁地全查。
    if (circles.some((circle) => overlaps(box, circle))) continue;
    if (taken.some((other) => overlaps(box, other))) continue;
    taken.push(box);
    visible.add(entry.id);
  }
  return visible;
}

export interface MemoryGraphSvgOptions {
  width?: number;
  height?: number;
  /** 节点数据属性前缀，用于面板点击/悬停定位（默认 node）。 */
  ariaLabel?: string;
}

/**
 * 把布局渲染成一段 `<svg>`。
 *
 * 节点用 `<g data-node-id>` 包住圆与文字：面板用事件委托按 data 属性找节点，
 * 不需要在 SVG 里挂行内 handler（CSP 也不允许）。
 */
export function memoryGraphSvg(
  input: MemoryGraphInput,
  layout: Map<string, MemoryGraphPoint>,
  options: MemoryGraphSvgOptions = {},
): string {
  const width = options.width ?? GRAPH_WIDTH;
  const height = options.height ?? GRAPH_HEIGHT;
  const degree = degreeMap(input);
  const nodes = input.nodes.filter((node) => layout.has(node.id));
  const edges = input.edges.filter((edge) => layout.has(edge.src) && layout.has(edge.dst));
  // 标签「朝内侧让」的基准：内容自身的垂直中心（图不再被塞进固定画布，见 view 的 fitToContent）。
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const point of layout.values()) {
    minY = Math.min(minY, point.y);
    maxY = Math.max(maxY, point.y);
  }
  const contentCenterY = Number.isFinite(minY) ? (minY + maxY) / 2 : height / 2;

  const edgeMarkup = edges
    .map((edge) => {
      const from = layout.get(edge.src)!;
      const to = layout.get(edge.dst)!;
      const middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
      const scope = edge.scope === 'global' ? 'global' : 'project';
      const confidence = typeof edge.confidence === 'number' ? edge.confidence : 0.6;
      const label =
        edges.length <= 60
          ? `<text class="mg-edge-label" x="${middle.x.toFixed(1)}" y="${(middle.y - 3).toFixed(1)}" text-anchor="middle">${escapeSvg(clip(edge.relation, 14))}</text>`
          : '';
      return `<g class="mg-edge-group" data-edge-from="${escapeSvg(edge.src)}" data-edge-to="${escapeSvg(edge.dst)}"><line class="mg-edge mg-scope-${scope}" x1="${from.x.toFixed(1)}" y1="${from.y.toFixed(1)}" x2="${to.x.toFixed(1)}" y2="${to.y.toFixed(1)}" stroke-opacity="${(0.25 + Math.max(0, Math.min(1, confidence)) * 0.55).toFixed(2)}" />${label}</g>`;
    })
    .join('');

  const nodeMarkup = nodes
    .map((node) => {
      const point = layout.get(node.id)!;
      const links = degree.get(node.id) ?? 0;
      const radius = nodeRadius(links);
      const scope = node.scope === 'global' ? 'global' : 'project';
      const type = node.type ? String(node.type) : 'unknown';
      const name = clip(node.name || node.id, LABEL_MAX_CHARS);
      // 标签朝图的内侧让（见 labelOffsetY）。基准取内容的垂直中心，而不是 viewBox 的一半 ——
      // 图没有固定画布，首帧就可能偏在一侧。交互层每帧复算，所以拖动后也成立。
      const labelY = labelOffsetY(point.y, radius, contentCenterY);
      // 节点组用 transform 定位（圆心在 0,0）：拖动时只改这一个属性，
      // 不用同时改 circle 的 cx/cy 和 text 的 x/y —— 少一处能写歪的地方。
      return `<g class="mg-node mg-scope-${scope}" transform="translate(${point.x.toFixed(1)} ${point.y.toFixed(1)})" data-node-id="${escapeSvg(node.id)}" data-node-name="${escapeSvg(node.name)}" data-node-type="${escapeSvg(type)}" data-node-scope="${escapeSvg(scope)}" data-node-degree="${links}"><title>${escapeSvg(`${node.name} · ${type} · ${links}`)}</title><circle class="mg-node-circle" r="${radius.toFixed(1)}" /><text class="mg-node-label" y="${labelY.toFixed(1)}" text-anchor="middle">${escapeSvg(name)}</text></g>`;
    })
    .join('');

  const empty = nodes.length === 0 ? '<text class="mg-empty" x="50%" y="50%" text-anchor="middle">—</text>' : '';
  // 所有内容包进 .mg-world：平移/缩放只改这一层的 transform，节点的世界坐标保持不动。
  return `<svg class="memory-graph" viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="${escapeSvg(options.ariaLabel ?? 'memory graph')}" preserveAspectRatio="xMidYMid meet"><g class="mg-world"><g class="mg-edges">${edgeMarkup}</g><g class="mg-nodes">${nodeMarkup}</g></g>${empty}</svg>`;
}

/** 选中节点的邻居（面板右侧详情用）：返回入边 + 出边，按关系名去重前先排序，保证稳定。 */
export function neighborsOf(
  input: MemoryGraphInput,
  nodeId: string,
): Array<{ edge: MemoryGraphEdge; otherId: string; otherName: string; direction: 'out' | 'in' }> {
  const names = new Map(input.nodes.map((node) => [node.id, node.name]));
  const out: Array<{ edge: MemoryGraphEdge; otherId: string; otherName: string; direction: 'out' | 'in' }> = [];
  for (const edge of input.edges) {
    if (edge.src === nodeId) out.push({ edge, otherId: edge.dst, otherName: names.get(edge.dst) ?? edge.dst, direction: 'out' });
    else if (edge.dst === nodeId) out.push({ edge, otherId: edge.src, otherName: names.get(edge.src) ?? edge.src, direction: 'in' });
  }
  return out.sort((left, right) => left.edge.relation.localeCompare(right.edge.relation) || left.otherName.localeCompare(right.otherName));
}