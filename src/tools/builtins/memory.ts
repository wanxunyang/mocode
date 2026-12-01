import type { Tool, ToolCapabilities, ToolContext, ToolRisk } from '../types.js';
import { memorySaveTool } from './memory-save.js';
import { memoryUpdateTool } from './memory-update.js';
import { memoryForgetTool } from './memory-forget.js';
import { memoryGraphTool } from './memory-graph.js';
import { memorySearchTool } from './memory-search.js';
import { memoryListTool } from './memory-list.js';

/**
 * 记忆工具面合并成单个带 `op` 枚举的工具。
 *
 * 为什么合并:六个 memory 工具各带一份 schema 进每步工具面,合计 3190 token。字段高度重叠
 * (id/type/status/scope/action 反复出现),六段独立前言也在重复同一句「这是长期记忆」。
 *
 * 为什么用 `op` 而不是 `action`:R1.5 的 `action`(trigger 成立时具体做什么)是**记忆数据字段**,
 * memory_save/memory_update 都在用它。memory_graph 原本也把调度字段叫 `action`,合并时若沿用
 * 就会撞名。取 `op` 作调度字段,`action` 保持原意,JSONL 持久化格式零迁移。
 *
 * 为什么子工具对象仍然保留:它们 export 给测试直接调用 execute(绕开 dispatch),同时也是合并
 * schema 的**单一事实源**——properties 与 required 都从子工具派生,不手抄一遍。
 *
 * ⚠ 合并的代价是这个工具在三个维度上不再是单一语义,必须按 op 动态判定,否则会退化:
 *   - risk:search/list 只读无副作用,不该每次弹权限确认 → resolveRisk
 *   - capabilities:search 应走读锁并发,写 op 走串行 → resolveCapabilities
 *   - plan 模式:plan 只读,但其中的 search/list 仍应可用 → planAllowed
 */

/** 图谱子动作,全部由 memoryGraphTool 的 action 参数分派。 */
const GRAPH_OPS = ['neighbors', 'path', 'add', 'stats', 'orphans', 'resolve_orphan'] as const;
/** 合并后的 op 全集。 */
const OPS = ['save', 'update', 'forget', 'search', 'list', ...GRAPH_OPS] as const;

/** 直接转发给对应子工具的 op。 */
const SUB_TOOL: Record<string, Tool> = {
  save: memorySaveTool,
  update: memoryUpdateTool,
  forget: memoryForgetTool,
  search: memorySearchTool,
  list: memoryListTool,
};

/** 只读 op:无持久副作用,可用于风险判定与 plan 放行。 */
const READ_ONLY_OPS = new Set(['search', 'list', 'neighbors', 'path', 'stats', 'orphans']);

type PropertySchema = { description?: string; [key: string]: unknown };

/**
 * 合并子工具的 properties。同名属性保留**描述最长**的那份——`id`/`type`/`status`/`scope`
 * 在多个子工具里重复出现,取信息量最大的版本。
 *
 * memory_graph 的 `action` 单独排除:它是该子工具自己的调度枚举,合并后由 `op` 取代。
 * 保留下来的是 memory_save/memory_update 的 R1.5 数据字段,语义不同,不能混。
 */
function mergeProperties(): Record<string, PropertySchema> {
  const merged: Record<string, PropertySchema> = {};
  for (const tool of [...Object.values(SUB_TOOL), memoryGraphTool]) {
    const properties = (tool.parameters as { properties?: Record<string, PropertySchema> }).properties ?? {};
    for (const [key, schema] of Object.entries(properties)) {
      if (tool === memoryGraphTool && key === 'action') continue;
      const previous = merged[key];
      if (!previous || (schema.description?.length ?? 0) > (previous.description?.length ?? 0)) {
        merged[key] = schema;
      }
    }
  }
  return merged;
}

/**
 * 该 op 的必填字段。从子工具 schema 派生,不另抄一份。
 *
 * 合并后 schema 只能声明 `required: ['op']`——不同 op 的必填集互斥(save 要 name/summary/body,
 * forget 只要 id)。这里补回按 op 的必填检查,保住合并前 ajv 级别的报错时机与完整清单。
 */
function requiredFor(op: string): string[] {
  const tool = SUB_TOOL[op] ?? memoryGraphTool;
  const required = (tool.parameters as { required?: string[] }).required ?? [];
  return required.filter((key) => key !== 'action');
}

/** 该 op 的调度能力。只读 op 取读锁,写 op 串行(对齐合并前六个工具各自的声明)。 */
function capabilitiesFor(op: string): ToolCapabilities {
  if (op === 'search') return { effect: 'read', concurrency: 'parallel', resources: () => ['memory-store'] };
  if (op === 'list') return { effect: 'read', concurrency: 'serial', resources: () => ['memory-store'] };
  // neighbors/path/stats/orphans 只读,但合并前 memory_graph 统一按写处理走串行(调用不频繁,简化)。
  // 保持一致:混合工具按最保守能力声明,避免「同一个工具在不同 op 下锁语义不同」带来调度复杂度。
  return { effect: 'write', concurrency: 'serial', resources: () => ['memory-store'] };
}

export const memoryTool: Tool = {
  name: 'memory',
  risk: 'confirm',
  description:
    "Long-term memory: entries + the knowledge-graph layer. Pick op; only that op's fields apply. " +
    'save: store a cross-session entry (name/summary/body required) — non-obvious facts/decisions/pitfalls only; the title enters the startup index. ' +
    'update: patch an entry in place by id (pass only fields to change; trigger/action accept "" to clear). ' +
    'forget: archive (default) or hard-delete by id; pinned entries refuse. ' +
    'search: keyword search returning full body, plus graph facts with one-hop context and reusable practices. ' +
    'list: the index only (id/name/summary, no body); entries marked NO-TRIGGER need a trigger via update. ' +
    'neighbors: BFS 1-3 hops around an entity (optional relation filter); path: shortest path, max 6 hops; ' +
    'add: add a triple src --relation--> dst (an identical existing edge is invalidated, not deleted); ' +
    'stats: graph size overview; orphans: read-only listing of disconnected edges, each with a verdict and candidate anchors; ' +
    'resolve_orphan: act on ONE orphan edge the USER approved — never on your own judgement.',
  parameters: {
    type: 'object',
    properties: {
      op: {
        type: 'string',
        enum: [...OPS],
        description: 'Which operation to run. Read the field descriptions for that op only.',
      },
      ...mergeProperties(),
    },
    required: ['op'],
  },
  resolveRisk(args): ToolRisk {
    return READ_ONLY_OPS.has(String(args.op ?? '').trim()) ? 'safe' : 'confirm';
  },
  resolveCapabilities(args): ToolCapabilities {
    return capabilitiesFor(String(args.op ?? '').trim());
  },
  planAllowed(args): boolean {
    return READ_ONLY_OPS.has(String(args.op ?? '').trim());
  },
  async execute(args: Record<string, unknown>, ctx?: ToolContext) {
    const op = String(args.op ?? '').trim();
    if (!op) {
      return `错误:缺少 op。可用 ${OPS.join('/')}。`;
    }
    if (!(OPS as readonly string[]).includes(op)) {
      return `错误:未知 op "${op}",可用 ${OPS.join('/')}。`;
    }

    const missing = requiredFor(op).filter((key) => {
      const value = args[key];
      return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
    });
    if (missing.length > 0) {
      return `错误:op="${op}" 缺少必填参数 ${missing.join('/')}——请一次性补齐,不要在重试时只补其中一个。`;
    }

    const sub = SUB_TOOL[op];
    if (sub) return sub.execute(args, ctx);
    // 图谱子动作:把 op 映射回 memoryGraphTool 自己的 action 调度字段。
    return memoryGraphTool.execute({ ...args, action: op }, ctx);
  },
};
