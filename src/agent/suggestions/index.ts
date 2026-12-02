// 下一步问题推荐引擎:mocode 每轮结束后,静默产出 2-3 条「用户接下来最可能问什么」。
//
// 三档成本,按可用性从低到高:
//   A 规则档(rules.ts)  0 token,永远先出:撞步数上限 / plan 未完步 / 失败命令 / 改动文件。
//   B 尾段摘要档         只发「最后一条用户请求 + 本轮结果 + 改动清单 + 最终回复」,
//                        约 600 input / 150 output,不带历史、不带 tools。
//   C 前缀复用档         上下文 < CACHE_MAX_TOKENS 时把完整 history 原样带上,只在末尾追加一条
//                        user 指令。前半段与上一轮请求逐字节一致,可命中 provider 前缀缓存,
//                        实际只按全价付尾部那一小段。
//
// 为什么 8k 是分界:缓存读通常按 1/10 计价,100k 上下文仍等于 10k 等价值,远贵于 B 档;
// 而 8k 以内复用的前缀本来就热着,几乎白拿,质量还更好(模型看得到全部前因)。
//
// 静默:不写屏、不进 history、不阻塞 agent;失败只吞掉(fire-and-forget)。
// 一个进程内最多一个在飞请求 —— 与记忆反思同一种取舍:后台永远只压一条请求给后端。

import { chat, estimatePromptTokens, type ChatMessage, type ChatTool } from '../../llm/index.js';
import { config } from '../../config/index.js';
import { deriveRuleSuggestions, type RuleFacts, type Suggestion } from './rules.js';

export type { RuleFacts, Suggestion } from './rules.js';

/** C 档启用阈值(估算 prompt token)。超过它只发尾段摘要。 */
export const CACHE_MAX_TOKENS = 8000;
/** 单次推荐请求的输出上限:候选是短句,再多就是模型在写解释。 */
const SUGGEST_MAX_TOKENS = 220;
/** 后台请求总尝试上限:交互式 10 次指数退避约 60s,后台不该拖这么久。 */
const SUGGEST_MAX_ATTEMPTS = 2;
/** 后台上限墙钟预算:到点放弃,规则档仍在屏幕上。 */
const SUGGEST_TIMEOUT_MS = 20_000;
/** B 档里最终回复的截断长度。 */
const FINAL_TEXT_CAP = 1200;

const INSTRUCTION = [
  '你是编码 agent 的「下一步」建议器。根据用户最后一条请求、本轮实际做了什么、以及最终回复,',
  '给出用户接下来最可能输入的 2-3 条短指令(祈使句,动词开头,每条 ≤ 24 字,可直接执行)。',
  '要求:不得与刚完成的事情重复;不要解释;不要提问;除 JSON 外不输出任何内容。',
  '语言必须与用户最后一条请求相同。',
  '只输出 JSON:{"items":["…","…"]}',
].join('\n');

export interface SuggestionRequest {
  history: readonly ChatMessage[];
  /** 本轮实际发送的工具 schema。C 档原样复用 —— 少传 tools 会让整条前缀缓存作废。 */
  activeTools?: readonly ChatTool[];
  finalText: string | null;
  userText: string;
  terminationReason: 'completed' | 'aborted' | 'max_steps' | 'stalled';
  editedFiles?: readonly string[];
  failedCommands?: readonly { command: string; code?: string }[];
  openPlanSteps?: readonly { no: number; label: string }[];
}

export interface SuggestionOutcome {
  items: Suggestion[];
  /** 实际走的档位,供日志与排查。 */
  tier: 'rules' | 'tail' | 'prefix';
}

let inflight: Promise<void> | null = null;
let autoCount = 0;
/** 请求代次:新一轮开始会让上一轮在飞请求的结果作废(它讲的已不是当前上下文)。 */
let generation = 0;
/** 异步候选到达回调。host(work-app)推事件;TUI 在原地重写候选块。进程内只有一个消费者。 */
let onReady: ((outcome: SuggestionOutcome) => void) | null = null;

export function setSuggestionListener(fn: ((outcome: SuggestionOutcome) => void) | null): void {
  onReady = fn;
}

/** 新一轮开始 / 切会话:作废在飞请求的结果。 */
export function cancelSuggestions(): void {
  generation++;
}

/** 测试用:清零进程级状态。 */
export function __resetSuggestionStateForTests(): void {
  inflight = null;
  autoCount = 0;
  generation++;
  onReady = null;
}

function enabled(): boolean {
  return config.suggestNext && autoCount < config.suggestMaxPerSession;
}

/** 纯问答轮(没改文件、没失败、没撞限、plan 也没有未完项)不值得再让模型看一眼。 */
function worthLlm(facts: RuleFacts): boolean {
  return (
    facts.terminationReason !== 'completed' ||
    facts.editedFiles.length > 0 ||
    facts.failedCommands.length > 0 ||
    facts.openPlanSteps.length > 0
  );
}

function clipText(text: string, limit: number): string {
  const flat = text.replace(/\r/g, '').trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/**
 * 组装请求消息并决定档位(纯函数,不发网络)。
 *
 * C 档指令用 **user** 角色追加在历史末尾:system 消息出现在对话中段会被部分 provider
 * 拒绝或静默丢弃,而 user 在所有协议里都合法。前缀仍逐字节一致,缓存命中不受影响。
 */
export function buildSuggestionRequest(req: SuggestionRequest): {
  messages: ChatMessage[];
  tools: readonly ChatTool[] | undefined;
  tier: 'tail' | 'prefix';
  tokens: number;
} {
  const tools = req.activeTools && req.activeTools.length > 0 ? req.activeTools : undefined;
  const tokens = estimatePromptTokens([...req.history], tools ?? []);
  if (tokens <= CACHE_MAX_TOKENS && req.history.length > 1) {
    return {
      messages: [...req.history, { role: 'user', content: INSTRUCTION }],
      tools,
      tier: 'prefix',
      tokens,
    };
  }
  const edited = (req.editedFiles ?? []).slice(0, 6);
  const failed = (req.failedCommands ?? []).slice(0, 3);
  const contextLines = [
    `用户最后一条请求:${clipText(req.userText, 600)}`,
    `本轮结束方式:${req.terminationReason}`,
    edited.length > 0 ? `本轮编辑的文件:${edited.join(', ')}` : '',
    failed.length > 0 ? `失败的命令:${failed.map((f) => f.command).join(' | ')}` : '',
    req.finalText ? `最终回复(截断):\n${clipText(req.finalText, FINAL_TEXT_CAP)}` : '',
  ].filter(Boolean);
  return {
    messages: [
      { role: 'system', content: INSTRUCTION },
      { role: 'user', content: contextLines.join('\n') },
    ],
    tools: undefined,
    tier: 'tail',
    tokens,
  };
}

/** 容错解析:优先 JSON(可带 ``` 围栏与前后解释),退化到逐行取非空短句。 */
export function parseSuggestions(content: string | null): string[] {
  if (!content) return [];
  let text = content.trim();
  const fences = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  if (fences.length > 0) text = fences[fences.length - 1]![1]!.trim();
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  const candidates: string[] = [];
  if (first >= 0 && last > first) {
    try {
      const parsed = JSON.parse(text.slice(first, last + 1)) as { items?: unknown };
      if (Array.isArray(parsed.items)) {
        for (const item of parsed.items) if (typeof item === 'string') candidates.push(item);
      }
    } catch {
      // 落到逐行兜底
    }
  }
  if (candidates.length === 0) {
    // 逐行兜底要求**至少 2 行**:单行非 JSON 的文本(模型在解释「这不是 JSON」、或只吐
    // 一句寒暄)会被误当成候选,而这比"没有候选"更糟——用户点它等于照着胡说执行。
    const fallback: string[] = [];
    for (const raw of text.split('\n')) {
      const line = raw
        .replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '')
        .trim()
        .replace(/^["'`]|["'`]$/g, '');
      if (!line || line.startsWith('{') || line.startsWith('[')) continue;
      if (line.length < 2 || line.length > 80) continue;
      fallback.push(line);
    }
    if (fallback.length >= 2) candidates.push(...fallback);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of candidates) {
    const clean = clipText(item, 80);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * 触发一次推荐。同步返回 **A 档规则候选**(调用方可立刻上屏);
 * LLM 候选异步到达后走 onReady 回调(调用方在原位置覆盖显示)。
 *
 * 返回 undefined 表示本轮不出候选(总开关关、纯问答轮、已达进程上限)。
 */
export function kickoffSuggestions(req: SuggestionRequest): SuggestionOutcome | undefined {
  if (!enabled()) return undefined;
  const facts: RuleFacts = {
    terminationReason: req.terminationReason,
    editedFiles: [...new Set(req.editedFiles ?? [])],
    failedCommands: [...(req.failedCommands ?? [])],
    openPlanSteps: [...(req.openPlanSteps ?? [])],
    userText: req.userText,
  };
  const ruleItems = deriveRuleSuggestions(facts);
  const rulesOutcome: SuggestionOutcome | undefined =
    ruleItems.length > 0 ? { items: ruleItems, tier: 'rules' } : undefined;
  if (!worthLlm(facts)) return rulesOutcome;
  // 上一条还在飞:本轮只给规则档,不排队 —— 排队会让推荐落后于对话。
  if (inflight) return rulesOutcome;

  autoCount++;
  const myGeneration = ++generation;
  const built = buildSuggestionRequest(req);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUGGEST_TIMEOUT_MS);
  timer.unref?.();
  inflight = (async () => {
    try {
      const result = await chat(built.messages, {}, controller.signal, built.tools, {
        maxAttempts: SUGGEST_MAX_ATTEMPTS,
        maxTokens: SUGGEST_MAX_TOKENS,
        // 候选是短句,思考纯属浪费 token。
        reasoningEffort: 'off',
      });
      if (myGeneration !== generation) return;
      const texts = parseSuggestions(result.content);
      if (texts.length === 0) return;
      const outcome: SuggestionOutcome = {
        items: texts.map((text) => ({ text, source: 'llm' as const })),
        tier: built.tier,
      };
      try {
        onReady?.(outcome);
      } catch {
        // 消费方异常不能影响后台任务
      }
    } catch {
      // 后台静默:失败就是没有增强候选,规则档仍在屏幕上。
    } finally {
      clearTimeout(timer);
      if (myGeneration === generation) inflight = null;
    }
  })();
  return rulesOutcome;
}
