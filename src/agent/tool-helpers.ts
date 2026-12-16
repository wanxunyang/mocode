/**
 * agent 核心循环的工具辅助纯函数(从 core.ts 提取,2.0 步骤2 阶段A)。
 *
 * 这些函数不依赖 runAgentCore 的循环局部状态,只接受显式参数,故可安全模块化。
 * 它们覆盖:工具参数解析、文件编辑恢复提示、正文噪声判定、并发/锁调度分类、
 * 权限拒绝结果构造、mutation diff 旧内容预读、tool 结果回灌 history。
 *
 * 依赖说明:readDiffContext 用 jailResolve 直接 import(沙箱域,留待工具系统抽包统一处理);
 * pushToolResult 依赖 context/relevance/lifecycle/scheduler 的 metadata 登记;它只在 push 时
 * 对可重取工具结果做一次结构化压缩(原文可归档回捞),不对既有历史正文做任何改写。
 */

import { readFileSync } from 'node:fs';
import type { ChatMessage, ToolCallRef } from '../llm/index.js';
import type { ToolDiffContext, ToolDiffHunk } from './stages/contracts.js';
import { defaultToolRuntime, type ToolOutcome, type ToolRuntime } from '../tools/registry.js';
import { jailResolve } from '../sandbox/index.js';
import { contextState, type ContextState } from '../session/compact.js';
import { getActiveSessionStore } from '../session/store.js';
import { getCurrentSessionId } from '../session/state.js';
import { recordArtifact, knownEditTargets } from '../context/index.js';
import { optimizeForPush } from '../context/push-optimize.js';
import { createRelevancePruner } from '../context/relevance.js';
import { isToolResultSuccess } from '../context/utils.js';
import { getPlanDisabledTools } from '../tools/constants.js';
import { isDeferredTool, isDeferredToolHardDisabled } from '../tools/tool-activation.js';
import { validateToolArguments } from '../tools/validation.js';
import type { Tool } from '../tools/types.js';
import type { LifecycleEngine } from '../context/lifecycle.js';
import type { BudgetScheduler } from '../session/scheduler.js';
import { appendGuiAction } from '../session/gui-actions.js';
import { t } from '../i18n/index.js';

/** 解析工具 arguments JSON;非法或空返 null(调用方据此降级到普通 preview)。 */
export function parseArgs(raw: string): Record<string, unknown> | null {
  try {
    return raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return null;
  }
}

/** 需要「已知编辑目标」恢复提示的文件编辑工具;其余工具的参数报错不注入该提示。 */
const EDIT_HINT_TOOLS = new Set(['edit_file', 'write_file']);

/** 文件编辑工具参数校验失败时的恢复提示:把系统已知仍新鲜的「最近 read_file 的
 *  path + hash」直接递给模型照抄,替代其在长上下文里凭记忆复述。
 *  只展示事实、不替模型填值;没有候选(从未 read_file / 全部已失效)返 undefined。 */
export function argumentErrorHint(name: string, state: ContextState): string | undefined {
  if (!EDIT_HINT_TOOLS.has(name)) return undefined;
  const targets = knownEditTargets(state);
  if (targets.length === 0) return undefined;
  const lines = targets.map((target) => `  path=${target.path}  expected_hash=${target.hash}`).join('\n');
  return (
    '系统已知最近 read_file 且尚未被修改的文件(直接复制下面的 path / expected_hash,勿凭记忆复述):\n' +
    `${lines}\n如目标文件不在其中,先 read_file 该文件再发起编辑。`
  );
}

/** 判定 assistant content 是否只是 "Tool results:" 这类工具结果前缀噪声。
 *  部分模型(如 Claude)会在 tool_calls 前输出此种无意义过渡文本,写入 history
 *  会污染后续轮次上下文并在 TUI 上泄露为孤立行。 */
export function isToolResultsNoise(content: string): boolean {
  return /^(?:\s*Tool results:\s*)+$/i.test(content.trim());
}

/**
 * plan 模式下该调用是否被禁止。合并工具可用 `planAllowed(args)` 放行其中只读的子操作
 * (如 memory 的 op=search / list),所以判定必须带参数,不能只看工具名。
 */
export function isPlanBlocked(
  call: ToolCallRef,
  toolRuntime: ToolRuntime = defaultToolRuntime,
  planDisabledTools: ReadonlySet<string> = getPlanDisabledTools(),
): boolean {
  if (!planDisabledTools.has(call.name)) return false;
  const tool = toolRuntime.findTool(call.name);
  if (!tool?.planAllowed) return true;
  const parsed = parseArgs(call.arguments);
  if (!parsed) return true;
  try {
    return !tool.planAllowed(parsed);
  } catch {
    // 判定失败按禁用处理:plan 模式宁可少给一个只读操作,也不能放进写操作。
    return true;
  }
}

/** 只有显式声明 parallel 且无需权限确认的工具才进入普通并发组。
 *  传 args 让合并工具(memory)按子操作解析:op=search 是只读并发,写 op 仍串行。 */
export function isParallelTool(
  name: string,
  toolRuntime: ToolRuntime = defaultToolRuntime,
  args?: Record<string, unknown>,
): boolean {
  const tool = toolRuntime.findTool(name);
  if (!tool) return false;
  const risk = args && tool.resolveRisk ? tool.resolveRisk(args) : (tool.risk ?? 'safe');
  return risk === 'safe' && toolRuntime.getToolCapabilities(tool, args).concurrency === 'parallel';
}

/** resource-locked 工具先顺序完成权限预检，再依赖 canonical resource lock 并发执行。 */
export function isResourceLockedTool(name: string, toolRuntime: ToolRuntime = defaultToolRuntime): boolean {
  const tool = toolRuntime.findTool(name);
  return !!tool && toolRuntime.getToolCapabilities(tool).concurrency === 'resource-locked';
}

export function isResourceLockedCall(call: ToolCallRef, toolRuntime: ToolRuntime = defaultToolRuntime): boolean {
  // sub-agent 是长时全域操作(嵌套 agent 与主 agent 同权,可写任意文件/跑任意命令),
  // 不进 mutation 并发批:那个批的语义是「同文件排队、异文件并发」。
  return call.name !== 'sub-agent' && isResourceLockedTool(call.name, toolRuntime);
}

/** 编排类工具(如 sub-agent)：同一轮内连续派发的多个调用按上限成批并行。
 *  写冲突仍由子 agent 内层工具各自获取的资源锁保护(编排器本身不持锁)。 */
export function isParallelOrchestrationCall(name: string, toolRuntime: ToolRuntime = defaultToolRuntime): boolean {
  const tool = toolRuntime.findTool(name);
  return !!tool && toolRuntime.getToolCapabilities(tool).parallelOrchestration === true;
}

/** 权限拒绝时的结构化 ToolOutcome(供调度器统一回灌,不抛错中断循环)。 */
export function deniedOutcome(name: string): ToolOutcome {
  return {
    status: 'denied',
    code: 'PERMISSION_DENIED',
    retryable: false,
    output: `错误:用户拒绝了工具 ${name} 的执行。`,
  };
}

/** 批次被引导打断时的统一终态；每个 provider tool_call 都必须拿到这一条配对结果。 */
export function interruptedOutcome(): ToolOutcome {
  return {
    status: 'aborted',
    code: 'ABORTED',
    retryable: false,
    output: t('command.interrupted'),
    changedFiles: [],
    durationMs: 0,
  };
}

/**
 * 权限确认期间被引导打断：信号已 abort 时 checkPermission 返回 'deny'，但那不是用户拒绝。
 * 两者必须区分——回灌「用户拒绝了工具」会让模型去追问为什么被拒，而不是接着处理这条补充。
 */
export function permissionDeniedOutcome(name: string, signal?: AbortSignal): ToolOutcome {
  if (signal?.aborted) return interruptedOutcome();
  return deniedOutcome(name);
}

/** 编辑距离(Levenshtein);名字很短时用上限截断避免 O(n²) 浪费。 */
function editDistance(a: string, b: string, max = 4): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (curr[j] < rowMin) rowMin = curr[j];
    }
    if (rowMin > max) return max + 1;
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

/**
 * 本步被拒调用(名字已注册但不在 allow-list)的纠错文案:
 * 延迟层工具 → 提示先 search_tools 取 schema 再 defer_execute;
 * env=false 硬否决 → 回落 task.disabled;其余 → 通用禁用文案。
 */
export function disabledToolOutcome(name: string, toolRuntime: ToolRuntime): ToolOutcome {
  if (!toolRuntime.findTool(name)) return unregisteredToolOutcome(name, toolRuntime);
  if (isDeferredTool(name)) {
    if (isDeferredToolHardDisabled(name)) {
      return {
        status: 'denied',
        code: 'TOOL_DISABLED',
        retryable: false,
        output: t('task.disabled'),
        changedFiles: [],
        durationMs: 0,
      };
    }
    return {
      status: 'denied',
      code: 'TOOL_DISABLED',
      retryable: false,
      output: `错误:工具 ${name} 是延迟工具，不在 tools 数组中。先调用 search_tools({ tool_names: ["${name}"] }) 获取 schema，再用 defer_execute({ tool: "${name}", arguments: {...} }) 执行。`,
      changedFiles: [],
      durationMs: 0,
    };
  }
  return {
    status: 'denied',
    code: 'TOOL_DISABLED',
    retryable: false,
    output: t('task.disabled'),
    changedFiles: [],
    durationMs: 0,
  };
}

export interface ExecutionTarget {
  /** 权限/展示用的工具名：defer_execute 指向延迟工具时是内层工具名，否则是外层名。 */
  name: string;
  tool: Tool | undefined;
  args: Record<string, unknown> | null;
  valid: boolean;
  /** true 表示已 unwrap 到内层延迟工具。 */
  deferredUnwrap: boolean;
}

/**
 * 权限/校验目标解析：defer_execute 调用若指向一个合法的延迟工具，就返回内层工具与内层参数
 * （权限、risk、forceOnce 审查、工作区外判定都按内层工具施加）；其余情况返回外层调用本身。
 */
export function resolvePermissionTarget(
  call: ToolCallRef,
  parsed: Record<string, unknown> | null,
  toolRuntime: ToolRuntime = defaultToolRuntime,
): ExecutionTarget {
  const outerTool = toolRuntime.findTool(call.name);
  const outer: ExecutionTarget = {
    name: call.name,
    tool: outerTool,
    args: parsed,
    valid: outerTool && parsed !== null ? validateToolArguments(outerTool, parsed).valid : false,
    deferredUnwrap: false,
  };
  if (call.name !== 'defer_execute' || !parsed) return outer;
  const innerName = typeof parsed.tool === 'string' ? parsed.tool.trim() : '';
  if (!innerName || !isDeferredTool(innerName) || isDeferredToolHardDisabled(innerName)) return outer;
  const innerTool = toolRuntime.findTool(innerName);
  if (!innerTool) return outer;
  const raw = parsed.arguments;
  const innerArgs = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    name: innerName,
    tool: innerTool,
    args: innerArgs,
    valid: validateToolArguments(innerTool, innerArgs).valid,
    deferredUnwrap: true,
  };
}

/** defer_execute 的 diff 目标：内层是文件 mutation 时用内层名/参数构造调用引用。 */
export function resolveMutationTarget(
  call: ToolCallRef,
  parsed: Record<string, unknown> | null,
  toolRuntime: ToolRuntime = defaultToolRuntime,
): { call: ToolCallRef; parsed: Record<string, unknown> | null } {
  const target = resolvePermissionTarget(call, parsed, toolRuntime);
  if (!target.deferredUnwrap) return { call, parsed };
  return {
    call: { id: call.id, name: target.name, arguments: JSON.stringify(target.args ?? {}) },
    parsed: target.args,
  };
}

/**
 * 未注册工具名(模型幻觉/拼写错误)的专门 denied 结果。
 * isToolDeniedForStep 对不在 allowedToolNames 里的一切名字(含 registry 中不存在的)都返回
 * true,旧路径一律复用 task.disabled 文案,误导用户去开 /subagent。此 helper 先查 registry:
 * 名字根本不存在时给出「未注册 + 相近候选」的纠错提示;存在但本步不允许时才回落 gate 文案。
 */
export function unregisteredToolOutcome(name: string, toolRuntime: ToolRuntime): ToolOutcome {
  const registered = toolRuntime.tools.map((tool) => tool.name);
  const ranked = registered
    .map((candidate) => ({
      candidate,
      distance: editDistance(name.toLowerCase(), candidate.toLowerCase()),
    }))
    .sort((x, y) => x.distance - y.distance);
  const close = ranked.filter((entry) => entry.distance <= 3).slice(0, 3);
  const suggestions = close.length > 0 ? close.map((entry) => entry.candidate).join(', ') : t('toolError.noCloseMatch');
  return {
    status: 'denied',
    code: 'UNKNOWN_TOOL',
    retryable: false,
    output: t('toolError.unregistered', { name, suggestions }),
  };
}

/** mutation 执行前读旧内容供 diff:write_file 取整文件旧内容(不存在→null=新建),
 * edit_file 取 old_string 起始行号(供 diff 显示真实文件行号)。读不到则 diff 退化为相对行号。
 * 非 mutation 或参数非法返 { preWriteOld: null, editStartLine: 1 }。失败不阻断。 */
const toLf = (s: string): string => s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

export function readDiffContext(
  tc: ToolCallRef,
  parsed: Record<string, unknown> | null,
  resolvePath: (path: string) => string = jailResolve,
): ToolDiffContext {
  const empty: ToolDiffContext = { preWriteOld: null, editStartLine: 1 };
  if (!parsed) return empty;
  const p = String(parsed.path ?? '');
  if (!p) return empty;
  if (tc.name === 'write_file') {
    try {
      // jailResolve:沙箱越界(../../、绝对外圈、软链出圈)抛错 → catch 兜底返 null,不泄露牢外内容(TOCTOU)
      return { preWriteOld: readFileSync(resolvePath(p), 'utf8'), editStartLine: 1 };
    } catch {
      return empty; // 文件不存在(新建)、不可读 或 沙箱越界(不泄露)
    }
  }
  if (tc.name === 'edit_file') {
    // 行尾归一化:LLM 生成的 old_string 用 LF(\n),但 Windows 文件可能是 CRLF(\r\n),
    // 不统一则 indexOf 必败、editStartLine 恒为 1。与 edit-file.ts 保持一致归一化为 LF。
    const replacements = Array.isArray(parsed.replacements) ? parsed.replacements : null;
    try {
      // jailResolve:同上,沙箱越界抛错 → catch 兜底,不泄露牢外内容
      const raw = readFileSync(resolvePath(p), 'utf8');
      const data = toLf(raw);

      // 多替换模式:在「编辑前」的原文上为每个 old_string 定位唯一命中的起始行,
      // 供多 hunk diff 显示真实文件行号。任一项非唯一/找不到就不带 hunk(退回工具结果摘要),
      // 真正的原子校验仍以 edit-file.ts execute 为准,这里只做展示、失败不阻断。
      if (replacements) {
        const hunks: ToolDiffHunk[] = [];
        for (const item of replacements) {
          if (!item || typeof item !== 'object') return empty;
          const rec = item as Record<string, unknown>;
          if (typeof rec.old_string !== 'string' || typeof rec.new_string !== 'string') return empty;
          const oldStr = toLf(rec.old_string);
          if (!oldStr) return empty;
          const first = data.indexOf(oldStr);
          if (first < 0 || data.indexOf(oldStr, first + oldStr.length) !== -1) return empty;
          hunks.push({
            oldStr: rec.old_string,
            newStr: rec.new_string,
            startLine: data.slice(0, first).split('\n').length,
          });
        }
        if (hunks.length === 0) return empty;
        return { preWriteOld: null, editStartLine: hunks[0].startLine, multiHunks: hunks };
      }

      const oldStr = toLf(String(parsed.old_string ?? ''));
      const idx = oldStr ? data.indexOf(oldStr) : -1;
      return {
        preWriteOld: null,
        editStartLine: idx >= 0 ? data.slice(0, idx).split('\n').length : 1,
      };
    } catch {
      return empty; // 读不到:diff 退化为相对行号(含沙箱越界)
    }
  }
  return empty;
}

/** 回灌 tool 结果到 history。
 *  进 history 前有两道处理:①单条 hard cap;②可重取工具结果的结构化压缩(见 optimizeForPush)。
 *  原始 output 已先交给 TUI(hooks.onToolResult),而压缩/截断掉的原文一律归档并留指针,
 *  所以用户随时能取回逐字内容,不存在「模型看到的事实 vs 用户看到的事实」无从对齐的情况。
 *  Artifact/Relevance/Lifecycle 仅登记 metadata/provenance,不改写既有历史正文;
 *  对旧正文的自动清理与压缩仍统一由 80% pressure scheduler 决定。 */
export function pushToolResult(
  history: ChatMessage[],
  tc: ToolCallRef,
  output: string,
  pruner: ReturnType<typeof createRelevancePruner> | null,
  lifecycle: LifecycleEngine | null,
  _scheduler: BudgetScheduler | null,
  runtimeContextState: ContextState = contextState,
  succeededOverride?: boolean,
): void {
  const succeeded = succeededOverride ?? isToolResultSuccess(output);
  // 压缩必须吃原始 output:若先 cap 再压缩,encoder 看到的已是 head+tail 残余,
  // 结构化识别必然失败(实测增量收益 0)。optimizeForPush 内部自带 cap 兜底,
  // 无论压缩是否采纳,返回值都不会超过该工具的 history 上限。
  let content = optimizeForPush(tc.name, output, tc.arguments);
  // 截断或压缩让 history 内容短于原始输出时:完整结果另存 compacted/result-<id>.txt,并在
  // 内容尾部留一行全文指针。仅持久化会话落盘——子 agent 的
  // 结果随其临时 history 消亡,不污染主会话。best-effort:存不上就只保留处理后的内容。
  if (content.length < output.length && runtimeContextState.archiveHistory) {
    try {
      const rel = getActiveSessionStore().archiveToolResult(getCurrentSessionId() ?? '', tc.id, output);
      if (rel) content = `${content.replace(/\s+$/, '')}\n…[完整结果已归档,需要原文时 grep/read_file:${rel}]`;
    } catch {
      // 归档失败不影响工具回灌。
    }
  }
  const msg = {
    role: 'tool' as const,
    tool_call_id: tc.id,
    // Preserve evidence verbatim in normal operation; the hard per-result cap
    // remains solely as a request-size safety rail.
    content,
  } as ChatMessage;
  history.push(msg);
  const messageIndex = history.length - 1;
  recordArtifact(runtimeContextState, history, messageIndex, output, succeeded);
  // 失败 read 不得淘汰旧 read;失败 consumer 也不能改变 lifecycle 上游状态。
  if (pruner) pruner.observePush(history, msg, succeeded);
  if (lifecycle) lifecycle.pushTool(history, messageIndex, succeeded);
  runtimeContextState.lifecycleStats = lifecycle?.stats();
  // GUI 动作台账(L2):每个 computer 动作往会话目录的 gui-actions.log 追加一行。
  // 放这里而不是工具内部,是因为工具不该持有会话目录与文件 I/O;写失败静默,
  // 台账是可观测性,绝不能反过来改变动作结果。
  if (tc.name === 'computer') appendGuiAction(output);
}
