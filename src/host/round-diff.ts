/** Myers 最短编辑路径。仅记录增删坐标，连续相同行不分配节点。 */
interface Edit {
  x: number;
  y: number;
  add: boolean;
  prev?: Edit;
}

function edits(a: string[], b: string[]): Edit[] | null {
  const frontier = new Map<number, { x: number; last?: Edit }>();
  frontier.set(1, { x: 0 });
  // 限制全量重写时的搜索开销；超限不把未匹配的区域冒充整段修改。
  for (let d = 0; d <= 1000; d++) {
    for (let k = -d; k <= d; k += 2) {
      const left = frontier.get(k - 1);
      const down = frontier.get(k + 1);
      const add = k === -d || (k !== d && left!.x < down!.x);
      const from = add ? down! : left!;
      let x = from.x + (add ? 0 : 1);
      let y = x - k;
      let last = from.last;
      if (d) last = { x: from.x, y: y - (add ? 1 : 0), add, prev: last };
      while (x < a.length && y < b.length && a[x] === b[y]) {
        x++;
        y++;
      }
      if (x === a.length && y === b.length) {
        const result: Edit[] = [];
        for (let e = last; e; e = e.prev) result.push(e);
        return result.reverse();
      }
      frontier.set(k, { x, last });
    }
  }
  return null;
}

function lines(text: string | null): string[] {
  return text ? text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n') : [];
}

export function roundDiff(path: string, before: string | null, after: string | null): string | null {
  const a = lines(before);
  const b = lines(after);
  const headers = [`--- ${before === null ? '/dev/null' : `a/${path}`}`, `+++ b/${path}`];
  if (!a.length && !b.length) return '';
  if (!a.length || !b.length) {
    const rows = a.length ? a : b;
    return [
      ...headers,
      `@@ -${a.length ? 1 : 0},${a.length} +${b.length ? 1 : 0},${b.length} @@`,
      ...rows.map((line) => (a.length ? '-' : '+') + line),
    ].join('\n');
  }
  const changes = edits(a, b);
  if (!changes) return null;
  if (!changes.length) return '';
  const out = headers;
  for (let i = 0; i < changes.length; ) {
    const first = changes[i]!;
    const start = Math.max(0, first.x - 3);
    const newStart = first.y - (first.x - start);
    let x = start;
    let y = newStart;
    const header = out.push('') - 1;
    // 相邻区块的上下文重叠或相接时合并。
    while (i < changes.length && changes[i]!.x - x <= 6) {
      const e = changes[i++]!;
      while (x < e.x) {
        out.push(' ' + a[x++]);
        y++;
      }
      if (e.add) out.push('+' + b[y++]);
      else out.push('-' + a[x++]);
    }
    const end = Math.min(a.length, x + 3);
    while (x < end) {
      out.push(' ' + a[x++]);
      y++;
    }
    out[header] = `@@ -${start + 1},${x - start} +${newStart + 1},${y - newStart} @@`;
  }
  return out.join('\n');
}
