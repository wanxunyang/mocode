import type { GraphSim } from './memory-graph-sim.js';

interface SurfaceEdge {
  fromIndex: number;
  toIndex: number;
  line: SVGLineElement;
  label: SVGTextElement | null;
  group: SVGGElement;
}

interface SurfaceState {
  width: number;
  height: number;
  x: number;
  y: number;
  zoom: number;
  selected: string | null;
  focused: boolean;
  relatedNodes: ReadonlySet<SVGGElement>;
  relatedEdges: ReadonlySet<SVGGElement>;
  visibleLabels: ReadonlySet<string>;
  labelOffsets: ReadonlyMap<string, number>;
}

/** 大图沿用 SVG 的样式和仿真坐标，合并为一张画布以减少 Chromium 分层。 */
export function attachMemoryGraphSurface(
  viewport: HTMLElement, svg: SVGSVGElement, sim: GraphSim, nodeEls: ReadonlyMap<string, SVGGElement>, edges: SurfaceEdge[],
) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  canvas.className = 'memory-graph-surface';
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', svg.getAttribute('aria-label') ?? '');
  viewport.prepend(canvas);
  viewport.classList.add('has-graph-surface');
  const style = getComputedStyle(viewport);
  const get = (name: string) => style.getPropertyValue(name).trim();
  const accent = get('--color-accent');
  const warn = get('--color-warn');
  const muted = get('--color-muted');
  const subtle = get('--color-subtle');
  const ink = get('--color-ink');
  const background = get('--surface-sunken');
  const font = get('--font-outlier');

  const nodes = sim.ids.map((id, index) => {
    const group = nodeEls.get(id)!;
    return { id, index, group, name: group.querySelector('.mg-node-label')?.textContent ?? '',
      fill: group.dataset.nodeScope === 'global' ? warn : accent };
  });
  const lines = edges.map(({ fromIndex, toIndex, line, label, group }) => ({
    fromIndex, toIndex, group, name: label?.textContent ?? '',
    color: line.classList.contains('mg-scope-global') ? warn : muted,
    dash: line.classList.contains('mg-navigation') ? [5, 4] : [],
    opacity: Number(line.getAttribute('stroke-opacity')),
  }));

  return {
    draw(state: SurfaceState): void {
      const dpr = devicePixelRatio || 1;
      const width = Math.round(state.width * dpr);
      const height = Math.round(state.height * dpr);
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.setTransform(state.zoom * dpr, 0, 0, state.zoom * dpr, state.x * dpr, state.y * dpr);
      ctx.textAlign = 'center';
      ctx.font = `9px ${font}`;
      ctx.fillStyle = subtle;
      for (const line of lines) {
        const active = state.relatedEdges.has(line.group);
        ctx.globalAlpha = line.opacity * (state.focused && !active ? 0.1 : 1);
        ctx.strokeStyle = line.color;
        ctx.lineWidth = active ? 2 : 1.1;
        ctx.setLineDash(line.dash);
        const x1 = sim.x[line.fromIndex]!, y1 = sim.y[line.fromIndex]!;
        const x2 = sim.x[line.toIndex]!, y2 = sim.y[line.toIndex]!;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        if (active && line.name) {
          ctx.globalAlpha = 1;
          ctx.fillText(line.name, (x1 + x2) / 2, (y1 + y2) / 2 - 3);
        }
      }
      ctx.setLineDash([]);
      ctx.font = `10px ${font}`;
      const marginX = 140 * state.zoom;
      const marginY = 40 * state.zoom;
      for (const { id, index, group, name, fill } of nodes) {
        const x = sim.x[index]!, y = sim.y[index]!;
        const screenX = x * state.zoom + state.x, screenY = y * state.zoom + state.y;
        if (screenX < -marginX || screenX > state.width + marginX || screenY < -marginY || screenY > state.height + marginY) continue;
        const selected = state.selected === id;
        ctx.globalAlpha = state.focused && !state.relatedNodes.has(group) ? 0.18 : 1;
        ctx.beginPath();
        ctx.arc(x, y, sim.radius[index]!, 0, Math.PI * 2);
        ctx.fillStyle = fill;
        ctx.fill();
        ctx.lineWidth = selected ? 2.5 : 1.5;
        ctx.strokeStyle = selected ? ink : background;
        ctx.stroke();
        const offset = state.labelOffsets.get(id);
        if (offset !== undefined && state.visibleLabels.has(id)) {
          ctx.strokeStyle = background;
          ctx.lineWidth = 3;
          ctx.strokeText(name, x, y + offset);
          ctx.fillStyle = muted;
          ctx.fillText(name, x, y + offset);
        }
      }
    },
    destroy(): void {
      canvas.remove();
      viewport.classList.remove('has-graph-surface');
    },
  };
}
