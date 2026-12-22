export type VoiceIntent = 'ignore' | 'execute' | 'steer' | 'status' | 'cancel' | 'greeting' | 'question' | 'clarify' | 'pause' | 'resume';
export interface VoiceContext {
  taskId: string;
  taskState: 'idle' | 'running' | 'waiting_approval' | 'paused' | 'completed';
  currentAction: string;
  currentGoal?: string;
  lastAcceptedInstruction?: string;
  pendingQuestion?: string;
  pendingOptions?: readonly string[];
  history?: readonly { user: string; assistant?: string }[];
  recentAcceptedMessages: readonly string[];
  lastInteractionAt?: number;
}
export type VoiceDecision = 'EXECUTE' | 'IGNORE';
export type IntentProvider = (text: string, context: VoiceContext, signal: AbortSignal) => Promise<VoiceDecision>;
export function jevDecision(label: unknown): VoiceDecision {
  if (label === 0) return 'EXECUTE';
  if (label === 1) return 'IGNORE';
  throw new Error('Jev 二分类标签无效');
}

// voices5 v3-no-state：只序列化已接受的事实，保持原字段顺序，不拼接 UI 状态。
export function jevInput(text: string, context?: VoiceContext) {
  if (!text.trim()) throw new Error('Jev 最新话语不能为空');
  if (!context || (context.taskState === 'idle' && !context.pendingQuestion)) return { 最新话语: text };
  const turns = context.history ?? context.recentAcceptedMessages.map(user => ({ user, assistant: undefined }));
  const history = turns.slice(-3).map(({ user, assistant }) => ({ 用户: user, 助手: assistant || undefined }));
  return {
    任务摘要: context.currentGoal || undefined,
    历史: history.length ? history : undefined,
    待答问题: context.pendingQuestion ? {
      问题: context.pendingQuestion,
      选项: context.pendingOptions?.length ? context.pendingOptions : undefined,
    } : undefined,
    最新话语: text,
  };
}
