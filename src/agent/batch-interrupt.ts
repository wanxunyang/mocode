/**
 * 「引导打断」：运行中收到用户补充时，立刻停掉**当前这一批**工具，不等它收尾。
 *
 * 为什么需要单独一个信号，而不是复用 run 的 abort signal：
 *   run 的 signal 语义是「取消本轮」——abort 后 core 会把整轮判成 aborted 并把 history
 *   还原到轮首快照。用户发补充不是在取消任务，是要新要求马上生效，本轮必须继续。
 *
 * 为什么是 abort 工具、而不是丢弃工具结果：
 *   assistant 消息里的每个 tool_call 必须有一条 tool 结果跟随，否则下一次请求直接 400。
 *   所以打断只能让工具「立刻以 ABORTED 终态结束」，结果照常回灌，配对不破。
 *
 * 为什么放在进程级单例而不是 AgentRunOptions：
 *   触发方（终端 typeahead、host stdio）与执行方（core，甚至子 agent）在不同模块、
 *   没有共享对象。走 options 注入就得把同一个回调穿过 stdio / repl / orchestrator / spawn
 *   四条链路，而它天然只有一个「当前在跑的批次」。
 *
 * 作用域：同一进程里可能并行着无关的 run（supervise 派活的 lane、后台 job），
 * 所以打断要按根信号定向。子 agent 的批次以父 run 的 signal 为 base，天然落在同一棵树里。
 */
interface ActiveBatch {
  readonly controller: AbortController;
  /** 本批次的上级信号（通常是 run 的 signal，或父 agent 的批次信号）。 */
  readonly base: AbortSignal | undefined;
}

const active = new Set<ActiveBatch>();
/** 由本模块创建的 signal → 批次。 */
const bySignal = new WeakMap<AbortSignal, ActiveBatch>();
/** 外部建立的 relay 关系（Runtime 把调用方 signal 转发到自己的 signal）。 */
const parents = new WeakMap<AbortSignal, AbortSignal>();

export interface BatchInterrupt {
  /** 交给工具/权限检查的信号：本轮取消或引导打断任一发生即为 aborted。 */
  readonly signal: AbortSignal;
  /**
   * 主动打断这一批，但不碰 run signal。
   *
   * 模型流式期间到达的引导早于批次注册，触发侧当时找不到 active batch；coordinator 在模型
   * 收口后检测到这条引导，就用这个入口让即将开始的旧批次从第一条起全部以 ABORTED 配对。
   */
  interrupt(reason?: unknown): void;
  /** 批次结束（正常/打断都一样）必须调用：撤销对基础信号的转发并注销。 */
  release(): void;
}

/**
 * 登记一条 relay 关系：child 因 parent abort 而 abort。
 * 只在打断定向时用（沿链回溯到 run 根信号），不影响任何 abort 行为本身。
 */
export function linkAbortSignal(child: AbortSignal, parent: AbortSignal | undefined): void {
  if (parent && child !== parent) parents.set(child, parent);
}

/**
 * 开一批工具的打断作用域。`base` 通常是本轮 run 的 signal——链接而非替换，
 * 否则 Ctrl+C 在这批工具里就不再生效。
 */
export function beginBatchInterrupt(base?: AbortSignal): BatchInterrupt {
  const controller = new AbortController();
  const entry: ActiveBatch = { controller, base };
  const relay = (): void => controller.abort(base?.reason);
  if (base?.aborted) relay();
  else base?.addEventListener('abort', relay, { once: true });
  active.add(entry);
  bySignal.set(controller.signal, entry);
  return {
    signal: controller.signal,
    interrupt: (reason?: unknown) => controller.abort(reason),
    release: () => {
      active.delete(entry);
      base?.removeEventListener('abort', relay);
    },
  };
}

/** 沿 base/relay 链回溯到最外层信号（= 所属 run 的 signal）。 */
function rootOf(signal: AbortSignal | undefined): AbortSignal | undefined {
  let current = signal;
  const seen = new Set<AbortSignal>();
  while (current && !seen.has(current)) {
    seen.add(current);
    const next = bySignal.get(current)?.base ?? parents.get(current);
    if (!next || seen.has(next)) break;
    current = next;
  }
  return current;
}

/**
 * 用户发来补充：立即打断正在跑的工具批次。
 *
 * `scope` 是所属 run 的 caller signal（终端 = 运行态 listener 的 signal，host = activeRun
 * 的 controller signal）：给了就只打断同源的批次（含其子 agent），不给则打断全部。
 * 返回真正打断的数量；0 表示当下没有批次在跑，引导会在下一个 step 边界被取走。
 */
export function interruptActiveBatches(scope?: AbortSignal): number {
  const target = scope ? rootOf(scope) : undefined;
  let interrupted = 0;
  for (const entry of active) {
    if (target && rootOf(entry.base) !== target) continue;
    if (entry.controller.signal.aborted) continue;
    entry.controller.abort();
    interrupted += 1;
  }
  return interrupted;
}

/** 诊断/测试用：当前有几个批次在跑。 */
export function activeBatchCount(): number {
  return active.size;
}
