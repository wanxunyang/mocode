import type { Tool, ToolOutcome } from '../types.js';
import { defaultToolRuntime } from '../registry.js';
import { validateToolArguments } from '../validation.js';
import { isDeferredTool, isDeferredToolHardDisabled } from '../tool-activation.js';

/**
 * defer_execute：延迟工具的通用执行壳。
 *
 * 参数 `{ tool, arguments }`：按内层工具自己的 schema 校验后，经 coordinator 注入的
 * executeDeferred 出口交给 ToolRuntime 执行（资源锁、mutation 捕获、回滚由内层工具负责）。
 * 权限确认在内层工具上做（dispatcher 解析出内层 tool/args 后调用 checkPermission）。
 */
const NESTED_TOOLS = new Set(['defer_execute', 'search_tools']);

function err(message: string): ToolOutcome {
  return { status: 'error', code: 'INVALID_ARGUMENTS', retryable: false, output: `错误:${message}` };
}

export const deferExecuteTool: Tool = {
  name: 'defer_execute',
  risk: 'safe',
  description: [
    "Execute a deferred tool by name with its arguments, after validating them against that tool's JSON Schema.",
    'Only deferred tools currently exposed (see the system prompt) are executable; a tool that is switched off or unconfigured is not registered at all.',
    'First call `search_tools` for the tool to read its schema, then call `defer_execute({ tool, arguments })`.',
    'If validation fails, call `search_tools` again to refresh the schema; do not guess parameter names.',
    'Do not pass resident tools (read_file, write_file, run_command, …) — call those directly.',
  ].join(' '),
  parameters: {
    type: 'object',
    properties: {
      tool: {
        type: 'string',
        description: 'Name of a deferred tool (e.g. "browser", "dev_server", "sub-agent").',
      },
      arguments: {
        type: 'object',
        description: "Arguments object matching the deferred tool's JSON Schema.",
        additionalProperties: true,
      },
    },
    required: ['tool'],
    additionalProperties: false,
  },
  async execute(args, ctx): Promise<ToolOutcome> {
    if (!ctx?.executeDeferred) {
      return {
        status: 'denied',
        code: 'TOOL_DISABLED',
        retryable: false,
        output: '错误:当前 Agent 未启用延迟工具执行，无法调用 defer_execute。',
      };
    }
    const toolName = typeof args.tool === 'string' ? args.tool.trim() : '';
    if (!toolName) return err('defer_execute 需要非空 tool。');
    if (NESTED_TOOLS.has(toolName)) {
      return err(`${toolName} 不能通过 defer_execute 调用。`);
    }
    if (!isDeferredTool(toolName) || ctx.allowedToolNames?.includes(toolName)) {
      if (defaultToolRuntime.findTool(toolName)) {
        return err(`工具 ${toolName} 是常驻工具，直接调用即可，不需要 defer_execute。`);
      }
      return err(`未知工具 ${toolName}。可先调用 search_tools 查找延迟工具名。`);
    }
    if (isDeferredToolHardDisabled(toolName)) {
      return {
        status: 'denied',
        code: 'TOOL_DISABLED',
        retryable: false,
        output: `错误:工具 ${toolName} 已被配置禁用，无法执行。`,
      };
    }
    const innerTool = defaultToolRuntime.findTool(toolName);
    if (!innerTool) return err(`工具 ${toolName} 未注册。`);
    const rawArgs = args.arguments;
    const innerArgs =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
    const validation = validateToolArguments(innerTool, innerArgs);
    if (!validation.valid) {
      return {
        status: 'error',
        code: validation.code,
        retryable: false,
        output:
          `错误:工具 ${toolName} 参数无效: ${validation.message}\n` +
          `若上下文被压缩过或不确定参数定义，请先调用 search_tools({ tool_names: ["${toolName}"] }) 重新获取 schema。`,
      };
    }
    return await ctx.executeDeferred(toolName, innerArgs);
  },
};
