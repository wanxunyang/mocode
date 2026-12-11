/**
 * 引导窗口内到达的正文应该落到 stream.items 的哪里。
 *
 * 背景：引导发出时上一轮响应可能还在流，尾巴的 text_delta 随后才到。这些片段属于
 * **上一轮**，在 stream.items 里必须排在引导的 user 项之前 —— 否则切走再切回来（按
 * items 重放）会看到旧文本出现在引导气泡下方，与实时视图顺序相反。
 *
 * 纯决策函数，不含任何 DOM 操作：真正的插入/追加与 insertAt 推进由调用方做。
 * 与 tool-turn-owner.ts 同属「steering 落点」这一族，单测覆盖顺序约定。
 */
export type SteerTextPlacement =
  /** 紧邻 user 项之前已经是正文段：并进那一段（同一条流式正文，不该拆成两段）。 */
  | { kind: 'append'; index: number }
  /** 否则在 insertAt 处新插一段。 */
  | { kind: 'insert'; index: number };

export function resolveSteerTextPlacement(
  items: ReadonlyArray<{ kind: string }>,
  insertAt: number,
): SteerTextPlacement {
  // insertAt 是「引导的 user 项」下标；它前面那项若是正文，就是这段流的续写目标。
  if (insertAt > 0 && insertAt <= items.length) {
    const before = items[insertAt - 1];
    if (before && before.kind === 'text') return { kind: 'append', index: insertAt - 1 };
  }
  // 下标越界（items 被裁剪 / 尚未同步）时一律新插，绝不写到别处去。
  return { kind: 'insert', index: Math.max(0, Math.min(insertAt, items.length)) };
}