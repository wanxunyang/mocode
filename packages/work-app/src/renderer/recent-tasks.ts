/**
 * 侧栏「任务」分组展示哪些行（纯函数，无 DOM）。
 *
 * 这一组回答的是「我最近在弄什么」，与「空间」分组回答的「这个文件夹里聊过什么」
 * 是两个问题 —— 所以它**跨空间**取全局最近的任务，同一个任务会在两处各出现一次。
 *
 * 排序键只有一个：`updatedAt`，含义是**这条会话最近一次活动**——用户发消息、或一轮
 * 进入终态（见 main.ts 的 markTaskActivity）。刻意不按运行状态置顶 —— 那样位置会随
 * 任务起停跳动，而「最近」两个字要求位置稳定可预测。
 */

/** 默认内联展示几条。 */
export const RECENT_TASKS_INLINE = 5;
/** 最多列出几条（内联 + 「更多」折叠区）。 */
export const RECENT_TASKS_TOTAL = 10;

export interface RecentTaskInput {
  id: string;
  /** 最近一次活动的时间（ISO 串）：用户发言或一轮结束。 */
  updatedAt: string;
}

export interface RecentTaskSplit<T> {
  /** 直接铺在分组里的行。 */
  inline: T[];
  /** 收进「更多 (N)」的行。 */
  overflow: T[];
  /** 实际列出的总条数（≤ RECENT_TASKS_TOTAL），分组标题的计数用它。 */
  total: number;
}

/**
 * 取最近 {@link RECENT_TASKS_TOTAL} 条任务，前 {@link RECENT_TASKS_INLINE} 条内联。
 *
 * `updatedAt` 理论上都是 ISO 串（可直接字典序比较），但历史数据里可能出现空值 /
 * 非法值（旧版本接管会话时写坏过），这类排在最后而不是让比较函数返回 NaN 把顺序打乱。
 */
export function splitRecentTasks<T extends RecentTaskInput>(tasks: ReadonlyArray<T>): RecentTaskSplit<T> {
  const time = (task: T): number => {
    const parsed = Date.parse(task.updatedAt);
    return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
  };
  const sorted = [...tasks].sort((left, right) => {
    const byTime = time(right) - time(left);
    if (byTime !== 0) return byTime;
    // 同一时刻按 id 兜底，保证每次渲染顺序一致（否则侧栏会无故抖动）。
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  const recent = sorted.slice(0, RECENT_TASKS_TOTAL);
  return {
    inline: recent.slice(0, RECENT_TASKS_INLINE),
    overflow: recent.slice(RECENT_TASKS_INLINE),
    total: recent.length,
  };
}