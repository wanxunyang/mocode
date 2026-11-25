/**
 * 记忆知识图谱的布局与 SVG 生成。
 *
 * 为什么值得测：布局是纯函数，但「确定性」是它的功能要求而不是实现细节 ——
 * 同一张图第二次打开如果整体洗牌，用户会以为记忆库变了。所以这里断言两件事：
 * 1. 同输入 → 逐点相同的坐标；
 * 2. 坐标永远落在画布内（力导向最容易在散点上把节点甩出边界）。
 *
 * 另外 SVG 是拼字符串，节点名来自用户数据，转义错了就是注入面。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GRAPH_HEIGHT,
  GRAPH_WIDTH,
  degreeMap,
  declutterLabels,
  escapeSvg,
  layoutGraph,
  memoryGraphSvg,
  neighborsOf,
  normalizeGraphInput,
  selectMemoryGraphView,
  type MemoryGraphInput,
} from '../../packages/work-app/src/renderer/memory-graph.js';

const input: MemoryGraphInput = {
  nodes: [
    { id: 'e-mocode', name: 'mocode', type: 'tool', scope: 'project' },
    { id: 'e-dsh', name: 'DSH', type: 'tool', scope: 'project' },
    { id: 'e-wxy', name: 'wxy', type: 'person', scope: 'global' },
    { id: 'e-usage', name: 'usage-daily.jsonl', type: 'file', scope: 'project' },
  ],
  edges: [
    { id: 'r1', src: 'e-mocode', dst: 'e-dsh', relation: 'part-of', scope: 'project', confidence: 0.9 },
    { id: 'r2', src: 'e-wxy', dst: 'e-mocode', relation: 'maintains', scope: 'global', confidence: 0.8 },
    { id: 'r3', src: 'e-mocode', dst: 'e-usage', relation: 'writes', scope: 'project', confidence: 0.7 },
  ],
};

test('布局是确定性的：同输入两次计算逐点相同', () => {
  const first = layoutGraph(input);
  const second = layoutGraph(input);
  assert.equal(first.size, input.nodes.length);
  for (const [id, point] of first) {
    const again = second.get(id);
    assert.ok(again, `${id} 两轮布局都应有坐标`);
    assert.equal(point.x, again.x, `${id}.x 不确定`);
    assert.equal(point.y, again.y, `${id}.y 不确定`);
  }
});

test('坐标永远落在画布内（留出 padding）', () => {
  const padding = 44;
  const layout = layoutGraph(input, { width: 640, height: 400, padding });
  for (const [id, point] of layout) {
    assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y), `${id} 坐标必须是有限数`);
    assert.ok(point.x >= padding && point.x <= 640 - padding, `${id}.x 越界: ${point.x}`);
    assert.ok(point.y >= padding && point.y <= 400 - padding, `${id}.y 越界: ${point.y}`);
  }
});

test('空图返回空布局；单节点落在画布正中', () => {
  assert.equal(layoutGraph({ nodes: [], edges: [] }).size, 0);
  const single = layoutGraph({ nodes: [{ id: 'only', name: 'only' }], edges: [] }, { width: 400, height: 200 });
  assert.deepEqual(single.get('only'), { x: 200, y: 100 });
});

test('度数：一条边给两端各加一；指向不存在节点的边不计', () => {
  const degree = degreeMap({
    nodes: [
      { id: 'a', name: 'a' },
      { id: 'b', name: 'b' },
    ],
    edges: [
      { id: '1', src: 'a', dst: 'b', relation: 'r' },
      { id: '2', src: 'a', dst: 'ghost', relation: 'r' },
    ],
  });
  assert.equal(degree.get('a'), 1);
  assert.equal(degree.get('b'), 1);
});

test('SVG 带出每个节点与每条边，且转义用户数据', () => {
  const nasty: MemoryGraphInput = {
    nodes: [
      { id: 'x"><script>alert(1)</script>', name: '<img src=x onerror=alert(1)>', type: 'tool', scope: 'project' },
    ],
    edges: [],
  };
  const layout = layoutGraph(nasty);
  const svg = memoryGraphSvg(nasty, layout);
  assert.match(svg, /<svg class="memory-graph"/);
  assert.ok(svg.includes(`viewBox="0 0 ${GRAPH_WIDTH} ${GRAPH_HEIGHT}"`));
  assert.ok(!svg.includes('<script>'), 'script 标签必须被转义');
  assert.ok(!svg.includes('<img'), 'img 标签必须被转义');
  assert.match(svg, /data-node-id="/, '节点必须带 data-node-id 供事件委托');

  const full = memoryGraphSvg(input, layoutGraph(input));
  for (const node of input.nodes) assert.ok(full.includes(`data-node-id="${node.id}"`), `缺节点 ${node.id}`);
  assert.equal((full.match(/<line class="mg-edge/g) ?? []).length, input.edges.length);
});

test('节点名过长时截断，但完整值留在 title 里', () => {
  const long: MemoryGraphInput = {
    nodes: [{ id: 'n1', name: '这是一个非常非常非常长的实体名称用来验证截断行为', type: 'fact', scope: 'project' }],
    edges: [],
  };
  const svg = memoryGraphSvg(long, layoutGraph(long));
  assert.ok(svg.includes('…'), '超长名称应带省略号');
  assert.ok(svg.includes('这是一个非常非常非常长的实体名称用来验证截断行为'), '完整名称应留在 title 里');
});

test('大图保留全部连通分量和孤立节点，坐标唯一且稳定', () => {
  const nodes = Array.from({ length: 300 }, (_, index) => ({ id: `n${index}`, name: `n${index}` }));
  const edges = Array.from({ length: 269 }, (_, index) => ({
    id: `e${index}`,
    src: `n${index}`,
    dst: `n${index + 1}`,
    relation: 'next',
  }));
  const big: MemoryGraphInput = { nodes, edges };
  const view = selectMemoryGraphView(big, { owner: 'n0' });
  const layout = layoutGraph(view);
  assert.equal(layout.size, nodes.length);
  assert.equal(new Set([...layout.values()].map(({ x, y }) => `${x},${y}`)).size, nodes.length);
  assert.deepEqual(layout, layoutGraph(view));
  const svg = memoryGraphSvg(view, layout);
  assert.equal((svg.match(/data-node-id=/g) ?? []).length, nodes.length);
  assert.equal((svg.match(/<line class="mg-edge/g) ?? []).length, edges.length);
});

test('总图展示间接相连的节点、独立分量和孤立点，仅显式按工作区筛选', () => {
  const nodes = [
    { id: 'owner', name: '机主', scope: 'global' },
    { id: 'project', name: '项目', type: 'Project', workspace: 'a' },
    { id: 'indirect', name: '间接连接', workspace: 'a' },
    { id: 'isolated', name: '孤立节点', workspace: 'a' },
    { id: 'remote-1', name: '另一个工作区', workspace: 'b' },
    { id: 'remote-2', name: '独立分量', workspace: 'b' },
    { id: 'global-isolated', name: '孤立的全局节点', scope: 'global' },
  ];
  const edges = [
    { id: 'e1', src: 'owner', dst: 'project', relation: 'workspace' },
    { id: 'e2', src: 'project', dst: 'indirect', relation: 'owns' },
    { id: 'e3', src: 'remote-1', dst: 'remote-2', relation: 'owns' },
  ];
  const graph = { nodes, edges };
  assert.deepEqual(selectMemoryGraphView(graph, { owner: 'owner' }), graph);
  assert.deepEqual(selectMemoryGraphView(graph, { owner: 'owner', workspace: 'a' }), {
    nodes: nodes.slice(0, 4),
    edges: edges.slice(0, 2),
  });
  assert.deepEqual(
    selectMemoryGraphView(graph, { owner: 'owner', workspace: 'global' }).nodes.map(({ id }) => id),
    ['owner', 'global-isolated'],
  );
});

test('neighborsOf 同时给出出边与入边，按关系名稳定排序', () => {
  const neighbors = neighborsOf(input, 'e-mocode');
  assert.deepEqual(
    neighbors.map((item) => `${item.direction}:${item.edge.relation}`),
    ['in:maintains', 'out:part-of', 'out:writes'],
  );
  assert.equal(neighborsOf(input, 'nobody').length, 0);
});

test('normalizeGraphInput 按 id 去重：重复 id 只留一份，且布局只有一个坐标', () => {
  // 真 bug 回归：全局图与项目图各存一份同 id 实体，合并后 305 节点 / 299 唯一 id，
  // 渲染层 Map<id, element> 被第二个 `<g>` 覆盖，第一个永远收不到 transform（假孤点）。
  const dup: MemoryGraphInput = {
    nodes: [
      { id: 'person-primary', name: 'person-primary', scope: 'project' },
      { id: 'person-primary', name: '万', type: 'Person', scope: 'global', summary: '规范用户实体' },
      { id: 'hangzhou', name: 'hangzhou', scope: 'project' },
      { id: 'hangzhou', name: 'hangzhou', scope: 'global' },
    ],
    edges: [
      { id: 'e1', src: 'person-primary', dst: 'hangzhou', relation: 'lives_in' },
      // 同一个 scope 目录各发一次的同一条边，只留一条。
      { id: 'e2', src: 'person-primary', dst: 'hangzhou', relation: 'lives_in' },
    ],
  };
  const normalized = normalizeGraphInput(dup);
  assert.equal(normalized.nodes.length, 2, '重复 id 只应留一份');
  assert.equal(normalized.edges.length, 1, '同 (src,relation,dst) 的边只留一条');
  // 留信息更全的那份：全局份有 type 与真名。
  const person = normalized.nodes.find((node) => node.id === 'person-primary');
  assert.equal(person?.name, '万');

  const layout = layoutGraph(normalized);
  assert.equal(layout.size, 2, '布局每个 id 只有一个坐标');
  assert.equal((memoryGraphSvg(normalized, layout).match(/data-node-id="person-primary"/g) ?? []).length, 1);
});

test('normalizeGraphInput 丢掉悬空边与自环', () => {
  const dirty: MemoryGraphInput = {
    nodes: [
      { id: 'a', name: 'a' },
      { id: 'b', name: 'b' },
      { id: '', name: '空 id' },
    ],
    edges: [
      { id: '1', src: 'a', dst: 'ghost', relation: 'r' },
      { id: '2', src: 'a', dst: 'a', relation: 'self' },
      { id: '3', src: 'a', dst: 'b', relation: 'keep' },
    ],
  };
  const normalized = normalizeGraphInput(dirty);
  assert.deepEqual(
    normalized.nodes.map((node) => node.id),
    ['a', 'b'],
  );
  assert.deepEqual(
    normalized.edges.map((edge) => edge.id),
    ['3'],
  );
});

test('escapeSvg 覆盖五个危险字符', () => {
  assert.equal(escapeSvg(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;');
});

test('画布常量与默认 viewBox 一致（改一处忘另一处会红）', () => {
  const svg = memoryGraphSvg(input, layoutGraph(input));
  assert.ok(svg.includes(`viewBox="0 0 ${GRAPH_WIDTH} ${GRAPH_HEIGHT}"`));
});

/**
 * 标签显隐的三条规矩（都是"一闪一闪"的回归护栏）。
 *
 * 闪的真正根因不是位置抖动，而是**整层标签一起切换**：收敛期把可见集合压成"重点标签"，
 * 静止后再一次性放出来，屏幕上就是一片字突然消失又突然冒出来。这里锁住的是新的约定：
 * 运动期只做减法（不新增），但绝不把已经在显示的那层藏掉。
 */
// 三个球挤在同一点、名字也长：上下两侧只够放两个标签，第三个在任何模式下都无位可放。
// 这正是"收敛期一片标签被挤掉"的最小复现 —— 物理上重叠的球会被分离力推开，
// 但一瞬间的拥挤足以让整层标签被判成冲突。
const overlapInput: MemoryGraphInput = {
  nodes: ['a', 'b', 'c'].map((id) => ({
    id,
    name: `${id}${id}${id}${id}${id}${id}${id}${id}${id}${id}${id}${id}`,
    type: 'fact',
    scope: 'project' as const,
  })),
  edges: [],
};
const overlapPositions = new Map(['a', 'b', 'c'].map((id) => [id, { x: 0, y: 0 }] as const));

test('运动期不藏掉已经在显示的标签（即使此刻无位可放）', () => {
  const frozen = declutterLabels(overlapInput, overlapPositions, {
    motionOnly: true,
    previousVisible: new Set(['a', 'b', 'c']),
  });
  assert.deepEqual([...frozen.visible].sort(), ['a', 'b', 'c'], '冻结集合：已显示的标签全部留在原处');

  const settled = declutterLabels(overlapInput, overlapPositions, {
    motionOnly: false,
    previousVisible: new Set(['a', 'b', 'c']),
  });
  assert.ok(settled.visible.size < 3, '静止期照旧按冲突隐藏，不能三个都压上去');
});

test('运动期不新增标签：不在冻结集合里的低度数节点不冒出', () => {
  const frozen = declutterLabels(overlapInput, overlapPositions, {
    motionOnly: true,
    previousVisible: new Set(['a']),
  });
  assert.deepEqual([...frozen.visible], ['a'], '只保留上一帧就有的那个');

  // 度数够高的枢纽例外：运动中也值得读它的名字。
  const hub: MemoryGraphInput = {
    nodes: [
      { id: 'hub', name: 'hub', type: 'fact', scope: 'project' },
      ...Array.from({ length: 5 }, (_, index) => ({ id: `p${index}`, name: `p${index}`, scope: 'project' as const })),
    ],
    edges: Array.from({ length: 5 }, (_, index) => ({ id: `e${index}`, src: 'hub', dst: `p${index}`, relation: 'r' })),
  };
  const positions = new Map([
    ['hub', { x: 0, y: 0 }],
    ...Array.from({ length: 5 }, (_, index) => [`p${index}`, { x: index * 200, y: 0 }] as const),
  ]);
  const withHub = declutterLabels(hub, positions, { motionOnly: true, previousVisible: new Set<string>() });
  assert.ok(withHub.visible.has('hub'), '度数 5 的枢纽在运动期仍应显示');
});
