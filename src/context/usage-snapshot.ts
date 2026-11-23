import {
  chatTools,
  correctTokenEstimate,
  estimateMessagesTokens,
  estimateToolSchemaTokens,
  estimateTokens,
  type ChatMessage,
  type ChatTool,
} from '../llm/index.js';
import type { ContextState } from '../session/compact.js';
import { compactOverlappingReads } from './overlapping-reads.js';

/** 当前上下文占用的可序列化快照；percent 仅在展示层封顶为 100。 */
export interface ContextUsageSnapshot {
  tokens: number;
  window: number;
  remaining: number;
  percent: number;
  messages: number;
  cachedTokens?: number;
  source: 'measured' | 'estimated';
}

/** 校准样本少于这个数时不采信 correction：一两个样本的 EWMA 波动比裸估算的偏差还大。 */
const MIN_CALIBRATION_SAMPLES = 5;

/**
 * 工具集的结构签名。
 *
 * run-coordinator 每 step 都 `runPolicy.tools.slice()` 造一个新数组，所以「同一个工具集」
 * 跨 step 永远不是同一个引用。锚点复用若按引用比较，就等于每 step 都作废一次锚点，
 * 底栏在「上一步实测」和「本步裸估算」之间来回跳（实测 30% ↔ 60% 的根因）。
 * 按工具名清单比较才是真实语义：名字相同 = 同一个 schema 集合。
 */
const toolSetSignatures = new WeakMap<object, string>();

function toolSetSignature(tools: readonly ChatTool[]): string {
  if (tools.length === 0) return '';
  const key = tools as object;
  const cached = toolSetSignatures.get(key);
  if (cached !== undefined) return cached;
  const signature = tools.map((tool) => tool.function?.name ?? '').join('\n');
  toolSetSignatures.set(key, signature);
  return signature;
}

/**
 * 与终端底栏、上下文压力线同口径：system + 对话 + 实际工具 schema + ephemeral。
 * 不能用本轮累计 input+output：后者是消耗量，不是此刻驻留的上下文。
 */
export function measureContextUsage(
  history: readonly ChatMessage[],
  contextWindowTokens: number,
  contextState: ContextState,
): ContextUsageSnapshot {
  const window = Math.max(0, Math.round(contextWindowTokens));
  let tokens = 0;
  let source: ContextUsageSnapshot['source'] = 'estimated';
  if (history.some((message) => message.role !== 'system')) {
    const activeTools = contextState.activeTools ?? chatTools;
    const ephemeralText = contextState.ephemeralText ?? '';
    const ephemeralRaw = ephemeralText ? estimateTokens(ephemeralText) : 0;
    const historyRaw = estimateMessagesTokens(compactOverlappingReads([...history]));
    const schemaRaw = estimateToolSchemaTokens(activeTools);
    const fullRaw = historyRaw + schemaRaw + ephemeralRaw;
    const anchor = contextState.promptAnchor;
    const anchorEphemeralRaw = anchor?.ephemeralText ? estimateTokens(anchor.ephemeralText) : 0;
    const anchorPrefixRaw = anchor
      ? estimateMessagesTokens(compactOverlappingReads(history.slice(0, anchor.historyLen)))
      : 0;
    const anchorHistoryRaw = anchor ? anchorPrefixRaw + schemaRaw + anchorEphemeralRaw : 0;
    // ephemeral(每步重建的 reminder)不写回 history，只是同一前缀上的尾部增量，
    // 所以不再要求与锚点逐字相同：差值直接并进外推即可。要求相等会让跨 step 的锚点
    // 永远失效（Step budget warning / Silent work 每步都在变），退化成裸估算。
    const ephemeralDelta = ephemeralRaw - anchorEphemeralRaw;
    if (
      anchor &&
      history.length >= anchor.historyLen &&
      toolSetSignature(anchor.tools) === toolSetSignature(activeTools) &&
      // 同长度替换/原地微压缩也不能沿用旧锚点；历史增长时只比较锚点前缀。
      Math.abs(anchorHistoryRaw - anchor.baseRaw) <= 4 &&
      fullRaw >= anchor.baseRaw + ephemeralDelta - 4
    ) {
      const grownRaw = historyRaw - anchorPrefixRaw + ephemeralDelta;
      tokens = anchor.measuredPromptTokens + Math.max(0, grownRaw);
      // 只有完全同一请求快照才全是实测：ephemeral 变了就说明尾部注入已不是被测过的那份。
      source =
        history.length === anchor.historyLen && ephemeralDelta === 0 && fullRaw <= anchor.baseRaw + 4
          ? 'measured'
          : 'estimated';
    } else {
      // 没有可复用锚点（首轮 / 刚压缩完）时裸估算会按 provider 口径系统性偏高——
      // 本机实测 correction 落在 0.5~0.6，等于显示值翻倍。样本足够就采信校准值；
      // Math.max(fullRaw, …) 会把这份折扣整个吃掉。
      tokens =
        contextState.calibrationSamples >= MIN_CALIBRATION_SAMPLES
          ? correctTokenEstimate(fullRaw, contextState.correction)
          : fullRaw;
    }
  }
  const used = Math.max(0, Math.round(tokens));
  return {
    tokens: used,
    window,
    remaining: Math.max(0, window - used),
    percent: window > 0 ? Math.min(100, Math.round((used / window) * 100)) : 0,
    messages: history.length,
    ...(typeof contextState.lastUsage?.cachedTokens === 'number'
      ? { cachedTokens: contextState.lastUsage.cachedTokens }
      : {}),
    source,
  };
}
