/**
 * 延迟工具层：低频工具的完整 schema 默认不进每步 `tools` 数组（系统提示只列
 * 「名字 + 一句摘要」），模型调用 search_tools 拿到 schema（写进 tool_result），再通过
 * defer_execute 按内层 schema 校验并执行。
 *
 * - 延迟工具集合 = DEFERRED_TOOL_METADATA 的键（TOOL_GROUPS 的五个按需簇）。
 * - env 显式 false（/fe off · /cu off · /subagent off · MEMORY_ENABLED=false）是硬否决。
 * - extras 无 env gate，随时可执行。
 * - 本模块只做纯判定，不依赖 registry / agent。
 */
import {
  isFrontendRouteAllowed,
  isComputerUseRouteAllowed,
  isMemoryEnabled,
  isSubAgentRouteAllowed,
} from '../config/index.js';
import {
  DEFERRED_TOOL_METADATA,
  DEFERRED_TOOL_NAMES,
  TOOL_GROUPS,
  deferredToolSummary,
  describeDeferredTools,
  searchDeferredToolNames,
} from '../config/profiles.js';

export {
  DEFERRED_TOOL_METADATA,
  DEFERRED_TOOL_NAMES,
  deferredToolSummary,
  describeDeferredTools,
  searchDeferredToolNames,
};

const DEFERRED_TOOL_SET = new Set<string>(DEFERRED_TOOL_NAMES);

type DeferredGroup = 'frontend' | 'computer' | 'subagent' | 'memory' | 'extras';

const DEFERRED_GROUPS: readonly DeferredGroup[] = ['frontend', 'computer', 'subagent', 'memory', 'extras'];

/** 簇 → 硬否决判定（显式 env=false 才禁用；未设置/true 都允许延迟执行）。 */
const GROUP_ROUTE_ALLOWED: Record<DeferredGroup, () => boolean> = {
  frontend: isFrontendRouteAllowed,
  computer: isComputerUseRouteAllowed,
  subagent: isSubAgentRouteAllowed,
  // memory 簇受 MEMORY_ENABLED（含 legacy profile 派生）门控。
  memory: isMemoryEnabled,
  extras: () => true,
};

export function deferredGroupForTool(toolName: string): DeferredGroup | undefined {
  for (const group of DEFERRED_GROUPS) {
    if (TOOL_GROUPS[group].includes(toolName)) return group;
  }
  return undefined;
}

export function isDeferredTool(toolName: string): boolean {
  return DEFERRED_TOOL_SET.has(toolName);
}

/** 工具的簇级 env 硬否决；非常驻/非延迟工具恒 false。 */
export function isDeferredToolHardDisabled(toolName: string): boolean {
  const group = deferredGroupForTool(toolName);
  if (!group) return false;
  return !GROUP_ROUTE_ALLOWED[group]();
}
