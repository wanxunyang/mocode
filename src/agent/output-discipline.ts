// 输出侧写作纪律。与 model-turn.ts 的其它 ephemeral 段分工:
//   Silent work      —— 管「要不要说」(step>0 只发 tool call)
//   Opening analysis —— 管「必须说一句」(step 0)
//   Output discipline —— 管「说话时多胖」(常驻)
//
// 为什么常驻而不做 step 条件:要约束的正是 step 0 的开场句与最终报告,
// 而这两处恰是 Silent work 的盲区。代价是每个请求都要付这段文本的 token,
// 因此文本刻意压到 5 行短句——长一倍的禁令换不来一倍遵守度。
//
// 为什么没有「砍冠词/野人语法」:那套规则只对英文成立,中文套用会变成病句。
// 这里只保留跨语言成立的约束:去冗余、保精度、给例外。

/** Output discipline 段的正文(不含 markdown 标题)。 */
export function buildOutputDisciplineBody(): string {
  return (
    'Applies to every sentence the user can see.\n' +
    'Drop filler, pleasantries, and restating what is already settled. Do not announce the next call, and do not recap a tool result the user can read.\n' +
    'One idea per sentence, active voice, one term for one thing.\n' +
    'Never drop negatives, numbers, units, paths, or exact error strings.\n' +
    'Write normally for warnings, irreversible confirmations, and ordered steps.'
  );
}

/** 注入 ephemeralReminder 的完整段(含标题)。 */
export function buildOutputDisciplineSection(): string {
  return `## Output discipline\n${buildOutputDisciplineBody()}`;
}
