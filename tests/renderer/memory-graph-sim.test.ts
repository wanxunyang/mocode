/**
 * 记忆图谱的物理仿真。
 *
 * 这里的断言对应用户能看见的三件事，任何一条破了都是「图谱看着不对」：
 * 1. **确定性**：同一张图重开一次不能洗牌（坐标逐位相同）；
 * 2. **不重叠**：任何时候两个球都不能盖在一起 —— 这是力学平衡给不了的，
 *    只有位置硬分离能保证，所以必须验证它真的生效（半径按度数算，不是常数）；
 * 3. **有动能**：拖走一个节点后松手，连着的邻居会真的被弹簧带走，而不是原地不动。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GRAPH_HEIGHT,
  GRAPH_WIDTH,
  layoutGraph,
  nodeRadius,
  type MemoryGraphInput,
} from '../../packages/work-app/src/renderer/memory-graph.js';
import {
  ALPHA_MIN,
  createGraphSim,
  graphSimActive,
  graphSimMinGap,
  graphSimPositions,
  pinGraphSimNode,
  reheatGraphSim,
  releaseGraphSimNode,
  settleGraphSim,
  stepGraphSim,
  graphSimBounds,
} from '../../packages/work-app/src/renderer/memory-graph-sim.js';

const input: MemoryGraphInput = {
  nodes: [
    { id: 'hub', name: 'mocode', type: 'tool', scope: 'project' },
    { id: 'a', name: 'DSH', type: 'tool', scope: 'project' },
    { id: 'b', name: 'runtime', type: 'file', scope: 'project' },
    { id: 'c', name: 'person', type: 'person', scope: 'global' },
    { id: 'lonely', name: 'late', type: 'fact', scope: 'project' },
  ],
  edges: [
    { id: 'r1', src: 'hub', dst: 'a', relation: 'part-of' },
    { id: 'r2', src: 'hub', dst: 'b', relation: 'uses' },
    { id: 'r3', src: 'c', dst: 'hub', relation: 'maintains' },
  ],
};

/** 连成一串的大图：用来压出重叠（节点数上去了，布局种子再准也会挤）。 */
function denseInput(count: number): MemoryGraphInput {
  const nodes = Array.from({ length: count }, (_, index) => ({ id: `n${index}`, name: `n${index}`, type: 'fact' }));
  const edges = Array.from({ length: count - 1 }, (_, index) => ({
    id: `e${index}`,
    src: `n${index}`,
    dst: `n${index + 1}`,
    relation: 'next',
  }));
  // 再补几条跨段边，制造"被拉成一团"的局部拥挤。
  for (let index = 0; index + 7 < count; index += 7) {
    edges.push({ id: `x${index}`, src: `n${index}`, dst: `n${index + 7}`, relation: 'near' });
  }
  return { nodes, edges };
}

test('仿真状态从种子布局建立，节点与边一一对应', () => {
  const seed = layoutGraph(input);
  const sim = createGraphSim(input, seed);
  assert.equal(sim.ids.length, input.nodes.length);
  assert.equal(sim.links.length, input.edges.length, '同一对实体只留一条弹簧，这里没有重复对');
  for (let index = 0; index < sim.ids.length; index += 1) {
    assert.ok(Number.isFinite(sim.x[index]!), `${sim.ids[index]} 初始 x 必须有限`);
    assert.ok(Number.isFinite(sim.y[index]!), `${sim.ids[index]} 初始 y 必须有限`);
    assert.ok(sim.radius[index]! > 0, `${sim.ids[index]} 必须有半径`);
  }
});

test('半径跟着度数长：孤立点最小', () => {
  assert.ok(nodeRadius(6) > nodeRadius(0), '度数高的球应该更大');
  const degree = new Map<string, number>();
  for (const edge of input.edges) {
    degree.set(edge.src, (degree.get(edge.src) ?? 0) + 1);
    degree.set(edge.dst, (degree.get(edge.dst) ?? 0) + 1);
  }
  assert.equal(nodeRadius(degree.get('hub') ?? 0) > nodeRadius(degree.get('lonely') ?? 0), true);
});

test('确定性：同样步数后逐点相同', () => {
  const seed = layoutGraph(input);
  const left = createGraphSim(input, seed);
  const right = createGraphSim(input, seed);
  for (let step = 0; step < 120; step += 1) {
    stepGraphSim(left);
    stepGraphSim(right);
  }
  for (let index = 0; index < left.ids.length; index += 1) {
    assert.equal(left.x[index], right.x[index], `${left.ids[index]} 拖动前 x 应可复现`);
    assert.equal(left.y[index], right.y[index], `${left.ids[index]} 拖动前 y 应可复现`);
  }
});

test('静止后不重叠，且形状不被夹进固定矩形（没有边界墙）', () => {
  const dense = denseInput(60);
  const sim = createGraphSim(dense, layoutGraph(dense));
  const steps = settleGraphSim(sim);
  assert.ok(steps > 0, '应该真的步进过（alpha 会衰减到下限）');
  assert.equal(graphSimActive(sim), false, `静止后 alpha 必须触底（${sim.alpha} <= ${ALPHA_MIN}）`);
  assert.ok(graphSimMinGap(sim) > -0.5, `两球不许重叠：最小净间距 ${graphSimMinGap(sim).toFixed(2)}`);

  // 关键回归：早期版本把每个点夹回 [padding, w-padding]，整张图被压成贴边的方阵。
  // 现在没有边界墙，所以至少有一个方向的包围盒应当超出 viewBox —— 说明它是自己长出来的。
  const bounds = graphSimBounds(sim);
  const spans = [bounds.maxX - bounds.minX > GRAPH_WIDTH - 96, bounds.maxY - bounds.minY > GRAPH_HEIGHT - 96];
  assert.ok(
    spans.some(Boolean),
    `图应长到超出固定画布（实际 ${(bounds.maxX - bounds.minX).toFixed(0)}×${(bounds.maxY - bounds.minY).toFixed(0)}）`,
  );
});

test('拖动一个节点：邻居被弹簧带走（有动能）', () => {
  const sim = createGraphSim(input, layoutGraph(input));
  settleGraphSim(sim);
  const hubIndex = sim.index.get('hub')!;
  const aIndex = sim.index.get('a')!;
  const distanceBefore = Math.hypot(sim.x[hubIndex]! - sim.x[aIndex]!, sim.y[hubIndex]! - sim.y[aIndex]!);

  // 把 hub 拖到画布另一头并钉住，跑几帧。
  pinGraphSimNode(sim, 'hub', GRAPH_WIDTH * 0.85, GRAPH_HEIGHT * 0.2);
  let aMoved = 0;
  const originX = sim.x[aIndex]!;
  const originY = sim.y[aIndex]!;
  for (let step = 0; step < 40; step += 1) {
    reheatGraphSim(sim, 0.3);
    stepGraphSim(sim);
    aMoved = Math.hypot(sim.x[aIndex]! - originX, sim.y[aIndex]! - originY);
    if (aMoved > 12) break;
  }
  assert.ok(aMoved > 2, `邻居应该被拉着走（实际位移 ${aMoved.toFixed(2)}px）`);
  assert.ok(sim.x[hubIndex] === GRAPH_WIDTH * 0.85, '被钉住的点不能自己漂走');
  const distanceAfter = Math.hypot(sim.x[hubIndex]! - sim.x[aIndex]!, sim.y[hubIndex]! - sim.y[aIndex]!);
  assert.ok(Number.isFinite(distanceAfter) && distanceAfter !== distanceBefore);
  assert.equal(graphSimMinGap(sim) > -1.5, true, '拖动过程中也不能把球压到一起');
});

test('松手后交接速度：节点继续滑行一段再停', () => {
  const sim = createGraphSim(input, layoutGraph(input));
  settleGraphSim(sim);
  pinGraphSimNode(sim, 'hub', 200, 200);
  stepGraphSim(sim);
  releaseGraphSimNode(sim, 'hub', { x: 18, y: 0 });
  const startX = sim.x[sim.index.get('hub')!]!;
  reheatGraphSim(sim, 0.6);
  for (let step = 0; step < 6; step += 1) stepGraphSim(sim);
  assert.ok(sim.x[sim.index.get('hub')!]! > startX + 1, '松手初速度应该让它先朝甩出方向走一段');
  settleGraphSim(sim);
  assert.equal(graphSimActive(sim), false, '最后仍然能停下来（不会永动）');
});

test('空图不炸：没有节点时 alpha 触底、坐标表为空', () => {
  const sim = createGraphSim({ nodes: [], edges: [] }, new Map());
  stepGraphSim(sim);
  assert.equal(sim.ids.length, 0);
  assert.equal(graphSimPositions(sim).size, 0);
});

test('同一对实体多条事实只建一条弹簧（否则连线成倍变硬）', () => {
  const duplicated: MemoryGraphInput = {
    nodes: [
      { id: 'p', name: 'p' },
      { id: 'q', name: 'q' },
    ],
    edges: [
      { id: '1', src: 'p', dst: 'q', relation: 'a' },
      { id: '2', src: 'q', dst: 'p', relation: 'b' },
    ],
  };
  const sim = createGraphSim(duplicated, layoutGraph(duplicated));
  assert.equal(sim.links.length, 1);
});
