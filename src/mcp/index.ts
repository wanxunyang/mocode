import type { Tool, ToolOutcome } from '../tools/types.js';
import { readMcpServers } from './config.js';
import { McpClient } from './client.js';
import type { McpServerSpec } from './types.js';

const clients = new Map<string, McpClient>();
let startupWarnings: string[] = [];

/**
 * 维护 / 内省类远程工具名的后缀。这些工具与「本轮编码任务」无关,却和别的工具一样
 * 每轮把 JSON schema 发进请求(固定开销),模型几乎永远不会主动调用。
 *
 * 只在 server **没有**配置 includeTools 时生效——显式白名单是用户的明确意图,
 * 不能被这里静默改写。想保留某个被裁掉的工具,写 includeTools 或 excludeTools 明确的补集。
 * 与 tokless 的 bounded MCP proxy 同策略(Context Mode 9→4、ProjectMem 17→5)。
 */
const MAINTENANCE_TOOL_SUFFIXES: readonly string[] = [
  'stat',
  'stats',
  'doctor',
  'info',
  'version',
  'health',
  'ping',
  'upgrade',
  'purge',
  'login',
  'logout',
  'resume',
];

/** `MOCODE_MCP_TOOL_FILTER=false` 关闭默认裁剪(逐 server 的 includeTools/excludeTools 仍生效)。 */
function defaultToolFilterEnabled(): boolean {
  return process.env.MOCODE_MCP_TOOL_FILTER !== 'false';
}

function isMaintenanceTool(remoteName: string): boolean {
  const lower = remoteName.toLowerCase();
  return MAINTENANCE_TOOL_SUFFIXES.some(
    (suffix) => lower === suffix || lower.endsWith(`_${suffix}`) || lower.endsWith(`-${suffix}`),
  );
}

/** getMcpTools 最近一次计算的工具面统计(供启动 banner 展示被裁掉的 schema)。 */
export interface McpToolSurfaceStats {
  /** 已注册给模型的工具数(实际进 schema 的部分)。 */
  registered: number;
  /** 因维护/内省类判断而被裁掉的工具数。 */
  trimmed: number;
  /** 被裁掉的完整工具名(`mcp__server__tool`),便于用户判断是否需要写白名单。 */
  trimmedNames: string[];
}

let toolSurfaceStats: McpToolSurfaceStats = { registered: 0, trimmed: 0, trimmedNames: [] };

export function getMcpToolSurfaceStats(): McpToolSurfaceStats {
  return { ...toolSurfaceStats, trimmedNames: [...toolSurfaceStats.trimmedNames] };
}

export interface McpInitializeReport {
  connected: string[];
  warnings: string[];
}

/** 连接所有已配置 server；单个连接失败不阻断 CLI，其余 server 仍可用。 */
export async function initializeAllMcp(): Promise<McpInitializeReport> {
  await closeAllMcp();
  const { servers, warnings } = readMcpServers();
  startupWarnings = [...warnings];
  const connected: string[] = [];
  for (const spec of servers) {
    const client = new McpClient(spec.name, spec);
    try {
      await client.initialize();
      clients.set(spec.name, client);
      connected.push(spec.name);
    } catch (error) {
      await client.close().catch(() => undefined);
      startupWarnings.push(`MCP ${spec.name} 连接失败: ${formatError(error)}`);
    }
  }
  return { connected, warnings: [...startupWarnings] };
}

/** 把已发现的远程工具包装为内部 Tool；所有 MCP 工具默认 dangerous，逐次经权限面板确认。 */
export function getMcpTools(): Tool[] {
  const usedNames = new Set<string>();
  const tools: Tool[] = [];
  const trimmedNames: string[] = [];
  for (const client of clients.values()) {
    const serverPart = sanitizeName(client.name);
    for (const remote of client.cachedTools) {
      if (!shouldRegisterTool(client.spec, remote.name)) continue;
      const localName = `mcp__${serverPart}__${sanitizeName(remote.name)}`;
      if (usedNames.has(localName)) {
        startupWarnings.push(`MCP ${client.name} 的工具 ${remote.name} 名称冲突，已忽略`);
        continue;
      }
      // 默认裁剪只在无显式白名单时生效:显式 includeTools 就是用户已经做过取舍。
      if (defaultToolFilterEnabled() && !client.spec.includeTools && isMaintenanceTool(remote.name)) {
        trimmedNames.push(localName);
        continue;
      }
      usedNames.add(localName);
      tools.push({
        name: localName,
        description: `[MCP: ${client.name}] ${remote.description || `调用 ${remote.name}`}`,
        parameters:
          remote.inputSchema && typeof remote.inputSchema === 'object'
            ? remote.inputSchema
            : { type: 'object', properties: {} },
        // MCP 协议没有可靠副作用声明：未知能力、workspace 串行、每次确认。
        risk: 'dangerous',
        capabilities: {
          effect: 'unknown',
          concurrency: 'serial',
          resources: () => ['workspace'],
          supportsAbort: true,
        },
        execute: async (args, ctx): Promise<ToolOutcome> => {
          const result = await client.callTool(remote.name, args, ctx?.signal);
          const output = formatToolResult(result);
          return result.isError
            ? { status: 'error', code: 'MCP_ERROR', retryable: false, output }
            : { status: 'success', code: 'OK', retryable: false, output };
        },
      });
    }
  }
  toolSurfaceStats = { registered: tools.length, trimmed: trimmedNames.length, trimmedNames };
  return tools;
}

export async function closeAllMcp(): Promise<void> {
  const active = Array.from(clients.values());
  clients.clear();
  await Promise.allSettled(active.map((client) => client.close()));
}

export function getMcpWarnings(): string[] {
  return [...startupWarnings];
}

function shouldRegisterTool(spec: McpServerSpec, remoteName: string): boolean {
  if (spec.excludeTools?.includes(remoteName)) return false;
  return !spec.includeTools || spec.includeTools.includes(remoteName);
}

function sanitizeName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'tool';
}

function formatToolResult(result: { content: unknown[]; structuredContent?: unknown; isError?: boolean }): string {
  const parts: string[] = [];
  for (const item of result.content) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      parts.push(safeJson(item));
      continue;
    }
    const content = item as Record<string, unknown>;
    if (content.type === 'text' && typeof content.text === 'string') {
      parts.push(content.text);
    } else if (content.type === 'image') {
      parts.push(
        `[MCP image: ${typeof content.mimeType === 'string' ? content.mimeType : 'unknown'}，已省略二进制数据]`,
      );
    } else if (content.type === 'resource_link') {
      parts.push(`[MCP resource: ${String(content.name ?? content.uri ?? 'unknown')}]`);
    } else if (content.type === 'resource' && content.resource && typeof content.resource === 'object') {
      const resource = content.resource as Record<string, unknown>;
      parts.push(
        typeof resource.text === 'string' ? resource.text : `[MCP resource: ${String(resource.uri ?? 'unknown')}]`,
      );
    } else {
      parts.push(safeJson(content));
    }
  }
  if (result.structuredContent !== undefined) parts.push(`\nstructuredContent:\n${safeJson(result.structuredContent)}`);
  const body = parts.join('\n').trim() || '(MCP 工具未返回内容)';
  return result.isError ? `MCP 工具报告错误:\n${body}` : body;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 仅供 MCP smoke test 注入已握手的假 client；生产路径必须走 initializeAllMcp。 */
export function __testInjectClient(client: McpClient): void {
  clients.set(client.name, client);
}
