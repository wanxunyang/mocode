import type { ChatMessage } from '../llm/index.js';

const READ_HEADER = /^\[artifact source=read_file path=.+ hash=sha256:[a-f0-9]{64}\]$/;
const NUMBERED_LINE = /^ *([1-9]\d*)\t/;
/**
 * 两道门槛都刻意放得很低。read_file 结果的中位数只有约 1,600 字符,原来的
 * `MIN_RESULT_CHARS = 4_000` 让 86% 的真实读取连机制都进不来,实测总收益 0.60%。
 * 现在只拦「短到省略也没意义」的结果,并仍要求省下实打实的字符数才改写,
 * 避免为几行重复引入与 TUI 不一致的表示。
 */
const MIN_RESULT_CHARS = 600;
const MIN_SAVED_CHARS = 200;

/**
 * 从实际会发出的工具结果中复用原文。持久化历史和工具界面仍持有完整结果。
 *
 * 版本表**跨用户轮保留**:同一 path + 同一 file hash 的内容只要还在 history 里,
 * 再次读到的相同行就该省略——那部分原文模型依然看得见,不因对话推进而失效。
 * 安全性由三条共同保证:①按 `path + hash` 索引,文件一改旧表自然不命中;
 * ②只省略逐字完全相同的行;③被压缩/截断过的结果不参与(见下方两个 `continue`)。
 * 早先的副本若已被 compaction 摘要掉,它就不在 history 里,本函数自然也找不到它。
 */
export function compactOverlappingReads(history: ChatMessage[]): ChatMessage[] {
  const earlierVersions = new Map<string, string | Set<string>>();
  let result = history;
  for (let i = 0; i < history.length; i++) {
    const message = history[i];
    if (message.role !== 'tool' || typeof message.content !== 'string') continue;
    const content = message.content;
    const headerEnd = content.indexOf('\n');
    if (headerEnd < 0 || !READ_HEADER.test(content.slice(0, headerEnd))) continue;
    if (content.includes('…[已截断')) continue;
    const header = content.slice(0, headerEnd);
    const previous = earlierVersions.get(header);
    if (previous === undefined) {
      earlierVersions.set(header, content);
      continue;
    }
    const prior =
      typeof previous === 'string'
        ? new Set(previous.split('\n').filter((line) => NUMBERED_LINE.test(line)))
        : previous;
    earlierVersions.set(header, prior);
    const output: string[] = [header];
    let start = 0;
    let end = 0;
    const flush = (): void => {
      if (!start) return;
      output.push(`[Lines ${start}–${end} already shown above for this file version.]`);
      start = 0;
    };
    for (const line of content.slice(headerEnd + 1).split('\n')) {
      const match = NUMBERED_LINE.exec(line);
      const number = Number(match?.[1]);
      if (match && content.length >= MIN_RESULT_CHARS && prior.has(line)) {
        if (start && number !== end + 1) flush();
        if (!start) start = number;
        end = number;
      } else {
        flush();
        output.push(line);
      }
      if (match) prior.add(line);
    }
    flush();
    const compacted = output.join('\n');
    if (content.length - compacted.length < MIN_SAVED_CHARS) continue;
    if (result === history) result = history.slice();
    result[i] = { ...message, content: compacted };
  }
  return result;
}
