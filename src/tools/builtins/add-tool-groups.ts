import type { Tool, ToolOutcome } from '../types.js';
import { ON_DEMAND_GROUPS, ON_DEMAND_TOOL_NAMES } from '../tool-activation.js';

/**
 * add_tool_groups：模型按需扩容本会话工具面。
 *
 * frontend（browser / screenshot）、computer（computer / run_flow）、subagent（sub-agent）
 * 三簇默认不进每步 schema；模型调用本工具把整簇或簇内单个工具加入本会话，下一步生效，
 * 本会话内保持（/clear、/resume、/cd 重置）。env 显式 false 的簇是硬否决，加载不了。
 */
function err(message: string): ToolOutcome {
  return { status: 'error', code: 'INVALID_ARGUMENTS', retryable: false, output: `错误:${message}` };
}

export const addToolGroupsTool: Tool = {
  name: 'add_tool_groups',
  risk: 'safe',
  description: [
    'Load on-demand capability groups (or individual tools within them) into the tool surface for the rest of this session.',
    `On-demand groups: frontend (${ON_DEMAND_TOOL_NAMES.filter((n) => n === 'browser' || n === 'screenshot').join(', ')}), ` +
      'computer (computer, run_flow), subagent (sub-agent).',
    'These tools are hidden by default; pass group names in `groups` or individual tool names in `tools` (either or both).',
    'Newly added tools become callable on the NEXT model step: finish any read-only calls you are sure about now and put calls that depend on the new tools on the next step.',
    'Groups cannot be removed during the session.',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      groups: {
        type: 'array',
        items: { type: 'string', enum: [...ON_DEMAND_GROUPS] },
        description: 'On-demand capability groups to load. Do not repeat a group.',
      },
      tools: {
        type: 'array',
        items: { type: 'string', enum: [...ON_DEMAND_TOOL_NAMES] },
        description: 'Individual on-demand tool names to load (e.g. "browser", "sub-agent"). Do not repeat a tool.',
      },
      reason: {
        type: 'string',
        description: 'Concise evidence-based reason these capabilities are now required.',
      },
    },
    required: ['reason'],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    if (!ctx?.activateTools) {
      return {
        status: 'denied',
        code: 'TOOL_DISABLED',
        retryable: false,
        output: '错误:当前 Agent 未启用动态工具策略，无法调用 add_tool_groups。',
      };
    }
    const groups = Array.isArray(args.groups) ? args.groups.map((value) => String(value)) : [];
    const tools = Array.isArray(args.tools) ? args.tools.map((value) => String(value)) : [];
    if (groups.length === 0 && tools.length === 0) {
      return err('add_tool_groups 需要非空 groups 或 tools 数组。');
    }
    const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
    if (!reason) return err('add_tool_groups 需要非空 reason。');

    const result = ctx.activateTools({ groups, tools });
    const details = [
      result.added.length > 0
        ? `Added on-demand tools: ${result.added.join(', ')}. They are callable on the next model step.`
        : 'No new tools were added.',
      result.already.length > 0 ? `Already available: ${result.already.join(', ')}.` : '',
      result.rejected.length > 0 ? `Rejected: ${result.rejected.join('; ')}.` : '',
    ]
      .filter(Boolean)
      .join('\n');
    return {
      status: result.added.length > 0 ? 'success' : 'error',
      code: result.added.length > 0 ? 'OK' : 'INVALID_ARGUMENTS',
      retryable: false,
      output: details,
    };
  },
};
