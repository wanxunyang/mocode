import fs from 'node:fs';
import path from 'node:path';

// 场景和意图只是分类词表；两者的关联完全来自工作区里的实际转移。
const intents: [string, RegExp][] = [
  ['对比', /对比|相比|区别|比较|compare/i],
  ['追问原因', /为什么|原因|为啥|怎么回事|\bwhy\b/i],
  ['询问耗时', /耗时|多久|多长时间|how long/i],
  ['确认范围', /范围|涉及|边界|职责|scope/i],
  ['通俗解释', /大白话|通俗|解释|讲讲|explain/i],
  ['询问指标', /准确率|召回|指标|精度|accuracy/i],
  ['提交', /提交|\bcommit\b/i],
  ['打包', /打包|\bpackage\b/i],
  ['验证', /测试|实测|验证|试试|\btest\b/i],
  ['优化', /优化|更好|改进|improve/i],
  ['修复', /修复|修一下|\bfix\b/i],
  ['实现', /实现|落地|开始做|改吧|implement/i],
  ['追问', /[?？]/],
];

export function sceneOf(turn: {
  terminationReason: string;
  editedFiles?: readonly string[];
  finalText: string | null;
}): string {
  if (turn.terminationReason !== 'completed') return '任务中断';
  if (turn.editedFiles?.length) return '文件修改';
  const text = turn.finalText?.slice(0, 800) ?? '';
  if (/准确率|召回率|训练结果|accuracy/i.test(text)) return '评估结果';
  if (/根因|异常|报错|故障|\bbug\b/i.test(text)) return '问题分析';
  if (/方案|建议|设计|proposal/i.test(text)) return '方案讨论';
  return '一般回复';
}

export function weight(ts: number, now: number): number {
  return Number.isFinite(ts) ? 2 ** (-Math.max(0, now - ts) / (30 * 86400000)) : 0;
}

export function recentLines(file: string): string[] {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, 65536));
      const n = fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      return buf.toString('utf8', 0, n).split('\n');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

let pending: { file: string; session: string; scene: string } | undefined;

export function rememberScene(
  stats: string | null,
  session: string | undefined,
  scene: string,
  now = Date.now(),
): string {
  pending = undefined;
  if (!stats || !session) return '';
  const file = path.join(path.dirname(stats), 'suggestion-habits.jsonl');
  pending = { file, session, scene };
  const scores = new Map<string, number>();
  for (const line of recentLines(file)) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (row.scene !== scene || !intents.some(([name]) => name === row.intent)) continue;
      scores.set(row.intent, (scores.get(row.intent) ?? 0) + weight(row.ts, now));
    } catch {
      /* 忽略截断行 */
    }
  }
  const top = [...scores]
    .filter(([, score]) => score >= 1.25)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  return top.length
    ? `本项目在「${scene}」后常见的真实下一句意图（近期加权排序）：${top.map(([key]) => key).join('、')}`
    : '';
}

export function observeInput(stats: string | null, session: string | undefined, input: string): void {
  const prev = pending;
  pending = undefined;
  if (!prev || !stats || session !== prev.session || path.dirname(stats) !== path.dirname(prev.file)) return;
  if (input.length > 300 || /```|不要|不用|别再|先别|暂不|禁止|don't|do not/i.test(input)) return;
  const intent = intents.find(([, pattern]) => pattern.test(input))?.[0];
  if (!intent) return;
  try {
    fs.mkdirSync(path.dirname(prev.file), { recursive: true });
    fs.appendFileSync(prev.file, JSON.stringify({ ts: Date.now(), scene: prev.scene, intent }) + '\n');
  } catch {
    /* 统计不可写不影响发送 */
  }
}
