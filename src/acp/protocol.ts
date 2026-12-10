/**
 * Agent Client Protocol (ACP) v1 —— mocode 只实现「接入手机/编辑器」需要的那一份子集。
 *
 * 为什么不引 @agentclientprotocol/sdk：根包的 `files` 只发 `dist`，而 mocode 的依赖面
 * 已经被包体大小和隔离安装 smoke 盯住了。ACP 在 wire 上就是 NDJSON JSON-RPC 2.0，
 * 用到的类型不到 schema 的十分之一，自己写 200 行比拉一个 200KB 的 schema 包更可控。
 *
 * 协议事实源：@agentclientprotocol/sdk 的 `schema/v1/schema.json`（`ACP_PROTOCOL_VERSION = 1`）。
 * 字段名与必填项照抄 schema；这里只声明本文件真正读写的形状，未声明的键一律透传丢弃。
 */

/** ACP v1（schema 里 `PROTOCOL_VERSION = 1`，只有破坏性变更才升）。 */
export const ACP_PROTOCOL_VERSION = 1;

/** mocode 作为 agent 的实现标识，用于 initialize 回执的 agentInfo。 */
export const ACP_AGENT_INFO = { name: 'mocode', title: 'mocode', version: '2.0.0' } as const;

/* ── JSON-RPC 2.0 信封 ─────────────────────────────────────────────── */

export type JsonRpcId = string | number;

export interface JsonRpcRequestMessage {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotificationMessage {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponseMessage {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

/** JSON-RPC 标准错误码 + ACP 用到的两个。 */
export const JSON_RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  authRequired: -32000,
  resourceNotFound: -32002,
} as const;

/* ── 内容块 ───────────────────────────────────────────────────────── */

export interface AcpTextContent {
  type: 'text';
  text: string;
}

export interface AcpImageContent {
  type: 'image';
  /** base64（不带 data: 前缀）。 */
  data: string;
  mimeType: string;
  uri?: string | null;
}

export interface AcpResourceLinkContent {
  type: 'resource_link';
  uri: string;
  name: string;
  mimeType?: string | null;
  description?: string | null;
}

export interface AcpEmbeddedResourceContent {
  type: 'resource';
  resource: { uri?: string; mimeType?: string; text?: string; blob?: string };
}

/** 客户端发来的内容块可能是未来变体：不认识的按「有 type 的对象」保留，转换时忽略。 */
export type AcpContentBlock =
  | AcpTextContent
  | AcpImageContent
  | AcpResourceLinkContent
  | AcpEmbeddedResourceContent
  | ({ type: string } & Record<string, unknown>);

/* ── 生命周期方法 ─────────────────────────────────────────────────── */

export interface AcpImplementation {
  name: string;
  title?: string | null;
  version: string;
}

export interface AcpClientCapabilities {
  fs?: { readTextFile?: boolean; writeTextFile?: boolean };
  terminal?: boolean;
  elicitation?: { form?: unknown; url?: unknown } | null;
  session?: { compaction?: unknown; notices?: unknown; configOptions?: unknown } | null;
  _meta?: Record<string, unknown> | null;
}

export interface AcpInitializeParams {
  protocolVersion: number;
  clientCapabilities?: AcpClientCapabilities;
  clientInfo?: AcpImplementation | null;
  _meta?: Record<string, unknown> | null;
}

export interface AcpPromptCapabilities {
  image?: boolean;
  audio?: boolean;
  embeddedContext?: boolean;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: AcpPromptCapabilities;
  mcpCapabilities?: { http?: boolean; sse?: boolean };
  sessionCapabilities?: {
    list?: Record<string, never> | null;
    delete?: Record<string, never> | null;
    resume?: Record<string, never> | null;
    close?: Record<string, never> | null;
  };
  _meta?: Record<string, unknown> | null;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities: AcpAgentCapabilities;
  agentInfo?: AcpImplementation | null;
  authMethods?: unknown[];
  _meta?: Record<string, unknown> | null;
}

/* ── 会话方法 ─────────────────────────────────────────────────────── */

export interface AcpNewSessionParams {
  cwd: string;
  mcpServers: unknown[];
  additionalDirectories?: string[];
  _meta?: Record<string, unknown> | null;
}

export interface AcpSessionMode {
  id: string;
  name: string;
  description?: string | null;
}

export interface AcpSessionModeState {
  currentModeId: string;
  availableModes: AcpSessionMode[];
}

export interface AcpNewSessionResult {
  sessionId: string;
  modes?: AcpSessionModeState | null;
}

export interface AcpLoadSessionParams {
  sessionId: string;
  cwd: string;
  mcpServers: unknown[];
}

export interface AcpResumeSessionParams {
  sessionId: string;
  cwd: string;
}

export interface AcpPromptParams {
  sessionId: string;
  prompt: AcpContentBlock[];
  _meta?: Record<string, unknown> | null;
}

/** 「本轮为什么停」——ACP 的 StopReason 五个取值。 */
export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

export interface AcpPromptResult {
  stopReason: AcpStopReason;
}

export interface AcpSetSessionModeParams {
  sessionId: string;
  modeId: string;
}

export interface AcpSessionInfo {
  sessionId: string;
  cwd: string;
  additionalDirectories?: string[];
  title?: string | null;
  updatedAt?: string | null;
}

export interface AcpListSessionsParams {
  cwd?: string | null;
  cursor?: string | null;
}

export interface AcpListSessionsResult {
  sessions: AcpSessionInfo[];
  nextCursor?: string | null;
}

/* ── 会话流（agent → client 通知） ─────────────────────────────────── */

export type AcpToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other';

export type AcpToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export interface AcpToolCallContentContent {
  type: 'content';
  content: AcpContentBlock;
}

export interface AcpToolCallContentDiff {
  type: 'diff';
  path: string;
  oldText?: string | null;
  newText: string;
}

export type AcpToolCallContent = AcpToolCallContentContent | AcpToolCallContentDiff;

export interface AcpToolCallLocation {
  path: string;
  line?: number | null;
}

export interface AcpToolCall {
  toolCallId: string;
  title: string;
  name?: string | null;
  kind?: AcpToolKind;
  status?: AcpToolStatus;
  content?: AcpToolCallContent[];
  locations?: AcpToolCallLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  _meta?: Record<string, unknown> | null;
}

export interface AcpToolCallUpdate {
  toolCallId: string;
  title?: string | null;
  name?: string | null;
  kind?: AcpToolKind;
  status?: AcpToolStatus;
  content?: AcpToolCallContent[] | null;
  locations?: AcpToolCallLocation[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  _meta?: Record<string, unknown> | null;
}

export interface AcpContentChunk {
  content: AcpContentBlock;
  messageId?: string | null;
  _meta?: Record<string, unknown> | null;
}

export interface AcpPlanEntry {
  content: string;
  priority: 'high' | 'medium' | 'low';
  status: 'pending' | 'in_progress' | 'completed';
}

export interface AcpPlan {
  entries: AcpPlanEntry[];
}

export interface AcpUsageUpdate {
  used: number;
  size: number;
  cost?: { amount: number; currency: string } | null;
}

export interface AcpNotice {
  severity: 'info' | 'warning' | 'error' | (string & {});
  title: string;
  description?: string | null;
}

interface AcpUpdateBase {
  _meta?: Record<string, unknown> | null;
}

export type AcpSessionUpdate =
  | ({ sessionUpdate: 'user_message_chunk' } & AcpContentChunk & AcpUpdateBase)
  | ({ sessionUpdate: 'agent_message_chunk' } & AcpContentChunk & AcpUpdateBase)
  | ({ sessionUpdate: 'agent_thought_chunk' } & AcpContentChunk & AcpUpdateBase)
  | ({ sessionUpdate: 'tool_call' } & AcpToolCall & AcpUpdateBase)
  | ({ sessionUpdate: 'tool_call_update' } & AcpToolCallUpdate & AcpUpdateBase)
  | ({ sessionUpdate: 'plan' } & AcpPlan & AcpUpdateBase)
  | ({ sessionUpdate: 'current_mode_update'; currentModeId: string } & AcpUpdateBase)
  | ({ sessionUpdate: 'session_info_update'; title?: string | null; updatedAt?: string | null } & AcpUpdateBase)
  | ({ sessionUpdate: 'usage_update' } & AcpUsageUpdate & AcpUpdateBase)
  | ({ sessionUpdate: 'notice' } & AcpNotice & AcpUpdateBase);

export interface AcpSessionNotificationParams {
  sessionId: string;
  update: AcpSessionUpdate;
  _meta?: Record<string, unknown> | null;
}

/* ── 权限 / 提问（agent → client 请求） ───────────────────────────── */

export type AcpPermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: AcpPermissionOptionKind;
}

export interface AcpRequestPermissionParams {
  sessionId: string;
  toolCall: AcpToolCallUpdate;
  options: AcpPermissionOption[];
  _meta?: Record<string, unknown> | null;
}

export type AcpPermissionOutcome = { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string };

export interface AcpRequestPermissionResult {
  outcome: AcpPermissionOutcome;
}

export interface AcpElicitationPropertySchema {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  title?: string | null;
  description?: string | null;
  enum?: string[] | null;
  oneOf?: Array<{ const: string; title: string }> | null;
  default?: string | null;
}

export interface AcpCreateElicitationParams {
  message: string;
  mode: 'form';
  requestedSchema: {
    type: 'object';
    title?: string | null;
    description?: string | null;
    properties: Record<string, AcpElicitationPropertySchema>;
    required?: string[] | null;
  };
  sessionId?: string;
  toolCallId?: string | null;
}

export type AcpCreateElicitationResult =
  | { action: 'accept'; content?: Record<string, unknown> | null }
  | { action: 'decline' }
  | { action: 'cancel' };

/* ── 方法名常量（与 schema 的 x-method 对应） ─────────────────────── */

export const ACP_METHODS = {
  initialize: 'initialize',
  newSession: 'session/new',
  loadSession: 'session/load',
  resumeSession: 'session/resume',
  listSessions: 'session/list',
  closeSession: 'session/close',
  setMode: 'session/set_mode',
  prompt: 'session/prompt',
  cancel: 'session/cancel',
  update: 'session/update',
  requestPermission: 'session/request_permission',
  createElicitation: 'elicitation/create',
} as const;
