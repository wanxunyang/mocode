/**
 * 延迟工具层：低频工具的完整 schema 默认不进每步 `tools` 数组（系统提示只列
 * 「名字 + 一句摘要」），模型调用 search_tools 拿到 schema（写进 tool_result），再通过
 * defer_execute 按内层 schema 校验并执行。
 *
 * - 延迟工具集合 = DEFERRED_TOOL_METADATA 的键（TOOL_GROUPS 的六个按需簇）。
 * - 可用性判定单点在 config 的 isDeferredToolAllowed：
 *   env 显式 false（/fe off · /cu off · /subagent off · MEMORY_ENABLED=false）是硬否决；
 *   media 三个工具各看自己的 MEDIA_<KIND>_ENABLED + 完整配置（URL/Key/模型），没开或没配齐就不可见；
 *   extras 无 gate，随时可执行。
 * - 「不可用」= 不在 search_tools 的清单里、不给 schema、defer_execute 直接拒绝。
 * - 本模块只做纯判定，不依赖 registry / agent。
 */
import { availableDeferredToolNames, isDeferredToolAllowed } from '../config/index.js';
import {
  DEFERRED_TOOL_METADATA,
  DEFERRED_TOOL_NAMES,
  DEFERRED_GROUP_NAMES,
  deferredGroupForTool as groupForTool,
  deferredToolSummary,
  describeDeferredTools,
  searchDeferredToolNames,
  type DeferredGroupName,
} from '../config/profiles.js';

export {
  DEFERRED_TOOL_METADATA,
  DEFERRED_TOOL_NAMES,
  DEFERRED_GROUP_NAMES,
  deferredToolSummary,
  describeDeferredTools,
  searchDeferredToolNames,
  availableDeferredToolNames,
  type DeferredGroupName,
};

const DEFERRED_TOOL_SET = new Set<string>(DEFERRED_TOOL_NAMES);

export function deferredGroupForTool(toolName: string): DeferredGroupName | undefined {
  return groupForTool(toolName);
}

export function isDeferredTool(toolName: string): boolean {
  return DEFERRED_TOOL_SET.has(toolName);
}

/** 工具的簇级硬否决（env gate 或媒体类别未启用/未配齐）。 */
export function isDeferredToolHardDisabled(toolName: string): boolean {
  return isDeferredTool(toolName) && !isDeferredToolAllowed(toolName);
}
