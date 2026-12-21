import type OpenAI from 'openai';
import type { Tool, ToolOutcome } from '../types.js';
import { defaultToolRuntime } from '../registry.js';
import {
  DEFERRED_TOOL_NAMES,
  deferredToolSummary,
  isDeferredTool,
  isDeferredToolHardDisabled,
  searchDeferredToolNames,
} from '../tool-activation.js';

/**
 * search_tools：延迟层工具的发现入口（纯读、无状态、可重复调用）。
 *
 * 返回命中工具的**完整 JSON Schema**，写进 tool_result（纯消息追加，不改 tools 数组），
 * 模型据此知道参数，再用 defer_execute 执行。不记录「已加载」状态——重复调用结果一致。
 *
 * 可用性逐次判定：被配置否决的延迟工具（env gate、媒体类别没开开关或没配齐）既不进清单、
 * 也不返回 schema —— 对模型而言它就不存在，而不是「列出来但提示不可用」。
 */
const DEFAULT_TOP_K = 20;
const MAX_TOP_K = 50;

function toOutcome(status: ToolOutcome['status'], output: string): ToolOutcome {
  return { status, code: status === 'success' ? 'OK' : 'INVALID_ARGUMENTS', retryable: false, output };
}

export const searchToolsTool: Tool = {
  name: 'search_tools',
  risk: 'safe',
  description: [
    'Discover deferred tools and get their full JSON Schema.',
    `Only tools available under the current configuration are listed (${DEFERRED_TOOL_NAMES.length} known in total); the system prompt names the ones exposed right now.`,
    'They are hidden from the tools array; pass `tool_names` for exact lookups and/or `queries` (Chinese or English keywords) for fuzzy lookups.',
    'Returns the complete parameter schema in the tool result (it stays in conversation history). Call once per tool as needed, then invoke it through `defer_execute`.',
    'Searching is idempotent and read-only; do not call it every step unless you need a schema you do not have in context.',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      tool_names: {
        type: 'array',
        items: { type: 'string' },
        description: 'Exact deferred tool names to fetch schemas for.',
      },
      queries: {
        type: 'array',
        items: { type: 'string' },
        description: 'Keyword queries matched against tool names, summaries and aliases (Chinese or English).',
      },
      top_k: {
        type: 'integer',
        description: `Maximum fuzzy hits to return (default ${DEFAULT_TOP_K}, max ${MAX_TOP_K}). Exact tool_names are never truncated.`,
      },
    },
    additionalProperties: false,
  },
  async execute(args, ctx): Promise<ToolOutcome> {
    const resident = new Set(ctx?.allowedToolNames);
    const requestedNames = Array.isArray(args.tool_names)
      ? args.tool_names.map((value) => String(value).trim()).filter(Boolean)
      : [];
    const queries = Array.isArray(args.queries)
      ? args.queries.map((value) => String(value).trim()).filter(Boolean)
      : [];
    if (requestedNames.length === 0 && queries.length === 0) {
      return toOutcome('error', '错误:search_tools 需要非空 tool_names 或 queries。');
    }

    const topK =
      typeof args.top_k === 'number' && Number.isFinite(args.top_k)
        ? Math.min(MAX_TOP_K, Math.max(1, Math.floor(args.top_k)))
        : DEFAULT_TOP_K;

    const exact: string[] = [];
    const unknown: string[] = [];
    const notDeferred: string[] = [];
    const unavailable: string[] = [];
    const seen = new Set<string>();
    for (const name of requestedNames) {
      if (isDeferredTool(name)) {
        if (isDeferredToolHardDisabled(name)) {
          if (!unavailable.includes(name)) unavailable.push(name);
        } else if (resident.has(name)) {
          notDeferred.push(name);
        } else if (!seen.has(name)) {
          seen.add(name);
          exact.push(name);
        }
      } else if (defaultToolRuntime.findTool(name)) {
        notDeferred.push(name);
      } else {
        unknown.push(name);
      }
    }

    const fuzzy = searchDeferredToolNames(queries).filter(
      (name) => !seen.has(name) && !resident.has(name) && !isDeferredToolHardDisabled(name),
    );
    const truncated = fuzzy.length > topK;
    const fuzzyHits = fuzzy.slice(0, topK);
    const hits = [...exact, ...fuzzyHits];

    const lines: string[] = [];
    lines.push(
      `Matched ${hits.length} deferred tool(s)${truncated ? ` (keyword hits truncated to top_k=${topK} of ${fuzzy.length})` : ''}.`,
    );
    if (unknown.length > 0) lines.push(`Unknown deferred tools: ${unknown.join(', ')}.`);
    if (unavailable.length > 0) {
      lines.push(
        `Not available under the current configuration (not registered, no schema): ${unavailable.join(', ')}. ` +
          'Tell the user it must be enabled and configured in settings instead of retrying.',
      );
    }
    if (notDeferred.length > 0) {
      lines.push(
        `Already available in the tools array (call directly, no defer_execute needed): ${notDeferred.join(', ')}.`,
      );
    }
    if (hits.length === 0) {
      return toOutcome('error', lines.join('\n'));
    }

    for (const name of hits) {
      const tool = defaultToolRuntime.findTool(name);
      if (!tool) {
        lines.push(`- ${name}: registered metadata but not found in registry.`);
        continue;
      }
      const schema: Record<string, unknown> = {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters as OpenAI.FunctionParameters,
      };
      lines.push(`## ${name}`);
      lines.push(`Summary: ${deferredToolSummary(name)}`);
      lines.push('Schema:');
      lines.push('```json');
      lines.push(JSON.stringify(schema, null, 2));
      lines.push('```');
    }
    lines.push('Execute with: defer_execute({ tool: "<name>", arguments: { ... } }).');
    return toOutcome('success', lines.join('\n'));
  },
};
