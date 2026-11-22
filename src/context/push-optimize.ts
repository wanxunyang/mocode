// push-time 结构化压缩:可重取工具结果在进 history 前的一次表示变换。
//
// 与 pressure 阶段(age-aware/pipeline)的分工:
//  - pressure 阶段只在占用过高时压缩「旧的 Cold 内容」;
//  - 本模块在每个可重取结果进 history 时就压一次,压低每步重发的 history 体积。
//
// 三条不变量(与 pipeline 一致,别破坏):
//  1. 纯函数、零 IO、永不抛错;任何异常回落 cap 后的原文。
//  2. 只作用于可重取工具(run_command/grep/glob/web_search/web_fetch)。read_file 不在列:
//     edit_file 依赖行号,且 code encoder 无损、没有压缩空间。
//  3. 节省不足阈值就保留原文,避免为几个字符引入与 TUI 不一致的格式。
//
// 被压掉的逐字原文由调用方(session/store.ts 的 archiveToolResult)归档并留指针,
// 所以模型看到的是压缩表示,用户仍可取回原文。

import { config } from '../config/index.js';
import { capToolResultForHistory } from '../session/compact.js';
import { optimizeToolResult } from './pipeline.js';

/** push-time 压缩覆盖的工具集合。 */
export const PUSH_OPTIMIZE_TOOLS: ReadonlySet<string> = new Set([
  'run_command',
  'grep',
  'glob',
  'web_search',
  'web_fetch',
]);

/** 采纳压缩结果的最小节省比例(相对原始输出)。不足此值视为噪声。 */
export const PUSH_OPTIMIZE_MIN_SAVING = 0.15;

/**
 * 计算进 history 的内容。
 *
 * 输入必须是**原始** output,不能是 cap 之后的残余:截断成 head+tail 后再交给 encoder,
 * 结构化识别必然失败,压缩退化为零收益。
 *
 * encoded 的绝对长度仍由 optimizeToolResult 末尾的 capToolResultForHistory 兜住,
 * 因此本函数返回值永不超过对应工具的 history 上限。
 */
export function optimizeForPush(
  name: string,
  output: string,
  argsRaw: string,
  enabled: boolean = config.contextPushOptimize,
): string {
  const capped = (): string => capToolResultForHistory(name, output);
  if (!enabled || !output || !PUSH_OPTIMIZE_TOOLS.has(name)) return capped();
  try {
    const encoded = optimizeToolResult(name, output, argsRaw, { phase: 'push', age: 0, isCold: false });
    return encoded.length <= output.length * (1 - PUSH_OPTIMIZE_MIN_SAVING) ? encoded : capped();
  } catch {
    return capped();
  }
}
