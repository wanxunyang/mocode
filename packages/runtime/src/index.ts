export {
  AgentHostClient,
  resolveMocodeHostLaunchSpec,
  resolveSupervisorHostLaunchSpec,
  type AgentHostClientOptions,
  type HostExit,
  type HostLaunchSpec,
  type HostStartOptions,
  type MocodeHostLaunchOptions,
} from './host-client.js';
export type { HostAttachment, HostCommand, HostEnvelope } from '@mocode/protocol/host';
export {
  SupervisorHostClient,
  applySupervisorEnvelope,
  emptySupervisorState,
  type SupervisorActivityEntry,
  type SupervisorHostClientOptions,
  type SupervisorHostState,
  type SupervisorNoticeEntry,
} from './supervisor-client.js';
export { SUPERVISOR_PROTOCOL_VERSION } from '@mocode/protocol/supervisor';
export type {
  RunView,
  RunViewApproval,
  RunViewIntegration,
  RunViewLane,
  RunViewReview,
  RunViewTask,
  SupervisorCommand,
  SupervisorCommandType,
  SupervisorDelivery,
  SupervisorEnvelope,
  SupervisorPhase,
  SupervisorRuntimeReadyPayload,
} from '@mocode/protocol/supervisor';
