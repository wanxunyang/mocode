type Note = Record<string, unknown>;
const clean = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const key = (value: unknown) => clean(value).normalize('NFKC').toLowerCase();
const constraint = /误触发|误判率|漏判率|召回率|准确率|响应时间|首屏耗时|首字延迟|低延迟|超时|内存占用|内存泄漏|显存占用|显存不足|并发冲突|资源竞争|竞态条件|数据一致性|幂等性|权限隔离|缓存命中率|上下文压缩|重复投递|数据去重|断点续跑|断点恢复|失败重试|冷启动|吞吐量|丢帧|卡顿|透明背景|窗口阴影|false positives?|latency|memory leak|race condition|rate limit|timeout|throughput/gi;

function evidence(note: Note) {
  const topic = key(note.topic);
  const summary = clean(note.summary);
  const origins = [key(note.fromSession), key(note.seededFrom).replaceAll('\\', '/')].filter(Boolean);
  if (!topic || topic === '未归类' || !summary || !origins.length || !note.id || note.status !== 'active' || note.scope !== 'project') return;
  const entities = new Set([topic, ...(Array.isArray(note.related) ? note.related.map(key) : [])]);
  const text = key(summary);
  const issues = new Set(text.match(constraint) ?? []);
  // 共享实体本身必须描述具体问题，而不能只是同一个产品、用户或目录。
  for (const entity of entities) {
    if (entity.length >= 3 && /(?:过慢|失败|瓶颈|溢出|冲突|丢失|限制|泄漏|阻塞|延迟|抖动|去重|同步|压缩|隔离|恢复|重试)$/.test(entity) && text.includes(entity)) issues.add(entity);
  }
  return { note, topic, origins, entities, issues, text };
}

export function pairKey(a: string, b: string) {
  return JSON.stringify([key(a), key(b)].sort());
}

export function discoverLinks(notes: Note[], current: string, hidden: Set<string>) {
  const rows = notes.map(evidence).filter((e): e is NonNullable<typeof e> => !!e);
  const candidates = new Map<string, {pair:string; left:Note; right:Note; issues:string[]; linked:boolean; sources:Set<string>}>();
  for (const a of rows.filter(row => row.topic === key(current))) {
    for (const b of rows) {
      if (a.topic === b.topic || a.note.id === b.note.id || a.text === b.text || a.origins.some(o => b.origins.includes(o))) continue;
      const pair = pairKey(a.topic,b.topic);
      if (hidden.has(pair)) continue;
      const issues = [...a.issues].filter(issue => b.issues.has(issue));
      if (!issues.length) continue;
      const linked = issues.some(issue => a.entities.has(issue) && b.entities.has(issue));
      const prior = candidates.get(pair);
      const sources = prior?.sources ?? new Set<string>();
      sources.add(a.origins[0]);
      sources.add(b.origins[0]);
      if (!prior || issues.length > prior.issues.length || (issues.length === prior.issues.length && linked && !prior.linked)) {
        candidates.set(pair, {pair,left:a.note,right:b.note,issues,linked,sources});
      }
    }
  }
  return [...candidates.values()].sort((a,b) => b.issues.length-a.issues.length || Number(b.linked)-Number(a.linked) || b.sources.size-a.sources.size || a.pair.localeCompare(b.pair)).slice(0,3);
}
