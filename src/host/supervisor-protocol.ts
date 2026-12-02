/**
 * Supervisor 协议的**解析实现**（NDJSON 行 → `SupervisorCommand`）。
 *
 * 为什么解析不在 `packages/protocol` 里：
 *   - 根包发到 npm 时 `@mocode/protocol` 不在 `dependencies` 里（它是 private workspace），
 *     根包对它做值导入会留下裸 import，安装后启动即 `ERR_MODULE_NOT_FOUND`；
 *   - 所以类型在协议包（客户端与渲染层消费），解析在根包自己这份。
 *
 * 与普通 Host 同一条纪律：**不做透传**。客户端多塞的字段不会流进业务层，
 * 未知枚举一律 fail-closed。
 */
import type {
  RunView,
  SupervisorCommand,
  SupervisorEnvelope,
  SupervisorRuntimeReadyPayload,
} from '@mocode/protocol/supervisor';

/**
 * 监督宿主协议版本 —— 事实源是 `packages/protocol/src/supervisor.ts`，
 * 本处是根包副本（不能值导入，见上）。两处相等由
 * `tests/host/supervisor-protocol.test.ts` 扫描源码断言。
 */
export const SUPERVISOR_PROTOCOL_VERSION = 1;

/** 附件与普通 Host 同形：图片走 dataUrl，文本走 text，单个最多 8 个。 */
export interface SupervisorAttachment {
  name: string;
  dataUrl?: string;
  text?: string;
  truncated?: boolean;
}

function text(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.trim() ? value.slice(0, max) : undefined;
}

function parseAttachments(value: unknown): SupervisorAttachment[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: SupervisorAttachment[] = [];
  for (const item of value.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.name !== 'string') continue;
    const name = entry.name.slice(0, 240);
    if (typeof entry.dataUrl === 'string' && /^data:image\/(?:png|jpeg|gif|webp);base64,/.test(entry.dataUrl)) {
      out.push({ name, dataUrl: entry.dataUrl });
    } else if (typeof entry.text === 'string' && entry.text.trim() && entry.text.length <= 100_000) {
      out.push({ name, text: entry.text, truncated: entry.truncated === true });
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * NDJSON 行 → SupervisorCommand。未知 type、缺必填字段、越界枚举一律返回 null。
 *
 * `integrate_apply` 的 `confirm` 必须**显式为 true**：缺省当成非法命令，
 * 不给「客户端漏传字段就自动合入真实工作区」留口子。
 */
export function parseSupervisorCommand(value: unknown): SupervisorCommand | null {
  if (!value || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  if (typeof input.id !== 'string' || typeof input.type !== 'string') return null;
  const id = input.id;

  if (input.type === 'run') {
    const prompt = text(input.prompt, 200_000);
    if (!prompt) return null;
    const delivery = input.delivery === 'next-turn' ? 'next-turn' : undefined;
    if (input.delivery !== undefined && !delivery) return null;
    const attachments = parseAttachments(input.attachments);
    return {
      id,
      type: 'run',
      prompt,
      ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId.slice(0, 200) } : {}),
      ...(attachments ? { attachments } : {}),
      ...(delivery ? { delivery } : {}),
    };
  }
  if (input.type === 'cancel') return { id, type: 'cancel' };
  if (input.type === 'approval') {
    const approvalId = text(input.approvalId, 200);
    if (!approvalId) return null;
    const action =
      input.action === 'selected' || input.action === 'submitted'
        ? input.action
        : // 未知取值按取消处理（fail-closed），与普通 Host 的 approval 一致。
          'cancelled';
    return {
      id,
      type: 'approval',
      approvalId,
      action,
      ...(typeof input.value === 'string' ? { value: input.value.slice(0, 20_000) } : {}),
    };
  }
  if (input.type === 'attach') {
    const runId = text(input.runId, 200);
    if (!runId) return null;
    return {
      id,
      type: 'attach',
      runId,
      ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId.slice(0, 200) } : {}),
    };
  }
  if (input.type === 'snapshot') {
    const runId = text(input.runId, 200);
    return runId ? { id, type: 'snapshot', runId } : null;
  }
  if (input.type === 'lane_turn') {
    const runId = text(input.runId, 200);
    const lane = text(input.lane, 200);
    const body = text(input.text, 200_000);
    if (!runId || !lane || !body) return null;
    if (input.kind !== 'ask' && input.kind !== 'tell') return null;
    return { id, type: 'lane_turn', runId, lane, kind: input.kind, text: body };
  }
  if (input.type === 'cancel_run') {
    const runId = text(input.runId, 200);
    return runId ? { id, type: 'cancel_run', runId } : null;
  }
  if (input.type === 'prepare_integration') {
    const runId = text(input.runId, 200);
    return runId ? { id, type: 'prepare_integration', runId } : null;
  }
  if (input.type === 'integrate_apply') {
    const runId = text(input.runId, 200);
    const previewToken = text(input.previewToken, 200);
    if (!runId || !previewToken || input.confirm !== true) return null;
    return { id, type: 'integrate_apply', runId, previewToken, confirm: true };
  }
  return null;
}

/** 事件名常量：客户端按名订阅，拼错不会被静默忽略（渲染层做穷举分派）。 */
export const SUPERVISOR_EVENTS = {
  runtimeReady: 'runtime_ready',
  runStarted: 'run_started',
  assistantMessage: 'assistant_message',
  toolStart: 'tool_start',
  toolResult: 'tool_result',
  approvalRequested: 'approval_requested',
  runCompleted: 'run_completed',
  /** 编排账本的任何变化（RunView 增量投影）。 */
  orchestrationActivity: 'orchestration_activity',
  /** 全量快照：attach / snapshot / 首次进入时下发。 */
  orchestrationSnapshot: 'orchestration_snapshot',
  /** Supervisor 主动汇报（派活、收工、被挡住），走 Attention 而非正文。 */
  supervisorNotice: 'supervisor_notice',
  integrationReport: 'integration_report',
  hostExit: 'host_exit',
} as const;

/**
 * 一次活动增量：`sequence` 单调递增，客户端据此丢弃乱序/重复投影；
 * `view` 是**全量**单 Run 投影（不是 diff），避免客户端合并出错。
 */
export interface SupervisorActivityPayload {
  runId: string;
  sequence: number;
  view: RunView;
  /** 本次变化的来源事件名（`task.completed` 等），用于 App 决定是否弹通知。 */
  cause?: string;
}

/** 主动汇报：App 的 Attention 条与桌宠只读这一种消息。 */
export interface SupervisorNoticePayload {
  runId?: string;
  level: 'info' | 'attention' | 'done';
  text: string;
  /** `activity` 只更新界面，`event` 允许冒泡到通知；与 SupervisorNotice.channel 同义。 */
  channel: 'event' | 'activity';
  createdAt: string;
}

/** 合入报告：`prepare_integration` / `integrate_apply` 的结果。 */
export interface SupervisorIntegrationPayload {
  runId: string;
  view: RunView;
}

export type {
  RunView,
  SupervisorAttachment as SupervisorProtocolAttachment,
  SupervisorCommand,
  SupervisorEnvelope,
  SupervisorRuntimeReadyPayload,
};

/** 构造一条事件信封：所有出站事件都从这里走，避免各处自己拼 `type`。 */
export function supervisorEvent(event: string, payload: unknown, requestId?: string): SupervisorEnvelope {
  return {
    type: 'event',
    ...(requestId ? { requestId } : {}),
    event,
    payload: (payload ?? {}) as Record<string, unknown>,
  };
}

/** 构造一条错误回执：`code` 供界面区分「可重试」与「需人工处理」。 */
export function supervisorError(message: string, requestId?: string, code?: string): SupervisorEnvelope {
  return { type: 'error', ...(requestId ? { requestId } : {}), error: message, ...(code ? { code } : {}) };
}
