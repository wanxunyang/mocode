import { defaultAgentRuntimeContext, type AgentRuntimeContext } from '../../src/agent/runtime-context.js';
import { buildBasePrompt, isMemoryEnabled } from '../../src/config/index.js';
import { type ChatMessage } from '../../src/llm/index.js';
import { buildMemoryIndexSection } from '../../src/memory/index.js';
import { clearSkillActivation } from '../../src/skills/activation.js';
import { effectiveSystemPrompt } from '../../src/skills/index.js';

export const CODING_EVAL_SESSION_ID = 'coding-eval';

export interface CodingEvalTurnAssembly {
  history: ChatMessage[];
  systemPrompt: string;
}

export interface CodingEvalTurnDependencies {
  runtimeContext?: AgentRuntimeContext;
}

/** Build the exact AUTO-mode system prefix sent by the coding benchmark. */
export function buildCodingEvalSystemPrompt(sessionId = CODING_EVAL_SESSION_ID): string {
  return effectiveSystemPrompt(buildBasePrompt(sessionId) + buildMemoryIndexSection(isMemoryEnabled()));
}

/**
 * Assemble one headless coding-eval turn through the same prompt and tool surface as the REPL.
 * The caller owns restoration of process-global mode/session state after the turn finishes.
 */
export async function assembleCodingEvalTurn(
  input: string,
  signal?: AbortSignal,
  systemPrompt = buildCodingEvalSystemPrompt(),
  dependencies: CodingEvalTurnDependencies = {},
): Promise<CodingEvalTurnAssembly> {
  void input;
  void signal;
  const runtimeContext = dependencies.runtimeContext ?? defaultAgentRuntimeContext;
  runtimeContext.setAgentMode('auto');
  runtimeContext.sessionStore.setCurrentSessionId(CODING_EVAL_SESSION_ID);
  clearSkillActivation();

  return {
    history: [{ role: 'system', content: systemPrompt }],
    systemPrompt,
  };
}
