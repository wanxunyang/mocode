import {
  chat,
  chatTools,
  type ChatMessage,
  type ChatTool,
  type ChatTransport,
  type ChatUsage,
  correctTokenEstimate,
  estimateMessagesTokens,
  estimatePromptTokens,
  estimateToolSchemaTokens,
  estimateTokens,
  messageTokens,
} from '../llm/index.js';
import { config, isMemoryEnabled, type Config } from '../config/index.js';
import {
  appendPendingCandidates,
  extractMemoryCandidates,
  isCompactHandoffEnabled,
  memoryCandidatesInstruction,
} from '../memory/pending.js';
import {
  adoptionEvaluationInstruction,
  applyAdoptionEvaluations,
  extractAdoptionEvaluations,
} from '../memory/adoption.js';
import {
  COMPACT_ANSWER_VERBATIM_MAX_TOKENS,
  COMPACT_ANSWER_VERBATIM_MIN_CHARS,
  COMPACT_USER_VERBATIM_MAX_TOKENS,
  COMPACT_USER_VERBATIM_WINDOW_RATIO,
  MAX_COMMAND_HISTORY_RESULT,
  MAX_HISTORY_RESULT,
  MAX_MEMORY_RESULT,
  MAX_OLD_TOOL_STUB,
  MAX_SKILL_RESULT,
  SUMMARY_KEYFACTS_MAX_CHARS,
  SUMMARY_KEYFACTS_MIN_CHARS,
  SUMMARY_KEYFACTS_WINDOW_RATIO,
  SUMMARY_MSG_MAX_CHARS,
  SUMMARY_OUTPUT_MAX_CHARS,
  SUMMARY_TRANSCRIPT_WINDOW_RATIO,
  USER_DIRECTIVE_MAX_CHARS,
  USER_DIRECTIVE_MAX_CONSTRAINTS,
} from '../tools/constants.js';
import { ui } from '../ui/theme.js';
import { Spinner } from '../ui/spinner.js';
import { fmtCompactTokens } from '../ui/render.js';
import * as layout from '../ui/layout.js';
import { defaultRollbackStore, type RollbackStore } from '../rollback/index.js';
import { toText } from '../context/utils.js';
import { DEFAULT_BUDGET_POLICY } from '../context/budget.js';
import { collectArtifactRefs } from '../context/artifacts.js';
import { writeCompactionSnapshot } from './notes.js';
import { getActiveSessionStore } from './store.js';
import { getCurrentNotesScope, getCurrentSessionId } from './state.js';
import { appendGlobalUsage } from './global-usage.js';
import { toUsageRecord } from './usage-stats.js';
import { getWorkspaceRoot } from '../workspace/index.js';

/**
 * 上下文压缩子系统:
 *  三层 —— ① push-time 单条上限(见 capToolResultForHistory,在 agent push 时调用)
 *          ② 摘要(主层):旧区原始内容由一次 chat() 压成一条 role:'system' 摘要(index 1)。
 *             触发压缩时旧区 ≤80% 窗口、与摘要器共享窗口,封顶后即装得下——
 *             不预截断,否则等于把摘要模型弄瞎。
 *          ③ 微压缩(兜底):仅在摘要失败后对旧区原地截短(保 tool_call_id,无 LLM 调用)。
 *
 *  user 意图结构化保护(不依赖摘要模型自觉的两条硬通道):
 *  - 逐字通道:压缩切分时给 user group 专属预算(min(20k token, 10% 窗口)),从新到旧
 *    把旧区 user 原文直接移进保留区,绕过摘要器(Codex CLI 同款策略)。
 *  - 意图/约束账本:extractUserDirectives 用确定性规则从旧区 user 消息抽意图行与约束行,
 *    并入 Key Facts 钉住段跨代累积——摘要器漏写也不丢(COMPINT: 摘要器平均只保留
 *    17% 的用户会话约束,独立抽取器可到 90%+)。
 *
 *  不变量:
 *  - 原地修改:用 history.length=0; push(...) 重建,repl 持有同一引用。
 *  - tool_call_id 配对:按完整 group(assistant+其后连续 tool)切,永不劈开;
 *    微压缩只改 .content 不删消息。
 *  - history[0] 永远是当前 systemPrompt;摘要插 index 1(恒单条)。
 *  - 已有摘要不再进摘要器(见 splitSummaryText / mergeKeyFacts):只钉 `## Key Facts`,
 *    叙述段随旧区照常滚动压缩——否则每代压缩都对上一代摘要再摘要一遍(递归衰减)。
 */

export interface CompactionRuntime {
  readonly config: Pick<
    Config,
    | 'contextWindowTokens'
    | 'autoCompact'
    | 'contextBudget'
    | 'contextRelprune'
    | 'contextOptimize'
    | 'lowPressureRatio'
    | 'toolClearing'
  >;
  readonly modelTransport: ChatTransport;
  readonly rollbackStore?: Pick<RollbackStore, 'pruneAfterCompaction'>;
  /**
   * 一次 compression 的生命周期通知(start → done),供展示层把压缩这件事变得可感知。
   *
   * 为什么挂在 runtime 而不是 CompactOptions:调度器(自动路径)与 /compact(手动路径)
   * 都经 maybeCompact → compactHistory,调用点拿不到 opts;逐层加参数会污染 3 个签名。
   * host / GUI 只需要在构造 CompactionRuntime 时塞一个转发函数。
   */
  readonly onCompactProgress?: (event: CompactProgressEvent) => void;
}

/**
 * 压缩进度事件。
 *
 * `done` 一定会到(成功 / noop / 异常 / 中断都发),展示层据此收掉「正在压缩」状态;
 * 只有 `compacted === true` 的那一次才值得在会话流里留痕。
 */
export type CompactProgressEvent =
  | { phase: 'start'; manual: boolean; force: boolean; focus?: string }
  | {
      phase: 'done';
      manual: boolean;
      /** 失败(摘要抛错等):此时 estimate 字段缺省,展示层只收状态行。 */
      failed?: boolean;
      /** 被 Ctrl+C 打断:同上,不收状态行、不写压缩行。 */
      aborted?: boolean;
      compacted: boolean;
      summarized: boolean;
      reason?: string;
      /** 压缩前后占用(裸估算口径,与 80% 压力线同源)。 */
      estimateBefore?: number;
      estimateAfter?: number;
      /** 是否原地重建了 history(摘要成功);微压缩为 false。 */
      historyRebuilt?: boolean;
    };

/** 默认兼容依赖：旧调用方继续读取进程级 config/chat。 */
export const defaultCompactionRuntime: CompactionRuntime = {
  config,
  modelTransport: chat,
  rollbackStore: defaultRollbackStore,
};

export interface CompactOptions {
  window: number;
  threshold: number;
  /** 手动 /compact 的聚焦指令,会拼进摘要 prompt。 */
  focus?: string;
  /** 可注入的摘要器(测试用);缺省调 chat()。第三参是 abort signal,必须透传给底层
   *  chat(),否则 Ctrl+C 掐不断摘要请求。 */
  summarize?: (older: ChatMessage[], focus?: string, signal?: AbortSignal) => Promise<string | null>;
  /** 手动触发(repl /compact)开关:强制走 microcompact/summarize,绕过 autoCompact 阈。
   *  设为 true 后,即便无 ROI 触发(history 不超/totalOver=false)也压——对齐用户拍板的"真·强制"。
   *  force:在 manual 基础上再绕过「oldGroups 空 → 直接 noop」的硬边界,允许降 keepBudget 强压。
   *  默认 manual=false / force=false(自动路径行为完全不变)。 */
  manual?: boolean;
  force?: boolean;
  /** 本次主请求实际发送的工具集合；缺省使用调用方的兼容工具集合。 */
  tools?: readonly ChatTool[];
  /** 本次 agent 运行独享的上下文统计状态；缺省使用主 agent 全局状态。 */
  contextState?: ContextState;
  /** 压缩所用的 config/model transport；缺省保持进程级兼容行为。 */
  runtime?: CompactionRuntime;
  /** 主 agent 的 abort signal(Ctrl+C)。摘要是几十秒的 LLM 调用,不串进来 Ctrl+C 就
   *  只能干等到它跑完——用户视角就是「压缩中取消不了」。abort 时 compactHistory 会
   *  把 AbortError 冒泡给 runAgentCore 走 abortRestore,而不是降级成微压缩继续干活。 */
  signal?: AbortSignal;
}

export interface CompactResult {
  compacted: boolean;
  summarized: boolean;
  /** 压缩前后的上下文占用(token),**裸估算口径**(不乘 correction),与 80% 压力线同源。
   *  可直接读作「窗口的百分之几」;校正值只在 compactHistory 内部用于保留区尺寸估算。 */
  estimateBefore: number;
  estimateAfter: number;
  reason:
    | 'noop-empty' // 整段 history 太短(<2 message)→ 真无旧区
    | 'noop-protected' // 全在保护区(系统 + 当前轮)→ 无可压
    | 'noop-ml-only' // LLM 摘要失败 + 无超大单条可微压
    | 'noop-shrunk-too-large' // 微压缩后仍超阈,且 LLM 不可用 → /clear
    | 'noop-noold-noop' // 既不在 manual 又不在 force + 无 ROI 触发(自动 noop)
    | 'microcompact' // 只跑了 C1 中截超大
    | 'summarize'; // 跑了 LLM 摘要
  /** 是否用新消息数组原地重建了 history；持有 history index 的调用方必须据此 rehydrate。 */
  historyRebuilt?: boolean;
  /** 调试字段:保护区占比(0-1),供 /compact 显示"为什么没压"。force 时降 keepBudget 后可能更小。 */
  protectedRatio?: number;
  /** 调试字段:旧区可压组数,供 UI 显示。 */
  oldGroupCount?: number;
  /** 调试字段:逐字通道捞进保留区的 user group 数(绕过摘要器的原话条数)。 */
  userVerbatimCount?: number;
  /** 调试字段:随 user 配对捞进保留区的回答 group 数(无头提问的修复条数)。 */
  answerVerbatimCount?: number;
}

/** 跨模块共享的上下文状态:agent 写 lastUsage,compact 写 lastEstimate,repl 的 /context 读。
 * scheduler.ts 写最近一次调度日志(可选,repl 可读不到时 no-op)。
 * correction 是按 provider/model/tool-set 持久化的 EWMA；压缩或清空 history 不应重置。 */
export interface ContextState {
  /** 此状态属于持久化会话，压缩旧区和截断工具原文可写入会话归档。 */
  readonly archiveHistory?: true;
  lastUsage?: ChatUsage;
  lastEstimate: number;
  /** 当前 agent step(compact usage 记录用);model-turn 每步写入。 */
  currentStep?: number;
  /** API 实测 / 估算 的 EWMA 校正系数；1 表示尚未校准。 */
  correction: number;
  /** 当前校准 profile 已吸收的真实 usage 样本数。 */
  calibrationSamples: number;
  /** overflow 触发的摘要压缩断路器:同一用户轮(turnId)内已做过几次。跨 step 存活,
   *  runModelTurn 的局部 overflowRetried 每 step 重置,挡不住「每步 400 → 每步摘要」的循环。 */
  overflowCompaction?: { turnId: number | undefined; count: number };
  schedulerLog?: import('./scheduler.js').SchedulerRunLog;
  /** 最近一次 agent 生命周期图快照；/context 用于展示 observation 衰减状态。 */
  lifecycleStats?: {
    live: number;
    referenced: number;
    digested: number;
    obsolete: number;
    stubbed: number;
  };
  /** File-backed facts and their token provenance for /context. */
  artifactStats?: {
    fresh: number;
    stale: number;
    stubbed: number;
    tokensBySource: Partial<Record<'read' | 'search' | 'diagnostic' | 'summary', number>>;
  };
  /** agent/core 每步拼到 requestHistory 末尾的 ephemeral 注入文本(notes.md / 开场分析 /
   * 压缩恢复段),供 repl 状态栏算「与触发器同口径」的全 prompt token。不写回 history、
   * 不跨 step 残留(每步 core 都会重建)。 */
  ephemeralText?: string;
  /** 最近一个模型步实际发送的工具 schema(已按 env gate / PLAN 过滤,**不是**全量
   * 注册表)。底栏用量条必须按它估算 schema,否则被屏蔽的 MCP/写工具会被凭空计入。 */
  activeTools?: readonly ChatTool[];
  /** 本会话由 add_tool_groups 按需激活的工具名（frontend/computer/subagent 簇内）。
   * 随 /clear、/resume、/cd 重置；env 显式 false 的簇即使在这里也不会放行。 */
  activatedTools?: string[];
  /** 最近一次「实测 prompt token」锚点:agent 在某步拿到 API usage 后,用当时的请求规模
   * 与消息长度钉住底栏数字,使单步轮底栏 == 轮末行的 ↑ 值;history 之后增长的部分按裸估算
   * 外推,下一步重新锚定。 */
  promptAnchor?: {
    measuredPromptTokens: number;
    baseRaw: number;
    historyLen: number;
    tools: readonly ChatTool[];
    ephemeralText: string;
  };
}

export function createContextState(options: { archiveHistory?: boolean } = {}): ContextState {
  return {
    lastEstimate: 0,
    correction: 1,
    calibrationSamples: 0,
    ...(options.archiveHistory ? { archiveHistory: true as const } : {}),
  };
}

export const contextState: ContextState = createContextState({ archiveHistory: true });

/** 中截:text 太长时保 head + 标记 + tail,总长 ≤ max。 */
export function truncateMid(text: string, max: number): string {
  if (text.length <= max) return text;
  const removed = text.length - max;
  const marker = `…[已截断 ${removed} 字符]…`;
  const remain = max - marker.length;
  if (remain <= 0) return marker.slice(0, Math.max(0, max));
  const head = Math.ceil(remain * 0.6);
  const tail = remain - head;
  const out = text.slice(0, head) + marker + text.slice(text.length - tail);
  return out.length > max ? out.slice(0, max) : out;
}

/**
 * Provenance 压缩:旧 tool_calls.arguments 超长时,把大字符串字段替换为 "<N 字符,已省略>" stub,
 * 保留 path(/rollback planRollback 靠 JSON.parse(arguments).path 找文件,见 rollback/index.ts)+ 其余短字段。
 * 比 truncateMid 的 head+tail 片段更短且更易读:LLM/摘要器看到 "<5000 字符,已省略>" 即知"写过 5000 字符",
 * 而非混乱的 head+tail 片段。
 *
 * 保:JSON 合法(parse/stringify 失败均原样返回)+ tool_call_id 配对不动(只改 arguments 内容,不改
 * tool_calls 数组结构)+ path 永不省(rollback 依赖)。永不抛错(对齐「调度器永不抛错」契约)。
 *
 * 触发:整体 arguments > MAX_OLD_TOOL_STUB 才进(同原 truncateMid 门槛);字段级也 > MAX_OLD_TOOL_STUB 才 stub。
 */
function stubToolCallArguments(argsRaw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argsRaw);
  } catch {
    return argsRaw; // 非合法 JSON(模型偶发):不碰
  }
  if (!parsed || typeof parsed !== 'object') return argsRaw;
  const obj = parsed as Record<string, unknown>;
  let changed = false;
  for (const k of Object.keys(obj)) {
    if (k === 'path') continue; // path 永不省:/rollback planRollback 靠它定位文件
    const v = obj[k];
    if (typeof v === 'string' && v.length > MAX_OLD_TOOL_STUB) {
      obj[k] = `<${v.length} 字符,已省略>`;
      changed = true;
    }
  }
  if (!changed) return argsRaw;
  try {
    return JSON.stringify(obj);
  } catch {
    return argsRaw; // stringify 失败(理论不会):不碰
  }
}

/**
 * push-time 第一层:工具结果进 history 前裁到 MAX_HISTORY_RESULT。
 * 显示层(summarizeToolResult)仍用原 output,不受影响。
 */
export function capToolResultForHistory(name: string, output: string, args?: Record<string, unknown>): string {
  if (name === 'use_skill') {
    // skill 正文是指令,须尽量完整;超长才截断。用尾截(保头部指令、弃尾部),
    // 不用 truncateMid 的中截——中截会劈断指令流、丢失开头步骤。
    if (output.length <= MAX_SKILL_RESULT) return output;
    const removed = output.length - MAX_SKILL_RESULT;
    const marker = `…[skill 正文过长,已截断尾部 ${removed} 字符]…`;
    const remain = MAX_SKILL_RESULT - marker.length;
    if (remain <= 0) return marker.slice(0, MAX_SKILL_RESULT);
    return output.slice(0, remain) + marker;
  }
  // 合并后的 memory 工具:只有 op=search 的召回正文需要放宽上限。其余 op(单行状态、
  // 索引列表)本来就是短结果,走下面的通用上限即可,不必为它们单独开门。
  if (name === 'memory' && args?.op === 'search') {
    // 召回的记忆正文是高价值事实/指令,中截会劈断语义;同 use_skill 走尾截(保头部、弃尾部)。
    if (output.length <= MAX_MEMORY_RESULT) return output;
    const removed = output.length - MAX_MEMORY_RESULT;
    const marker = `…[记忆结果过长,已截断尾部 ${removed} 字符]…`;
    const remain = MAX_MEMORY_RESULT - marker.length;
    if (remain <= 0) return marker.slice(0, MAX_MEMORY_RESULT);
    return output.slice(0, remain) + marker;
  }
  if (name === 'run_command') {
    // 命令输出可重取且常是 build/测试/扫描日志:走比通用上限更紧的专属上限,中截保留
    // head+tail(退出码在头部、报错常在尾部)。被截去的中段由 pushToolResult 归档,可回捞。
    if (output.length <= MAX_COMMAND_HISTORY_RESULT) return output;
    return truncateMid(output, MAX_COMMAND_HISTORY_RESULT);
  }
  if (output.length <= MAX_HISTORY_RESULT) return output;
  return truncateMid(output, MAX_HISTORY_RESULT);
}

// ── 内部:group 划分(toText 已移至 context/utils.ts 统一维护) ────────────

/**
 * 把多模态 content 拍平成纯文本(供摘要 transcript 用):text parts 拼接;image_url parts
 * 替换为 `[图片已剥离: <mime>]` stub,避免 base64 进摘要 prompt(LLM 看到也无意义,反而撑爆 token)。
 * 其它情况(string / 其它形状)原样返回。
 */
export function stripImagesForSummary(m: ChatMessage): ChatMessage {
  const c = (m as { content?: unknown }).content;
  if (Array.isArray(c)) {
    const parts: string[] = [];
    let imageCount = 0;
    for (const p of c) {
      if (p && typeof p === 'object') {
        const part = p as { type?: string; text?: string; image_url?: { url?: string } };
        if (part.type === 'text') parts.push(part.text ?? '');
        else if (part.type === 'image_url') {
          imageCount++;
          const mime = part.image_url?.url?.startsWith('data:')
            ? part.image_url.url.slice(5, part.image_url.url.indexOf(';'))
            : 'image';
          parts.push(`[图片已剥离: ${mime}]`);
        }
      }
    }
    if (imageCount > 0) {
      return { ...m, content: parts.join('') };
    }
  }
  return m;
}

interface Group {
  assistant: ChatMessage | null; // user / 纯 assistant / 带 tool_calls 的 assistant;孤儿 tool 时 null
  tools: ChatMessage[]; // 该 assistant 后紧跟的 tool 消息(可能空)
}

// ── 摘要钉住:Key Facts 跨代累积,叙述段照常滚动压缩 ──────────────────────
//
// 为什么需要:摘要写在 history[1](role:'system'),而 groupFromEnd 只排除 history[0],
// 于是它被当成普通 group 排到最老位置 → 下次压缩进 oldGroups → 被喂给摘要器再摘要一遍。
// 每代压缩都对上一代摘要做一次有损再压缩,首轮的用户约束经 2-3 代即糊掉。堵住这个衰减
// 源比设计任何打分模型都划算。
//
// 为什么只钉 Key Facts:钉整段(含 Objective/Completed/Next Steps)会线性膨胀——那些
// 叙述重跑一遍命令、重读一次文件就能拿回来;Key Facts 才是不在就真没了的东西(路径、
// 约束、失败结论),且每代只增加几十字符。

/** 摘要消息头。budget.ts 用同一前缀识别摘要层,勿改。 */
export const SUMMARY_MARKER = '# 会话摘要';
/** `## Key Facts` 段标题(model 按 prompt 输出,可能带 "— 说明" 后缀)。 */
const KEY_FACTS_HEADING_RE = /^ {0,3}##\s*key facts\b/i;
/** 任意 `## ` 级标题:Key Facts 段到此为止。 */
const ANY_HEADING_RE = /^ {0,3}##\s+\S/;
/** 上一代叙述段进 transcript 时的标注:告诉摘要器这是已压过一遍的内容,合并而非抄录。 */
const PRIOR_NARRATIVE_LABEL = '[prior summary — 上一代摘要的叙述部分:与下方新内容合并压缩,不要重复罗列细节]';
/** 尾部 provenance 块:解析时剥掉,重建时按当次 older 重算(否则跨代累积并重复)。 */
const ARTIFACT_REFS_RE = /\n*\[artifact refs:[^\]]*\]\s*$/;
/** 尾部归档指针:同理按当次压缩重算(指向最新 seg),跨代不累积进叙述/Key Facts。 */
const ARCHIVED_REFS_RE = /\n*\[archived:[^\]]*\]\s*$/;

/** Key Facts 累计预算(字符):窗口比例换算 + 上下限——小窗口留得住初始约束,
 *  大窗口也不会让索引段膨胀成正文。 */
export function keyFactsBudgetChars(window: number): number {
  const byWindow = Math.floor(Math.max(0, window) * SUMMARY_KEYFACTS_WINDOW_RATIO);
  return Math.max(SUMMARY_KEYFACTS_MIN_CHARS, Math.min(SUMMARY_KEYFACTS_MAX_CHARS, byWindow));
}

/**
 * 拆摘要成「Key Facts 段」+「叙述段」。
 * 顺带剥掉 `# 会话摘要` 头与尾部 `[artifact refs: …]` provenance——后者每次压缩按当次
 * older 重算,不该跨代累积。无 Key Facts 段时 rest 为全文、keyFacts 为空。
 */
export function splitSummaryText(raw: string): { keyFacts: string; rest: string } {
  let text = (raw ?? '').replace(ARCHIVED_REFS_RE, '').replace(ARTIFACT_REFS_RE, '').trim();
  if (text.startsWith(SUMMARY_MARKER)) {
    const nl = text.indexOf('\n');
    text = (nl < 0 ? '' : text.slice(nl + 1)).trim();
  }
  const lines = text.split('\n');
  const headIdx = lines.findIndex((l) => KEY_FACTS_HEADING_RE.test(l));
  if (headIdx < 0) return { keyFacts: '', rest: text };
  let endIdx = lines.length;
  for (let i = headIdx + 1; i < lines.length; i++) {
    if (ANY_HEADING_RE.test(lines[i])) {
      endIdx = i;
      break;
    }
  }
  const keyFacts = lines
    .slice(headIdx + 1, endIdx)
    .join('\n')
    .trim();
  const rest = [...lines.slice(0, headIdx), ...lines.slice(endIdx)].join('\n').trim();
  return { keyFacts, rest };
}

/**
 * 中断判定:signal 已 abort,或错误本身是 AbortError / APIUserAbortError。
 * 与 llm 层、core 层的判定保持同一套(两处 name + signal 双判),避免各写各的漏判。
 */
function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  // 鸭子类型判定而非 instanceof Error:DOMException / SDK 的 APIUserAbortError 在
  // 不同 Node 版本下 instanceof Error 的结果不一致,认 name 更稳。
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: string }).name;
  return name === 'AbortError' || name === 'APIUserAbortError';
}

/** 归一化一行事实用于去重:去项目符号/空白/句末标点后小写。 */
function factKey(line: string): string {
  return line
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[-*•]\s*/, '')
    .replace(/[。.,;；:：]+$/, '')
    .trim();
}

/**
 * 从摘要正文提取「当前进度快照」段:Objective / In Progress / Next Steps。
 * 这是压缩后最该被记住的「做到哪了」,固结到 notes.md 供恢复步骤注入。
 * 只识别 `## ` 级标题(摘要器固定输出此结构);一个都没有时返 null(不写空快照)。
 */
export function extractProgressSnapshot(summaryRest: string): string | null {
  const WANT = new Set(['objective', 'in progress', 'next steps']);
  const lines = summaryRest.split('\n');
  const out: string[] = [];
  let taking = false;
  for (const line of lines) {
    const m = line.match(/^ {0,3}##\s+(.+?)\s*$/);
    if (m) {
      const name = m[1]
        .replace(/\s*[—–-].*$/, '')
        .trim()
        .toLowerCase();
      taking = WANT.has(name);
    }
    if (taking) out.push(line);
  }
  const text = out.join('\n').trim();
  return text ? text : null;
}

/**
 * 合并跨代 Key Facts:按行去重(老 → 新,blocks 参数顺序即优先级),超预算时丢较新条目。
 *
 * 丢新不丢旧的理由:最老那几条通常是首轮用户约束(不可重建,丢了就永远没了);
 * 较新的事实通常在本代叙述段或保留区里还有副本。
 *
 * 签名为尾参可变元组:既有两路调用 mergeKeyFacts(prev, next, max) 不变,
 * 压缩主路径三路合并 mergeKeyFacts(pinned, directives, parsed, max)——
 * 钉住段(最老)> 抽取器产出 > 摘要器新写的,截断时按此顺序牺牲靠后的。
 */
export function mergeKeyFacts(...args: [...blocks: Array<string | undefined>, maxChars: number]): string {
  const maxChars = args[args.length - 1] as number;
  const blocks = args.slice(0, -1) as Array<string | undefined>;
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    for (const rawLine of (block ?? '').split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const key = factKey(line);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      lines.push(line);
    }
  }
  const cap = Math.max(0, Math.floor(maxChars));
  const text = lines.join('\n');
  if (text.length <= cap) return text;
  const kept: string[] = [];
  let len = 0;
  for (const line of lines) {
    if (len + line.length + 1 > cap) break;
    kept.push(line);
    len += line.length + 1;
  }
  return `${kept.join('\n')}\n…[Key Facts 超预算,已省略较新条目]`;
}

/**
 * 非空 user group 判定。LLM API(OpenAI / Anthropic)要求 messages 至少含一条**非空**
 * user 消息,llm/chatOnce 入口有 hasNonEmptyUser 守卫,缺则直接抛。压缩重建 history 后
 * 必须仍有这样一条,否则下一步 chat() 当场失败——见下方 user 保留兜底。
 */
function isUserGroup(g: Group): boolean {
  const a = g.assistant as { role?: string; content?: unknown } | null;
  return !!a && a.role === 'user' && toText(a.content).trim().length > 0;
}

/** 按 token 预算反推可容纳的字符数(截断用 truncateMid,保头保尾)。 */
function charsForTokenBudget(text: string, maxTokens: number): number {
  if (maxTokens <= 0 || !text) return 0;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(text.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function answerGroupIndex(groups: readonly Group[], userIdx: number): number {
  let found = -1;
  for (let i = userIdx + 1; i < groups.length; i++) {
    const g = groups[i];
    if (isUserGroup(g)) break;
    const a = g.assistant as { role?: string; content?: unknown; tool_calls?: unknown } | null;
    if (!a || a.role !== 'assistant') continue;
    if (Array.isArray(a.tool_calls) && a.tool_calls.length > 0) continue;
    if (!toText(a.content).trim()) continue;
    found = i;
  }
  return found;
}

/**
 * 把一条回答 group 压进 token 预算,返回可直接进保留区的副本;放不下(截断后不足
 * COMPACT_ANSWER_VERBATIM_MIN_CHARS 字符)返回 null,由调用方成对放弃。
 *
 * 只保留正文:reasoning_content 是过程推理,留着纯占预算;tool_calls / tool 结果
 * 不在本 group 内(groupFromEnd 已保证),因此不会产生孤儿工具调用。
 */
function fitAnswerGroup(g: Group, maxTokens: number): Group | null {
  const source = g.assistant as { content?: unknown } | null;
  const text = toText(source?.content);
  if (!text.trim()) return null;
  // 预算够就整段原样保留(短回答「收到」也是一轮的有效结论);不够则截断,但保底
  // COMPACT_ANSWER_VERBATIM_MIN_CHARS 字符——宁可略超预算也不留一个没有回答的空轮。
  const room = Math.max(charsForTokenBudget(text, maxTokens), COMPACT_ANSWER_VERBATIM_MIN_CHARS);
  const content = room >= text.length ? text : truncateMid(text, room);
  // 只留 role + 正文:reasoning_content 是过程推理、tool_calls 为空,留着纯占预算。
  return { assistant: { role: 'assistant', content } as ChatMessage, tools: [] };
}

// ── 意图/约束账本:确定性抽取,不依赖摘要模型自觉 ──────────────────────────
//
// 背景:COMPINT(PSU, 2026)实测各家摘要器平均只保留 17% 的用户会话约束
// ("删除前必须先确认"这类 Session Constraints)——prompt 写得再好模型也不保证听话。
// 与把摘要器改得更聪明相比,独立的确定性抽取器是结构保证:规则命中就一定进 Key Facts
// 钉住段,跨代累积,永不重摘要。
//
// 职责划分:抽取器管「用户说过什么」(意图行 + 约束行,扫 user 原文);
// 摘要器管「技术事实」(路径/符号/失败结论,需理解推理)。Key Facts 段由两路供给。

/** 账本行前缀:与摘要器写的行区分;固定前缀保证跨代 factKey 去重稳定。 */
const USER_INTENT_PREFIX = '用户请求: ';
const USER_CONSTRAINT_PREFIX = '用户约束: ';
/** 平凡消息黑名单:continue/ok 等迭代噪音不值得占账本一行。 */
const TRIVIAL_USER_RE = /^(?:继续|继续吧|好的|好|嗯|行|ok|okay|go|go on|next|continue|proceed)\s*[.!。!]?$/i;
/** 强约束行模式(中英):Session Constraints 的典型措辞。宁漏勿滥——误报会污染钉住段。 */
const CONSTRAINT_LINE_RE =
  /不要|不能|千万别|禁止|务必|别动|必须|保持|确保|只用|只能|未经.{0,12}(?:确认|允许)|先.{0,20}(?:再|后才)|\b(?:never|always|must\b|do not|don't|make sure|ensure|only use|without (?:my |user )?(?:confirmation|approval)|before you)\b/i;

/** 账本行截断:超长行(贴文档/贴日志)保头部,约束与意图几乎都在前半句。 */
function capDirectiveLine(line: string): string {
  if (line.length <= USER_DIRECTIVE_MAX_CHARS) return line;
  return `${line.slice(0, USER_DIRECTIVE_MAX_CHARS - 1)}…`;
}

/**
 * 从旧区 user 消息抽取意图/约束账本行。
 *
 * 规则:每条非平凡 user 消息取首个非平凡行作意图行(用户的请求几乎总在开头);
 * 消息内任意位置命中强约束模式的行另记为约束行(约束常在消息中后部,如
 * "帮我重构 X。另外:不要动 tests/ 目录")。代码块与引用行跳过。
 * 调用方传的 older 已不含逐字通道捞走的 user——它们原文进了保留区,无需账本行。
 */
export function extractUserDirectives(older: ChatMessage[]): string[] {
  const out: string[] = [];
  for (const m of older) {
    if (m.role !== 'user') continue;
    const text = toText((m as { content?: unknown }).content).trim();
    if (!text || TRIVIAL_USER_RE.test(text)) continue;
    const lines = text.split('\n');
    let intentTaken = false;
    let constraintsTaken = 0;
    let inFence = false;
    for (const raw of lines) {
      const line = raw.trim();
      if (line.startsWith('```')) {
        inFence = !inFence;
        continue;
      }
      if (inFence || !line || line.startsWith('>')) continue;
      if (constraintsTaken < USER_DIRECTIVE_MAX_CONSTRAINTS && CONSTRAINT_LINE_RE.test(line)) {
        out.push(USER_CONSTRAINT_PREFIX + capDirectiveLine(line));
        constraintsTaken++;
        continue;
      }
      if (!intentTaken && line.length >= 4) {
        out.push(USER_INTENT_PREFIX + capDirectiveLine(line));
        intentTaken = true;
      }
    }
  }
  return out;
}

/** 摘要 group 判定:非 history[0] 的 system 消息,以 `# 会话摘要` 开头,且不带 tool_calls。 */
function isSummaryGroup(g: Group): boolean {
  const a = g.assistant as { role?: string; content?: unknown } | null;
  return !!a && a.role === 'system' && g.tools.length === 0 && toText(a.content).startsWith(SUMMARY_MARKER);
}

/** 从尾向头划分 group;history[0](system)排除。连续 tool 归到前导 assistant。 */
function groupFromEnd(history: ChatMessage[]): Group[] {
  const groups: Group[] = [];
  let i = history.length - 1;
  while (i >= 1) {
    const m = history[i];
    if (m.role === 'tool') {
      const tools: ChatMessage[] = [];
      while (i >= 1 && history[i].role === 'tool') {
        tools.unshift(history[i]);
        i--;
      }
      if (i >= 1 && history[i].role === 'assistant' && (history[i] as any).tool_calls) {
        groups.unshift({ assistant: history[i], tools });
        i--;
      } else {
        // 孤儿 tool(正常不应出现):各自成组,不丢
        for (const t of tools) groups.unshift({ assistant: null, tools: [t] });
      }
    } else {
      groups.unshift({ assistant: m, tools: [] });
      i--;
    }
  }
  return groups;
}

/** 一组消息的 token 数。
 *
 * **必须与 rawPromptTokens 同口径**——两者一个挑保留区、一个报压缩前后占用。
 * 曾经这里自己算 `4 + estimateTokens(content + args)`,漏了 reasoning_content、结构开销也不同:
 * 挑保留区按便宜价、结算按真实价,保留区轻松超过 keepBudget,压完 estimateAfter 仍站在
 * 压力线上(实测「413k → 401k」「411k → 411k」这类只有摘要成本没有收益的压缩)。
 * 直接复用 messageTokens 就再也不会漂:它自己按发送口径决定要不要计 reasoning。 */
function groupTokens(g: Group): number {
  let t = 0;
  if (g.assistant) t += messageTokens(g.assistant);
  for (const tool of g.tools) t += messageTokens(tool);
  return t;
}

function flattenGroups(groups: readonly Group[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const g of groups) {
    if (g.assistant) out.push(g.assistant);
    for (const t of g.tools) out.push(t);
  }
  return out;
}

/** 微压缩单个 group(原地):① tool 结果 content ② assistant tool_calls.arguments(provenance stub)
 * ③ assistant 正文。只裁模型/工具产物,不动 user 原话;保 tool_call_id 配对。返回是否有改动。 */
function microcompactGroup(g: Group): boolean {
  let done = false;
  for (const t of g.tools) {
    const c = (t as any).content;
    if (typeof c === 'string' && c.length > MAX_OLD_TOOL_STUB) {
      (t as any).content = truncateMid(c, MAX_OLD_TOOL_STUB);
      done = true;
    }
  }
  const as = g.assistant as any;
  if (as && as.role === 'assistant') {
    if (typeof as.content === 'string' && as.content.length > MAX_OLD_TOOL_STUB) {
      as.content = truncateMid(as.content, MAX_OLD_TOOL_STUB);
      done = true;
    }
    // tool_calls 参数:整体超长才进,provenance stub 大字段(保 path + JSON 合法)。
    if (Array.isArray(as.tool_calls)) {
      for (const tc of as.tool_calls) {
        const args = tc?.function?.arguments;
        if (typeof args !== 'string' || args.length <= MAX_OLD_TOOL_STUB) continue;
        const stubbed = stubToolCallArguments(args);
        if (stubbed !== args) {
          tc.function.arguments = stubbed;
          done = true;
        }
      }
    }
  }
  return done;
}

// ── 默认摘要器:复用 chat(),空 handlers 不打印 ──────────────────────────

/** 单条消息封顶:中间段省略、保头 + 尾(头有路径/意图,尾有结论/报错),总长 ≤ max。 */
function capMessageText(text: string, max: number): string {
  if (text.length <= max) return text;
  const removed = text.length - max;
  const marker = `\n…[中间 ${removed} 字符已省略]…\n`;
  const remain = max - marker.length;
  if (remain <= 0) return text.slice(0, Math.max(0, max)) + marker;
  const head = Math.ceil(remain * 0.6);
  return text.slice(0, head) + marker + text.slice(text.length - (remain - head));
}

/** tool_call 参数封顶:只保头(路径/目标等关键信息在开头,长正文对摘要无信息量)。 */
function capArgsHead(args: string, max: number): string {
  if (args.length <= max) return args;
  return args.slice(0, max) + ` …[另有 ${args.length - max} 字符已省略]`;
}

/** 摘要输出硬上限:按最后换行处裁断(不留半句),防模型不听话产出巨长摘要撑大 history。 */
function capSummaryOutput(summary: string): string {
  if (summary.length <= SUMMARY_OUTPUT_MAX_CHARS) return summary;
  const cut = summary.lastIndexOf('\n', SUMMARY_OUTPUT_MAX_CHARS);
  const at = cut > SUMMARY_OUTPUT_MAX_CHARS * 0.5 ? cut : SUMMARY_OUTPUT_MAX_CHARS;
  return summary.slice(0, at) + '\n[摘要输出超长,已截断]';
}

/**
 * R13 摘要出口:先切走 `## Memory Candidates` 段,再对剩下的正文封顶。
 *
 * 顺序不能反:
 *  - 先封顶会把候选段(按指令写在正文之后)直接截掉,通道静默失效;
 *  - 不切走就存进 history,摘要里会混进一段"给反思看的草稿",白占上下文,而且下一代
 *    压缩会把它当叙述再压一遍。
 *
 * `capture=false` 时仍然切走、但不入队——这样开关关闭后产出的摘要也不会残留该段。
 * 子 agent 的压缩不入队:候选是项目级知识,子 agent 的中间推理不该污染主库
 * (与 archive/snapshot 的 main-agent-only 同一条边界)。
 */
function finalizeSummaryOutput(raw: string, captureCandidates: boolean, captureAdoptions = false): string {
  // R19 段与 R13 候选段都不属于交接摘要，先剥采纳段再剥候选段，避免相邻标题互相吞掉。
  const { text, evaluations } = extractAdoptionEvaluations(raw);
  const { summary, candidates } = extractMemoryCandidates(text);
  if (captureCandidates && candidates.length > 0) {
    try {
      appendPendingCandidates(candidates);
    } catch {
      /* best-effort:入队失败只丢这一批候选,绝不阻塞压缩 */
    }
  }
  if (captureAdoptions && evaluations.length > 0) applyAdoptionEvaluations(evaluations);
  return capSummaryOutput(summary);
}

/** 按封顶配额拼转录。scale ∈ (0,1] 等比缩小各角色配额(总预算不足时用)。 */
function buildTranscript(stripped: ChatMessage[], scale: number): string {
  const caps = SUMMARY_MSG_MAX_CHARS;
  const capFor = (role: string): number =>
    Math.max(
      200,
      Math.floor(
        scale *
          (role === 'user'
            ? caps.user
            : role === 'assistant'
              ? caps.assistant
              : role === 'tool'
                ? caps.tool
                : caps.other),
      ),
    );
  return stripped
    .map((m) => {
      const cap = capFor(m.role);
      let line = `${m.role}: ${capMessageText(toText((m as any).content), cap)}`;
      const tcs = (m as any).tool_calls;
      if (tcs) {
        for (const tc of tcs) {
          const args = tc?.function?.arguments ?? '';
          line += `\n  [tool_call ${tc?.function?.name}] ${capArgsHead(args, Math.max(200, Math.floor(scale * caps.tool)))}`;
        }
      }
      return line;
    })
    .join('\n');
}

async function defaultSummarize(
  older: ChatMessage[],
  focus?: string,
  signal?: AbortSignal,
  runtime: CompactionRuntime = defaultCompactionRuntime,
  capture = false,
  captureAdoptions = false,
): Promise<string | null> {
  // 已中断就别白拼转录了(几千 token 的字符串拼接 + 一去不回的 LLM 请求)。
  if (signal?.aborted) {
    throw new DOMException('This operation was aborted', 'AbortError');
  }
  // 摘要前剥离多模态 user 消息里的图片(base64 会撑爆摘要 prompt;image 对摘要无信息量)。
  const stripped = older.map(stripImagesForSummary);

  // 触发压缩时旧区约占窗口 50-60%,摘要器共享同一窗口——逐条封顶后旧区原文即可装入,
  // 不需要"先压一遍再摘要"。封顶策略:先按满额封顶;总量仍超窗口 55% 预算时等比缩小
  // 配额重拼(优先保条数/每轮都有代表,其次保单条长度);再超才整段中截兜底(罕见)。
  let transcript = buildTranscript(stripped, 1);
  const tokenBudget = Math.floor(runtime.config.contextWindowTokens * SUMMARY_TRANSCRIPT_WINDOW_RATIO);
  let tokens = estimateTokens(transcript);
  if (tokens > tokenBudget) {
    transcript = buildTranscript(stripped, tokenBudget / tokens);
    tokens = estimateTokens(transcript);
    if (tokens > Math.floor(runtime.config.contextWindowTokens * 0.6)) {
      transcript = truncateMid(transcript, Math.floor(runtime.config.contextWindowTokens * 0.5));
    }
  }

  const sysMsg = {
    role: 'system' as const,
    content:
      'You are an aggressive session compressor writing a handoff note for an agent that lost its context. ' +
      'The agent will continue the task with ONLY your summary plus a few most-recent messages, so your summary is the sole memory of everything older.\n' +
      'Output ONLY the summary body in this exact structure (omit empty sections):\n' +
      "## Objective — the user's core request(s); cover EVERY distinct user request in the transcript, in order, noting which are completed vs pending.\n" +
      '## Completed — what is already done: files created/modified (exact paths), key change per file, commands run and their outcomes (pass/fail, key numbers), decisions made and why.\n' +
      '## In Progress — what is being worked on right now and exactly where it stopped (e.g. "edit applied to foo.ts, test not yet run").\n' +
      '## Next Steps — the concrete next actions in order.\n' +
      '## Key Facts — only what later steps cannot work without: exact paths, symbols/API shapes, artifact IDs/hashes, open questions, failed approaches and errors to avoid repeating. User requests and constraints are pinned verbatim by the system from the raw user messages — do not duplicate them here; you own the technical facts.\n' +
      'What counts as important (keep): user requests and constraints; final state of each modified file; conclusions and results, not the steps that led there; decisions with reasons; precise references (paths, symbols, hashes, commands) that later steps must cite; failures and what was tried, so mistakes are not repeated.\n' +
      'What to drop: verbatim file contents and tool-output dumps, step-by-step recaps, exploration dead-ends that led nowhere, polite chatter, anything re-derivable by re-reading files.\n' +
      // GUI 例外(§10.6):GUI 任务里动作序列本身就是状态——桌面上没有可回查的落点,压成散文
      // 会导致'填过的字段被重填、点过的按钮被重点'。这条是依赖模型守规矩的兜底,硬保证是 L2
      // 台账(gui-actions.log,每步写盘、跨 compact 存活)。
      'GUI EXCEPTION to "step-by-step recaps": for computer/screen-control actions keep the SEQUENCE as an ordered list — one line per action: `N. <action> (<coordinates or target>) → <observed result, e.g. no visible change / re-captured diff X%>`. Never collapse it into prose ("clicked around the form") and never drop which attempts produced no visible change.\n' +
      'Rules: total ≤ 400 words. State conclusions and locations (path:line where useful), never paste content. ' +
      'The Key Facts section is carried forward verbatim into future summaries: write each fact as one self-contained line ' +
      '(no pronouns, no "as above", no cross-references), so it still reads correctly after later compactions. ' +
      'Never invent facts, paths, or results that are not in the transcript; if unsure whether something happened, omit it.' +
      // R13:候选段是"附加要求",只在捕获开启时追加。它的内容不计入 400 词上限,
      // 且必须写在正文结构之后——解析端按 `## Memory Candidates` 标题切走。
      (capture ? memoryCandidatesInstruction() : '') +
      (captureAdoptions ? adoptionEvaluationInstruction('compact') : ''),
  } as ChatMessage;
  const userMsg = {
    role: 'user' as const,
    content: focus
      ? `请将以下会话历史压缩成交接摘要,重点保留与「${focus}」相关的事实/决策/文件改动:\n\n${transcript}\n\n摘要:`
      : `请将以下会话历史压缩成交接摘要:\n\n${transcript}\n\n摘要:`,
  } as ChatMessage;

  const spinner = new Spinner((msg, frame) => layout.setStatus(msg, frame ?? undefined));
  spinner.start(signal ? '压缩中(Ctrl+C 取消)' : '压缩中');
  try {
    // signal 必须透传:摘要是几十秒的 LLM 调用,不串进来 Ctrl+C 只能干等它跑完。
    // 空 handlers:不打印、不外显流式;tools=[] 不带工具表——摘要纯文本任务,
    // 全量工具 schema 白占几千 token 窗口,还诱导幻觉工具调用。
    const r = await runtime.modelTransport([sysMsg, userMsg], {}, signal, [], { reasoningEffort: 'low' });
    // 推理模型可能只返 reasoning_content(content 为 null),或幻觉出 tool_calls → 视为失败
    if (r.toolCalls.length > 0 || !r.content) return null;
    return finalizeSummaryOutput(r.content, capture, captureAdoptions);
  } finally {
    spinner.stop();
  }
}

// ── cache-safe fork 摘要器(#token-efficiency P0) ─────────────────────────

/**
 * 构造 fork 前缀:父会话 history[0](system)+ 所有不在 kept 里的原始消息
 * (pinned 旧摘要 + oldGroups),保持原顺序与原对象引用。
 * 与父请求编码结果逐字节一致是显式/隐式缓存命中的唯一条件。
 */
function buildForkMessages(history: ChatMessage[], kept: readonly Group[]): ChatMessage[] {
  if (history.length === 0) return [];
  const keptSet = new Set(flattenGroups(kept));
  const out: ChatMessage[] = [history[0]];
  for (const m of history.slice(1)) {
    if (!keptSet.has(m)) out.push(m);
  }
  return out;
}

/** fork 尾部 user 消息:摘要任务指令(原 legacy sysMsg 的规则,措辞改为"上方对话")。 */
function compactForkInstruction(focus?: string, capture = false, captureAdoptions = false): string {
  const focusLine = focus ? `Focus: prioritize facts / decisions / file changes related to 「${focus}」.\n\n` : '';
  return (
    focusLine +
    '[COMPACT TASK] You are an aggressive session compressor writing a handoff note for an agent that is about to lose the context above. ' +
    'The agent will continue with ONLY your summary plus a few most-recent messages (not shown here), so your summary is the sole memory of every message above. ' +
    'If the messages above include a prior session summary, merge its narrative; its Key Facts are pinned separately by the system — do not duplicate them.\n' +
    'Output ONLY the summary body in this exact structure (omit empty sections):\n' +
    "## Objective — the user's core request(s); cover EVERY distinct user request above, in order, noting which are completed vs pending.\n" +
    '## Completed — what is already done: files created/modified (exact paths), key change per file, commands run and their outcomes (pass/fail, key numbers), decisions made and why.\n' +
    '## In Progress — what is being worked on right now and exactly where it stopped (e.g. "edit applied to foo.ts, test not yet run").\n' +
    '## Next Steps — the concrete next actions in order.\n' +
    '## Key Facts — only what later steps cannot work without: exact paths, symbols/API shapes, artifact IDs/hashes, open questions, failed approaches and errors to avoid repeating. User requests and constraints are pinned verbatim by the system from the raw user messages — do not duplicate them here; you own the technical facts.\n' +
    'Keep: user requests and constraints; final state of each modified file; conclusions and results, not the steps that led there; decisions with reasons; precise references (paths, symbols, hashes, commands) later steps must cite; failures and what was tried, so mistakes are not repeated.\n' +
    'Drop: verbatim file contents and tool-output dumps, step-by-step recaps, exploration dead-ends, polite chatter, anything re-derivable by re-reading files.\n' +
    'GUI EXCEPTION to "step-by-step recaps": for computer/screen-control actions keep the SEQUENCE as an ordered list — one line per action: `N. <action> (<coordinates or target>) → <observed result>`. Never collapse it into prose and never drop attempts that produced no visible change.\n' +
    'Rules: total ≤ 400 words. State conclusions and locations (path:line where useful), never paste content. ' +
    'Write each Key Fact as one self-contained line (no pronouns, no "as above", no cross-references). ' +
    'Do not emit tool calls and do not invent facts; if unsure whether something happened, omit it.' +
    (capture ? memoryCandidatesInstruction() : '') +
    (captureAdoptions ? adoptionEvaluationInstruction('compact') : '')
  );
}

/** buffer 校验:fork 全量(含指令 + 摘要输出上限)必须装得进窗口,否则回落 legacy。 */
function forkFits(
  prefix: ChatMessage[],
  instruction: string,
  activeTools: readonly ChatTool[],
  window: number,
): boolean {
  const forkInput =
    estimateMessagesTokens([...prefix, { role: 'user', content: instruction } as ChatMessage]) +
    estimateToolSchemaTokens(activeTools);
  const outputBudget = estimateTokens('a '.repeat(Math.max(1, Math.floor(SUMMARY_OUTPUT_MAX_CHARS / 2))));
  return forkInput + outputBudget <= window;
}

/** 执行 fork 请求:复用父前缀 + activeTools,记录 compact phase 用量。 */
async function forkSummarize(
  prefix: ChatMessage[],
  instruction: string,
  signal: AbortSignal | undefined,
  runtime: CompactionRuntime,
  activeTools: readonly ChatTool[],
  state: ContextState,
  capture = false,
  captureAdoptions = false,
): Promise<string | null> {
  if (signal?.aborted) throw new DOMException('This operation is aborted', 'AbortError');
  const messages: ChatMessage[] = [...prefix, { role: 'user', content: instruction } as ChatMessage];
  const spinner = new Spinner((msg, frame) => layout.setStatus(msg, frame ?? undefined));
  spinner.start(signal ? '压缩中(Ctrl+C 取消)' : '压缩中');
  try {
    const r = await runtime.modelTransport(messages, {}, signal, activeTools, { reasoningEffort: 'low' });
    if (r.usage) {
      const rec = toUsageRecord(state.currentStep ?? -1, 'compact', r.usage);
      const sessionId = getCurrentSessionId();
      if (rec && sessionId) getActiveSessionStore().appendUsage(sessionId, rec);
      // 全局跨工作空间账本:压缩调用单列 phase=compact(/usage 汇总区分主对话与压缩开销)。
      if (r.usage && sessionId) {
        appendGlobalUsage({
          workspace: getWorkspaceRoot(),
          model: config.model,
          phase: 'compact',
          sessionId,
          input: r.usage.promptTokens,
          output: r.usage.completionTokens,
          cached: r.usage.cachedTokens,
          reasoning: r.usage.reasoningTokens,
          cacheCreation: r.usage.cacheCreationTokens,
        });
      }
    }
    // 同 legacy:幻觉 tool_calls 或空 content → 失败(调用方回落 microcompact)。
    if (r.toolCalls.length > 0 || !r.content) return null;
    return finalizeSummaryOutput(r.content, capture, captureAdoptions);
  } finally {
    spinner.stop();
  }
}

// ── 对外:compactHistory / maybeCompact ───────────────────────────────────

/**
 * 用户可见的上下文占用口径:**裸估算**(不乘 correction)。
 *
 * 为什么必须裸估算:触发判定用的就是它——session/scheduler.ts 的 80% 压力线比
 * `Math.max(report.rawTotal, report.total)`(context/budget.ts scheduleActions),
 * repl 底栏用量条也取 `max(raw, corrected)`(repl/status-bar.ts)。压缩行若打印校正后的值,
 * 同一时刻 TUI 上就同时存在三个都叫 token 的数字(provider 实测 / 校正后 / 触发用裸估),
 * 用户无从判断哪条线会触发 —— 实测踩过:底栏 80%、压缩行 40%,看起来「没到线却压了」。
 * correction 只服务内部保留区尺寸估算(见 correctTokenEstimate 调用点),不再外泄成占用读数。
 */
function rawPromptTokens(history: ChatMessage[], activeTools: readonly ChatTool[]): number {
  return estimatePromptTokens(history, activeTools, 1);
}

/** 压缩行统一格式:`● 标签  205k → 29k tokens  (80% → 11%)`(≥100k 用 0.x M)。
 * 百分比与数字同源(裸估算 / 窗口),让「凭什么这时压」在行内自证,不必回头翻代码。 */
function compactionLogLine(label: string, before: number, after: number, window: number): string {
  const pct = (n: number): string => `${Math.round((n / Math.max(1, window)) * 100)}%`;
  return (
    `  ${ui.bold}${ui.accent}●${ui.reset} ${ui.accent}${label}${ui.reset}  ` +
    `${ui.dim}${fmtCompactTokens(before)} → ${fmtCompactTokens(after)} tokens  (${pct(before)} → ${pct(after)})${ui.reset}\n`
  );
}

/**
 * 压缩 history(原地)。手动 /compact 与自动 maybeCompact 都走这里。
 * 不检查阈值——调用方(maybeCompact)决定是否调;/compact 直接调以强制压缩。
 *
 * 这一层只做「进度广播 + 异常收口」:真正的压缩逻辑在 compactHistoryInner。
 * done 事件在三类出口都发——成功/兜底返回、摘要抛错(failed)、abort(aborted)——
 * 否则 GUI 的「正在压缩」状态行会在异常路径上永久挂着。
 */
export async function compactHistory(history: ChatMessage[], opts: CompactOptions): Promise<CompactResult> {
  const notify = opts.runtime?.onCompactProgress;
  if (!notify) return compactHistoryInner(history, opts);
  const manual = opts.manual === true;
  const force = opts.force === true;
  notify({ phase: 'start', manual, force, ...(opts.focus ? { focus: opts.focus } : {}) });
  try {
    const result = await compactHistoryInner(history, opts);
    notify({
      phase: 'done',
      manual,
      compacted: result.compacted,
      summarized: result.summarized,
      reason: result.reason,
      estimateBefore: result.estimateBefore,
      estimateAfter: result.estimateAfter,
      historyRebuilt: result.historyRebuilt === true,
    });
    return result;
  } catch (cause) {
    const aborted =
      opts.signal?.aborted === true ||
      (cause instanceof Error && (cause.name === 'AbortError' || cause.name === 'APIUserAbortError'));
    notify({ phase: 'done', manual, compacted: false, summarized: false, failed: true, aborted });
    throw cause;
  }
}

async function compactHistoryInner(history: ChatMessage[], opts: CompactOptions): Promise<CompactResult> {
  const state = opts.contextState ?? contextState;
  const activeTools = opts.tools ?? chatTools;
  const estimateBefore = rawPromptTokens(history, activeTools);
  state.lastEstimate = estimatePromptTokens(history, activeTools, state.correction);

  // 调用前就已中断(用户在上一步末尾按的 Ctrl+C):一步都别做,直接冒泡。
  // 不做完再抛是为了保证 history 完全未被触碰——abortRestore 才还原得干净。
  if (opts.signal?.aborted) {
    throw new DOMException('This operation was aborted', 'AbortError');
  }

  const allGroups = groupFromEnd(history);
  // 摘要钉住:把已有摘要从 group 序列里摘出来,永不送进摘要器(否则每代再摘要一次 →
  // 递归衰减)。它的 Key Facts 段跨代累积,叙述段则并入下方转录照常滚动压缩。
  const pinnedGroups = allGroups.filter(isSummaryGroup);
  const groups = pinnedGroups.length > 0 ? allGroups.filter((g) => !isSummaryGroup(g)) : allGroups;
  const pinned =
    pinnedGroups.length > 0
      ? splitSummaryText(
          pinnedGroups.map((g) => toText((g.assistant as { content?: unknown } | null)?.content)).join('\n\n'),
        )
      : null;

  // 保近期:按策略中的 token 比例累积(至少保 1 组),永不劈开 group。
  // force(手动 /compact 默认、硬闸触发)用更激进的保留比例;再加绝对上限,
  // 防大窗口(如 256k)下保留区按比例仍过大——压缩目标 = 摘要 + 最小续工上下文。
  const keepRatio = opts.force ? DEFAULT_BUDGET_POLICY.compactForceKeepRatio : DEFAULT_BUDGET_POLICY.compactKeepRatio;
  const keepBudget = Math.min(Math.floor(opts.window * keepRatio), DEFAULT_BUDGET_POLICY.compactKeepMaxTokens);
  const kept: Group[] = [];
  let keptTokens = 0;
  for (let k = groups.length - 1; k >= 0; k--) {
    const g = groups[k];
    const nextTokens = keptTokens + groupTokens(g);
    if (kept.length >= 1 && correctTokenEstimate(nextTokens, state.correction) > keepBudget) break;
    kept.unshift(g);
    keptTokens = nextTokens;
  }
  let oldGroups = groups.slice(0, groups.length - kept.length);

  // 非空 user 兜底:保留区从尾部累积,长回合里最近的若干组常常全是 assistant+tool,
  // 一个 MAX_HISTORY_RESULT 量级的工具结果就能吃满小窗口的 keepBudget → user 全落进旧区被摘要掉 →
  // 重建后 history 无 user → 下一步 chat() 被 hasNonEmptyUser 守卫直接拒(整轮中断)。
  // 把紧邻保留区之前的那条 user 移进保留区:它是当前任务的原始请求,且 user 消息本身极小。
  // 放这里(而非重建后补 stub)是因为:原文保留,不造新消息形状,也不必进摘要器。
  if (!kept.some(isUserGroup)) {
    for (let i = oldGroups.length - 1; i >= 0; i--) {
      if (!isUserGroup(oldGroups[i])) continue;
      kept.unshift(oldGroups[i]);
      oldGroups.splice(i, 1);
      break;
    }
  }

  // force(硬闸/手动强压):保护区不豁免——常规切分无旧区时只保最后一组,
  // 其余全部进可压区(首轮/当前轮也一样)。仍按 group 边界切,不破坏 tool_call 配对。
  // **必须保留最早 user 所在 group**:LLM API(OpenAI / Anthropic)要求 messages 至少
  //  含一条非空 user 消息,否则 400。force 旧实现把所有 user 丢进摘要 → 重建后 history
  //  无 user → 下一轮 chat() 被后端拒绝。保最早 user(而非最后一个)因为它是最原始的
  //  请求上下文,摘要器已覆盖后续交互。用 isUserGroup(非空判定)而非只看 role:
  //  空 content 的 user 同样过不了 hasNonEmptyUser 守卫。
  let forceRebuilt = false;
  if (oldGroups.length === 0 && opts.force && groups.length >= 2) {
    kept.length = 0;
    const lastIdx = groups.length - 1;
    const firstUserIdx = groups.findIndex(isUserGroup);
    if (firstUserIdx >= 0 && firstUserIdx !== lastIdx) {
      kept.push(groups[firstUserIdx], groups[lastIdx]);
      oldGroups = groups.filter((_, i) => i !== firstUserIdx && i !== lastIdx);
    } else {
      kept.push(groups[lastIdx]);
      oldGroups = groups.slice(0, groups.length - 1);
    }
    forceRebuilt = true;
  }

  // ── user 逐字通道(Codex 式):user 意图是任务之根,摘要转述只是尽力而为 ────
  // 给 user group 专属预算 min(20k token, 10% 窗口),从新到旧把旧区 user 原文移进
  // 保留区——绕过摘要器,不依赖模型自觉。单条超预算的跳过(通常是贴了文档的长消息,
  // 走摘要 + 账本行兜底),预算耗尽即停。
  //
  // **user 与它那一轮的回答成对保留**:只捞 user 会让保留区变成「有提问、没回答」,
  // 而回答原文随旧区一起被摘要覆盖——会话回放 / 分叉 / 回滚看到的是一串无头提问
  // (桌面端从这种会话分叉出的副本人只剩用户消息)。回答只取该轮最后一条不带
  // tool_calls 的助手正文(结论在末尾),tool_calls 与 tool 结果留在旧区走摘要,
  // 避免孤儿工具调用;回答超预算按字符截断(保头保尾),仍放不下就成对放弃。
  // 捞空保护:若捞完旧区一条不剩(全 user 的罕见旧区),全部还原走摘要——压缩至少
  // 要做点事,且全 noop 掉会让上层误判"无可压"。
  let userVerbatimCount = 0;
  let answerVerbatimCount = 0;
  {
    let verbatimBudget = Math.min(
      Math.floor(opts.window * COMPACT_USER_VERBATIM_WINDOW_RATIO),
      COMPACT_USER_VERBATIM_MAX_TOKENS,
    );
    // 成对的 group(按时间正序),每条 = [user, 回答?]。
    const collected: Group[] = [];
    const dropped = new Set<Group>();
    for (let i = oldGroups.length - 1; i >= 0; i--) {
      const g = oldGroups[i];
      if (!isUserGroup(g)) continue;
      const userTokens = correctTokenEstimate(groupTokens(g), state.correction);
      if (userTokens > verbatimBudget) continue;
      const answerIdx = answerGroupIndex(groups, groups.indexOf(g));
      const answer = answerIdx >= 0 ? groups[answerIdx] : null;
      // 回答已经在保留区里时无需搬动,单捞 user 即可;要搬的回答受单条上限约束。
      const wantAnswer = answer !== null && oldGroups.includes(answer);
      const answerBudget = wantAnswer ? Math.min(verbatimBudget - userTokens, COMPACT_ANSWER_VERBATIM_MAX_TOKENS) : 0;
      const answerCopy = wantAnswer ? fitAnswerGroup(answer!, answerBudget) : null;
      if (wantAnswer && !answerCopy) continue;
      collected.unshift(...(answerCopy ? [g, answerCopy] : [g]));
      dropped.add(g);
      if (answerCopy) dropped.add(answer!);
      if (answerCopy) answerVerbatimCount++;
      verbatimBudget -= userTokens + (answerCopy ? correctTokenEstimate(groupTokens(answerCopy), state.correction) : 0);
    }
    for (const g of dropped) {
      const at = oldGroups.indexOf(g);
      if (at >= 0) oldGroups.splice(at, 1);
    }
    if (collected.length > 0) {
      if (oldGroups.length === 0) {
        // 捞空保护:配对照旧进摘要,计数归零(它们最终没有绕过摘要器)。
        oldGroups.push(...collected);
        userVerbatimCount = 0;
        answerVerbatimCount = 0;
      } else {
        // force 重建时 kept[0] 是最早 user 组:捞回的配对时序都在它之后、尾部组之前,
        // 插在 index 1;其余情况(含 force 但全 history 无 user 的极端形态)unshift 最老位。
        if (forceRebuilt && kept.length > 0 && isUserGroup(kept[0])) kept.splice(1, 0, ...collected);
        else kept.unshift(...collected);
        userVerbatimCount = collected.filter(isUserGroup).length;
      }
    }
    // 反向补齐:提问本来就在保留区(尾部被按比例保下来的那几轮),回答却落在旧区
    // → 重建后同样是「有提问、没回答」。这类提问不占逐字预算的搬运额度,但回答正文
    // 仍受单条上限约束;按 kept 位置就地把回答插在提问之后,保持时序。
    for (let i = 0; i < kept.length; i++) {
      const g = kept[i];
      if (!isUserGroup(g)) continue;
      const answerIdx = answerGroupIndex(groups, groups.indexOf(g));
      if (answerIdx < 0) continue;
      const answer = groups[answerIdx];
      if (!oldGroups.includes(answer)) continue;
      const answerCopy = fitAnswerGroup(answer, COMPACT_ANSWER_VERBATIM_MAX_TOKENS);
      if (!answerCopy) continue;
      const at = oldGroups.indexOf(answer);
      if (at >= 0) oldGroups.splice(at, 1);
      kept.splice(i + 1, 0, answerCopy);
      answerVerbatimCount++;
      i++;
    }
  }

  const noop: CompactResult = {
    compacted: false,
    summarized: false,
    estimateBefore,
    estimateAfter: estimateBefore,
    reason: 'noop-noold-noop' as CompactResult['reason'],
    protectedRatio: history.length > 0 ? kept.length / history.length : 0,
    oldGroupCount: oldGroups.length,
  };

  if (oldGroups.length === 0) {
    // 没有旧区可压缩
    const protectedRatio = history.length > 0 ? kept.length / history.length : 0;
    if (opts.force && groups.length === 1) {
      // force 但只剩单组(如首轮的单个 assistant+tools 组):原地微压缩、不动结构。
      // 纯 user 原话组无可压项(不能毁掉用户请求),落到下方 noop 提示。
      const single = groups[0];
      const userOnly = single.tools.length === 0 && (single.assistant as { role?: string } | null)?.role === 'user';
      if (!userOnly && microcompactGroup(single)) {
        const estimateAfter = rawPromptTokens(history, activeTools);
        state.lastEstimate = estimatePromptTokens(history, activeTools, state.correction);
        state.lastUsage = undefined;
        state.promptAnchor = undefined; // 单组微压缩后，旧实测锚点也不能继续外推。
        if (!layout.isLastContentRowBlank()) layout.contentWrite('\n');
        layout.contentWrite(compactionLogLine('强制微压缩(单组)', estimateBefore, estimateAfter, opts.window));
        return {
          compacted: true,
          summarized: false,
          estimateBefore,
          estimateAfter,
          reason: 'microcompact',
          protectedRatio,
          oldGroupCount: 0,
        };
      }
    }
    // 细分 noop 类型,供 repl 文案
    const isEmpty = history.length <= 1; // 只有 system 提示
    if (isEmpty) {
      // 整段 history 太短,没有可压内容
      return { ...noop, reason: 'noop-empty', protectedRatio };
    }
    // history 有内容但全在保护区(系统 + 当前轮)
    if (estimateBefore >= opts.threshold * opts.window) {
      if (!layout.isLastContentRowBlank()) layout.contentWrite('\n');
      layout.contentWrite(
        `  ${ui.yellow}●${ui.reset} ${ui.yellow}上下文已超阈但无可压缩项(全在保护区),建议 /clear 或缩短输入。${ui.reset}\n`,
      );
      return { ...noop, reason: 'noop-shrunk-too-large', protectedRatio };
    }
    return { ...noop, reason: 'noop-protected', protectedRatio };
  }

  // 主层:摘要——把旧区【原始内容】压成一条 system 摘要。
  // 触发压缩时旧区约占窗口 50-60%,摘要请求与摘要器共享窗口,逐条封顶后即装得下;
  // 不在这里预跑微压缩——预截断会让摘要模型看到 600 字符残片,等于弄瞎它,
  // 且摘要成功后旧区整体丢弃,预截断本身也无收益。
  // 上一代摘要的叙述段并入转录:它压的就是更早的轮次,不并进来等于把那些轮次整段丢弃;
  // 并进来则由本代摘要统一重压(可重建内容,磨掉不心疼)。Key Facts 不并——它已被钉住。
  let older = flattenGroups(oldGroups);
  if (pinned?.rest) {
    older = [
      {
        role: 'system' as const,
        content: `${PRIOR_NARRATIVE_LABEL}\n${pinned.rest}`,
      } as ChatMessage,
      ...older,
    ];
  }
  // R13.4:交接开关。三条件必须是「与」——
  //  - memory 总开关关掉时不该再往库里送料(否则"关闭记忆"只关了一半);
  //  - `state.archiveHistory` 标识持久化主会话（TUI、stdio host 和 runtime 都显式开启）；子 agent 不入队，理由同
  //    archive/snapshot(子 agent 的中间推理不属于项目级知识);
  //  - 独立开关让它能单独关(压缩是高频路径,出问题要能立刻止血而不连带关记忆)。
  const captureCandidates = state.archiveHistory === true && isMemoryEnabled() && isCompactHandoffEnabled();
  // R19 与 R13 是独立供给：即使关闭压缩候选交接，只要主 agent 的既有压缩调用发生，
  // 仍可评估已经送达的记忆；子 agent 不可写入主会话观测账本。
  const captureAdoptions = state.archiveHistory === true && isMemoryEnabled();
  const summarizeFn =
    opts.summarize ??
    (async (older: ChatMessage[], focus?: string, signal?: AbortSignal): Promise<string | null> => {
      const rt = opts.runtime ?? defaultCompactionRuntime;
      // P0:fork 关闭或 buffer 装不下 → 回落 legacy 独立 compressor 路径。
      if (!config.compactFork) return defaultSummarize(older, focus, signal, rt, captureCandidates, captureAdoptions);
      const prefix = buildForkMessages(history, kept);
      const instruction = compactForkInstruction(focus, captureCandidates, captureAdoptions);
      if (!forkFits(prefix, instruction, activeTools, opts.window))
        return defaultSummarize(older, focus, signal, rt, captureCandidates, captureAdoptions);
      return forkSummarize(prefix, instruction, signal, rt, activeTools, state, captureCandidates, captureAdoptions);
    });
  let summary: string | null = null;
  try {
    summary = await summarizeFn(older, opts.focus, opts.signal);
  } catch (err) {
    // **中断必须冒泡,不能降级成微压缩**:用户按了 Ctrl+C 是要立刻停,不是"换个姿势继续压"。
    // 冒泡后由 runAgentCore 步骤 catch 里的 abort 分支走 abortRestore(还原 history + 模式)。
    // 此处 history 尚未被改动(重建在摘要成功之后),所以直接抛是安全的。
    if (isAbortError(err, opts.signal)) throw err;
    summary = null; // 真·摘要失败 → 回退微压缩兜底,不崩
  }

  if (summary) {
    const artifactRefs = collectArtifactRefs(older);
    const provenance = artifactRefs.length > 0 ? `\n\n[artifact refs: ${artifactRefs.join(', ')}]` : '';
    // 钉住的 Key Facts 拼在段尾:单条 system 消息里尾部注意力最强,老事实不会被"读漏"。
    // 恒为单条——并排多条 system 摘要会触发近因效应,早期摘要形同虚设。
    const parsed = splitSummaryText(summary);
    // 三路供给,优先级 = 截断牺牲顺序:钉住段(最老,丢新保旧)> 抽取器账本行(确定性,
    // 摘要器漏写也不丢)> 摘要器本代新写(尽力而为)。older 已不含逐字通道捞走的 user。
    const directives = extractUserDirectives(older);
    const pinnedFacts = mergeKeyFacts(
      pinned?.keyFacts,
      directives.length > 0 ? directives.join('\n') : undefined,
      parsed.keyFacts,
      keyFactsBudgetChars(opts.window),
    );
    // P2:把 Objective/In Progress/Next Steps 固结到 notes.md。主代理写主工作面，
    // 子代理经 notes scope 写自己的副本；二者都不归档子推理到项目记忆。
    if (state === contextState || getCurrentNotesScope()) {
      const snapshot = extractProgressSnapshot(parsed.rest);
      if (snapshot) writeCompactionSnapshot(snapshot);
    }
    // 旧区原文归档(仅主 agent):摘要成功后这些消息将被整体丢弃且 session.json
    // 随后被覆盖——落盘 compacted/seg-NNN.md,模型事后靠 grep/read_file 回捞精确原文。
    // best-effort:失败只丢回捞能力,绝不阻塞压缩。
    let archivedPath: string | null = null;
    if (state.archiveHistory) {
      try {
        archivedPath = getActiveSessionStore().archiveCompactedMessages(getCurrentSessionId() ?? '', older);
      } catch {
        archivedPath = null;
      }
    }
    const body = [parsed.rest, pinnedFacts ? `## Key Facts\n${pinnedFacts}` : ''].filter(Boolean).join('\n\n');
    const archivedRef = archivedPath
      ? `\n\n[archived: ${archivedPath} — 被压缩内容的精确原文;更早段见同目录 index.md]`
      : '';
    const summaryMsg = {
      role: 'system' as const,
      content: `${SUMMARY_MARKER}\n${body}${provenance}${archivedRef}`,
    } as ChatMessage;
    // 原地重建:[systemPrompt, summaryMsg, ...kept]
    const systemMsg = history[0];
    const rebuilt: ChatMessage[] = [systemMsg, summaryMsg, ...flattenGroups(kept)];
    history.length = 0;
    history.push(...rebuilt);
    (opts.runtime?.rollbackStore ?? defaultRollbackStore).pruneAfterCompaction(history);
    const estimateAfter = rawPromptTokens(history, activeTools);
    state.lastEstimate = estimatePromptTokens(history, activeTools, state.correction);
    state.lastUsage = undefined; // 压缩后旧 usage 失效,/context 改用估算
    state.promptAnchor = undefined; // 摘要/保留区已替换，不能沿用压缩前请求的实测基线。
    // 压缩行与上一个工具批次摘要行之间补空行分隔(compact 在 core step 循环顶部触发,
    // 上一步的 batch 可能尚未 flush,缓冲末行仍是 ● 工具摘要行 → 两行黏在一起)。
    if (!layout.isLastContentRowBlank()) layout.contentWrite('\n');
    layout.contentWrite(compactionLogLine('压缩上下文', estimateBefore, estimateAfter, opts.window));
    // 抖动保护:压缩后仍超阈 → 提示 /clear,不死循环
    if (estimateAfter >= opts.threshold * opts.window) {
      layout.contentWrite(
        `  ${ui.yellow}●${ui.reset} ${ui.yellow}压缩后仍超阈,可能存在超大单条;建议 /clear。${ui.reset}\n`,
      );
    }
    return {
      compacted: true,
      summarized: true,
      historyRebuilt: true,
      estimateBefore,
      estimateAfter,
      reason: 'summarize',
      userVerbatimCount,
      answerVerbatimCount,
    };
  }

  // 摘要失败兜底:微压缩——旧区原地截短(保 tool_call_id,无 LLM 调用),结构不动。
  // 覆盖三类大字段,均只裁模型/工具产物,不动 user 原话与 system:
  //   ① tool 结果 content;② 旧 assistant 的 tool_calls.arguments(provenance stub,
  //     整体超长才进,大字段替换为 "<N 字符,已省略>",保 path + JSON 合法);③ 旧 assistant 正文。
  let microcompactDone = false;
  for (const g of oldGroups) {
    if (microcompactGroup(g)) microcompactDone = true;
  }
  const estimateAfter = rawPromptTokens(history, activeTools);
  state.lastEstimate = estimatePromptTokens(history, activeTools, state.correction);
  state.lastUsage = undefined; // token 数已变,旧 usage 失效
  state.promptAnchor = undefined; // 原地微压缩可能保持消息数不变，必须按内容失效。
  if (microcompactDone) {
    if (!layout.isLastContentRowBlank()) layout.contentWrite('\n');
    layout.contentWrite(compactionLogLine('微压缩旧工具结果', estimateBefore, estimateAfter, opts.window));
    return {
      compacted: true,
      summarized: false,
      estimateBefore,
      estimateAfter,
      reason: 'microcompact',
      protectedRatio: history.length > 0 ? kept.length / history.length : 0,
      oldGroupCount: oldGroups.length,
    };
  }
  // 摘要失败 + 无超大单条可微压 = 真 noop
  return {
    ...noop,
    reason: 'noop-ml-only',
    protectedRatio: history.length > 0 ? kept.length / history.length : 0,
    oldGroupCount: oldGroups.length,
  };
}

/**
 * 自动压缩门槛:agent 每步调 chat() 前调用。
 * 用全量启发式估算(始终可用、安全侧、无 stale-usage 问题);超阈则压缩。
 *
 * The shared 80% pressure threshold is the only automatic trigger. Raw estimates
 * participate so correction<1 cannot hide an oversized provider request.
 *
 * Budget Scheduler 模式在同一次 80% pressure 事件中先完成已启用的
 * superseded / stale artifact / logs-search 清理，然后无条件继续压缩历史。
 *
 * 不传 report 时使用同一个共享阈值，供子 agent 和关闭 scheduler 时 fallback；
 * 不再维护独立的自动压缩触发线。
 *
 * manual 选项(repl /compact 用):true 时旁路 autoCompact 开关与 ROI 阈,
 * 强制走 compactHistory(manual/force 参数透传)。返 CompactResult 给 caller 文案展示。
 * 默认 manual=false 自动路径完全不变。
 */
export async function maybeCompact(
  history: ChatMessage[],
  report?: {
    totalOver: boolean;
    /** 硬闸输入:裸估算总量(不乘 correction)与窗口;两者齐备才参与硬闸判断。 */
    rawTotal?: number;
    window?: number;
  },
  manualOpts?: { manual?: boolean; force?: boolean; focus?: string },
  state: ContextState = contextState,
  activeTools: readonly ChatTool[] = chatTools,
  /** 主 agent 的 abort signal;透传给 compactHistory → 摘要器 → model transport。 */
  signal?: AbortSignal,
  runtime: CompactionRuntime = defaultCompactionRuntime,
): Promise<CompactResult | void> {
  const est = estimatePromptTokens(history, activeTools, state.correction);
  state.lastEstimate = est;
  const isManual = manualOpts?.manual === true;

  // Hard guard: the scheduler has already attempted pressure cleanup; if raw
  // content remains near the provider limit, compact even when correction < 1.
  let hardCap =
    typeof report?.rawTotal === 'number' &&
    typeof report?.window === 'number' &&
    report.rawTotal >= DEFAULT_BUDGET_POLICY.pressureTriggerRatio * report.window;

  // 手动路径:旁路 autoCompact / report / 总阈三重门
  if (!isManual) {
    if (!hardCap && !runtime.config.autoCompact) return;
    if (report) {
      // Scheduler mode: the shared pressure report is the sole automatic trigger.
      const needsCompact = hardCap || report.totalOver;
      if (!needsCompact) return;
    } else {
      // Fallback mode uses the same threshold; there is no second compact gate.
      const raw = estimatePromptTokens(history, activeTools, 1);
      hardCap = raw >= DEFAULT_BUDGET_POLICY.pressureTriggerRatio * runtime.config.contextWindowTokens;
      const pressureLine = DEFAULT_BUDGET_POLICY.pressureTriggerRatio * runtime.config.contextWindowTokens;
      if (!hardCap && est < pressureLine) return;
    }
  }

  const r = await compactHistory(history, {
    window: runtime.config.contextWindowTokens,
    threshold: DEFAULT_BUDGET_POLICY.pressureTriggerRatio,
    focus: manualOpts?.focus,
    manual: isManual,
    // 硬闸触发时 force 直通保护区:首轮/当前轮不豁免。
    force: manualOpts?.force === true || hardCap,
    tools: activeTools,
    contextState: state,
    runtime,
    signal,
  });
  return r;
}
