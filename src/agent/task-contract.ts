/**
 * 任务契约的组合规则（纯函数，无 IO）。
 *
 * 背景：用户在 agent 运行中追加的消息，语义上是**最初那条需求的补充**，不是新任务。
 * 之前每条补充都是一条并列的 user 轮，模型每步只能从最新那条去猜意图，于是「补充越多、
 * 目标越漂」。这里把「原始需求 A + 运行中收到的 B/C/…」压成一份契约段，每步随请求注入。
 *
 * 两条硬约束（改动前先读）：
 *
 *   1. **不改写 history**。A 在会话里永远是用户当初写的那一句；契约段只进 ephemeral
 *      system，不写回 history。改写 history 里的 user 轮会让前缀缓存从那条起整段失效，
 *      还会让 work:rollback / /rollback 的 userIndex 与磁盘会话对不上。
 *   2. **契约段必须能长话短说**。它每个 step 都跟着请求走，如果无上限地堆原文，跑一小时
 *      的会话里它会变成第二份历史，把「目标」本身稀释掉。所以有 CLAUSE_LIMIT。
 *
 * 被截断的条款不会丢：原文仍然在 history 里，契约段只留最靠后的若干条，并显式说明前面还有。
 */

/** 原始需求压成一行时的字符上限。目标是「一句话目标」，不是复述全文。 */
export const ORIGINAL_MAX_CHARS = 200;

/** 单条补充压成一行时的字符上限。与原始需求同口径，避免长引导把锚点撑成正文。 */
export const CLAUSE_MAX_CHARS = 200;

/**
 * 契约段最多保留几条补充。
 *
 * 12 是权衡结果：常见会话的补充在个位数；超过十几条时，后来者几乎总是「修正」前面的，
 * 早期条款要么已被覆盖、要么已经体现在已完成的代码里。再往上堆，锚点本身开始制造噪音。
 * 超出时丢最早的，并在段里留一行说明「更早的 N 条在上文对话里」——原文没丢，只是不上桌。
 */
export const CLAUSE_LIMIT = 12;

/** 把任意用户文本压成一行：折叠空白、去首尾、按字符截断。 */
export function oneLine(text: string, maxChars = CLAUSE_MAX_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

export interface ComposeTaskContractInput {
  /** 原始需求（A）。空串 = 续接历史会话，改用「见上文第一轮」的措辞。 */
  original: string;
  /** 运行中收到的补充，按到达顺序。 */
  updates: readonly string[];
  /** 覆盖默认条数上限（测试用）。 */
  limit?: number;
}

/**
 * 拼出契约段。没有补充时返回空串 —— 单轮任务不需要任何「一致性」提示，
 * 注入了只会白烧 token 并让模型以为有额外要求。
 */
export function composeTaskContract(input: ComposeTaskContractInput): string {
  const limit = input.limit ?? CLAUSE_LIMIT;
  // 空白/纯符号的补充不占条款位：它们对「目标是什么」没有信息量。
  const clauses = input.updates.map((text) => oneLine(text)).filter((text) => text.length > 0);
  if (clauses.length === 0) return '';

  const omitted = Math.max(0, clauses.length - limit);
  const shown = omitted > 0 ? clauses.slice(omitted) : clauses;
  const original = oneLine(input.original, ORIGINAL_MAX_CHARS);

  const lines = [
    '## Current task contract',
    original
      ? `Original request: ${original}`
      : 'Original request: the first user turn of this conversation (see history above).',
  ];
  if (omitted > 0) {
    // 编号仍然指向「第几条补充」，不是「第几行显示」——所以从 omitted+1 开始标。
    lines.push(
      `(${omitted} earlier update${omitted === 1 ? '' : 's'} still in the conversation above; ` +
        'the ones below are the most recent and take precedence.)',
    );
  }
  lines.push('Updates received during this run, oldest first:');
  shown.forEach((text, index) => {
    lines.push(`  [${omitted + index + 1}] ${text}`);
  });
  // 只保留「同一任务」这一句定位。冲突裁决、不许重启、换任务的条件都已由 liveUpdateReminder
  // (run-coordinator.ts) 常驻,两者必然同时出现,重复只会互相稀释。
  lines.push('These updates are clauses of the same task, not separate tasks.');
  lines.push('');
  // 修订判定:只给判据,不给结论。每条补充的原文都在 history 里,模型能自己回查,
  // 模板因此不复述内容,只要求它先做这次比对;说不清指向时问人,不许猜。
  lines.push(
    '## Re-reading the request',
    'The newest update may revise something stated earlier rather than add to it. Before your next tool call, ' +
      'compare it against the original request and every earlier update:',
    '- it changes a value, scope, or constraint already stated → the earlier statement is replaced; ' +
      'satisfy the new one only, and do not satisfy both;',
    '- it adds something on its own → keep everything earlier in force;',
    '- you cannot tell which earlier requirement it touches → say so and ask, do not guess.',
  );
  return lines.join('\n');
}
