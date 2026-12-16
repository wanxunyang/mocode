/**
 * 按需工具激活：frontend / computer / subagent / memory / extras 五个工具簇默认不进每步
 * schema，模型调用 add_tool_groups 后把指定簇或簇内单个工具加入本会话工具面。
 *
 * - 激活状态存在 ContextState（随 /clear、/resume、/cd 重置），同一会话后续 step / 轮次保持。
 * - env 显式 false（/fe off · /cu off · /subagent off · MEMORY_ENABLED=false）是硬否决：激活工具也无法加回来。
 * - extras 无 env gate，随时可加载。
 * - 该模块只做纯解析与集合运算，不依赖 registry / agent。
 */
import {
  isFrontendRouteAllowed,
  isComputerUseRouteAllowed,
  isMemoryEnabled,
  isSubAgentRouteAllowed,
} from '../config/index.js';
import { TOOL_GROUPS } from '../config/profiles.js';
import type { ToolActivationRequest, ToolActivationResult } from './types.js';

/** 默认不暴露、由 add_tool_groups 按需加载的工具簇。 */
export const ON_DEMAND_GROUPS = ['frontend', 'computer', 'subagent', 'memory', 'extras'] as const;
export type OnDemandGroup = (typeof ON_DEMAND_GROUPS)[number];

const ON_DEMAND_GROUP_SET = new Set<string>(ON_DEMAND_GROUPS);

/** 可被按需激活的工具名集合（五个按需簇的并集）。 */
export const ON_DEMAND_TOOL_NAMES: readonly string[] = ON_DEMAND_GROUPS.flatMap((group) => TOOL_GROUPS[group]);

const ON_DEMAND_TOOL_SET = new Set<string>(ON_DEMAND_TOOL_NAMES);

/** 簇 → 硬否决判定（显式 env=false 才禁用；未设置/true 都允许按需加载）。 */
const GROUP_ROUTE_ALLOWED: Record<OnDemandGroup, () => boolean> = {
  frontend: isFrontendRouteAllowed,
  computer: isComputerUseRouteAllowed,
  subagent: isSubAgentRouteAllowed,
  // memory 簇受 MEMORY_ENABLED（含 legacy profile 派生）门控；关闭时不许加载。
  memory: isMemoryEnabled,
  extras: () => true,
};

function isOnDemandGroup(value: string): value is OnDemandGroup {
  return ON_DEMAND_GROUP_SET.has(value);
}

export function onDemandGroupForTool(toolName: string): OnDemandGroup | undefined {
  for (const group of ON_DEMAND_GROUPS) {
    if (TOOL_GROUPS[group].includes(toolName)) return group;
  }
  return undefined;
}

export function isOnDemandTool(toolName: string): boolean {
  return ON_DEMAND_TOOL_SET.has(toolName);
}

/** 工具的簇级 env 硬否决；非按需工具恒 false。 */
export function isOnDemandToolHardDisabled(toolName: string): boolean {
  const group = onDemandGroupForTool(toolName);
  if (!group) return false;
  return !GROUP_ROUTE_ALLOWED[group]();
}

/** 把激活状态叠加到禁用集：未激活的按需工具始终禁用；已激活且未被 env 硬否决则放行。 */
export function applyOnDemandActivation(disabled: Set<string>, activated: readonly string[] | undefined): void {
  const active = new Set(activated ?? []);
  for (const name of ON_DEMAND_TOOL_NAMES) {
    if (isOnDemandToolHardDisabled(name) || !active.has(name)) disabled.add(name);
    else disabled.delete(name);
  }
}

/**
 * 解析并应用一次 add_tool_groups 请求。
 * `groups` 与 `tools` 的条目都接受簇名（按需簇会整簇展开）或单个工具名。
 * 未知名字 / 非按需簇 / 被 env 硬否决的工具进入 rejected；已常驻的工具进入 already。
 */
export function applyToolActivation(
  state: { activatedTools?: string[] },
  request: ToolActivationRequest,
  registry: { findTool(name: string): unknown },
): ToolActivationResult {
  const tokens = [...(request.groups ?? []), ...(request.tools ?? [])].map((value) => value.trim()).filter(Boolean);
  const candidates: string[] = [];
  const rejected: string[] = [];

  for (const token of tokens) {
    if (isOnDemandGroup(token)) {
      for (const member of TOOL_GROUPS[token]) candidates.push(member);
      continue;
    }
    if (ON_DEMAND_TOOL_SET.has(token)) {
      candidates.push(token);
      continue;
    }
    if (registry.findTool(token)) {
      candidates.push(token);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(TOOL_GROUPS, token)) {
      rejected.push(`${token}: not an on-demand group`);
      continue;
    }
    rejected.push(`${token}: unknown tool`);
  }

  const active = new Set(state.activatedTools ?? []);
  const added: string[] = [];
  const already: string[] = [];
  const seen = new Set<string>();

  for (const name of candidates) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (!registry.findTool(name)) {
      rejected.push(`${name}: unknown tool`);
      continue;
    }
    if (!isOnDemandTool(name)) {
      already.push(name);
      continue;
    }
    if (isOnDemandToolHardDisabled(name)) {
      rejected.push(`${name}: disabled by configuration`);
      continue;
    }
    if (active.has(name)) {
      already.push(name);
      continue;
    }
    active.add(name);
    added.push(name);
  }

  if (added.length > 0) state.activatedTools = [...active];
  return { added, already, rejected, activated: [...active] };
}
