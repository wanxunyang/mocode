export type VoiceIntent = 'ignore' | 'execute' | 'steer' | 'status' | 'cancel' | 'greeting' | 'question' | 'clarify' | 'pause' | 'resume';
export interface VoiceContext {
  taskId: string;
  taskState: 'idle' | 'running' | 'waiting_approval' | 'paused' | 'completed';
  currentAction: string;
  currentGoal?: string;
  lastAcceptedInstruction?: string;
  pendingQuestion?: string;
  recentAcceptedMessages: readonly string[];
  lastInteractionAt?: number;
}
export interface VoiceDecision { intent: VoiceIntent; coarse?: 'execute' | 'stop' | 'ignore'; }
export type IntentProvider = (text: string, context: VoiceContext, signal: AbortSignal) => Promise<VoiceDecision>;
export function jevDecision(label: 0 | 1 | 2, running: boolean): string {
  if (label === 2) return '0';
  if (label === 1) return running ? '4' : '0';
  return running ? '2' : '1';
}
