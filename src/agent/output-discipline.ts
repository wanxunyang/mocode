// 输出侧纪律。与 model-turn.ts 的其它 ephemeral 段分工:
//   Silent work       —— 管「什么时候可以开口」(step>0,闭集)
//   Opening analysis  —— 管「必须说一句」(step 0)
//   Output discipline —— 管「说话时多胖」(常驻)
//
// 两段都在本文件单点维护(可单测),避免与 model-turn 的拼装各自漂移。
//
// 分工的边界是「说多少」与「说不说」,历史上有过一次互相稀释:Output discipline
// 里的 'Do not announce the next call' 与 Silent work 同义,两条规则说两遍,
// 长会话里模型会挑更「显得有价值」的那条执行。现在宣告类禁令只在 Silent work
// 出现一次,并由它显式声明与本段的优先级。
//
// 为什么常驻而不做 step 条件:要约束的正是 step 0 的开场句与最终报告,
// 而这两处恰是 Silent work 的盲区。代价是每个请求都要付这段文本的 token,
// 因此文本刻意压到几行短句——长一倍的禁令换不来一倍遵守度。
//
// 为什么没有「砍冠词/野人语法」:那套规则只对英文成立,中文套用会变成病句。
// 这里只保留跨语言成立的约束:去冗余、保精度、给例外。

/** Output discipline 段的正文(不含 markdown 标题)。 */
export function buildOutputDisciplineBody(): string {
  return (
    'Applies to every sentence the user can see.\n' +
    'Drop filler, pleasantries, and restating what is already settled. Do not recap a tool result the user can read.\n' +
    'One idea per sentence, active voice, one term for one thing.\n' +
    'Never drop negatives, numbers, units, paths, or exact error strings.\n' +
    'Write normally for warnings, irreversible confirmations, and ordered steps.'
  );
}

/** 注入 ephemeralReminder 的完整段(含标题)。 */
export function buildOutputDisciplineSection(): string {
  return `## Output discipline\n${buildOutputDisciplineBody()}`;
}

/**
 * Silent work 段(step>0 的正文纪律)。
 *
 * 旧写法是四句愿望式表述('handle findings silently'、'save material findings'),
 * 模型能把任何阶段性结论解释成 material finding,于是长会话里逐步退化成逐条进度汇报。
 * 现在改成可判定的闭集:例外只有四种,其余一律不许出正文,并点名禁止的句式。
 *
 * 最后一句是冲突裁决。缺了它,模型会把 Output discipline 的「一句一个信息、别废话」
 * 理解成「要输出高信息密度的句子」——那种句子每条都合规,却全是叙述。
 *
 * 调用方(model-turn.ts)必须把它放在 ephemeral 段的**最末**:这段的内容不会随会话
 * 变长,而 sessionState / 记忆召回 / 尾注会,排在前面的纪律会被几千字动态内容淹没。
 */
export function buildSilentWorkSection(): string {
  return (
    '## Silent work\n' +
    'While working with tools, emit no visible prose. Write text only when one of these holds:\n' +
    '- you need the user to decide something — ask one concise question (`ask_human` when available), then wait;\n' +
    '- the user asked a direct question — answer it, then resume silently;\n' +
    '- a tool failed and you cannot recover — quote the error verbatim;\n' +
    '- the turn is over — write the final report instead of interim updates.\n' +
    'Forbidden during tool work: progress reports ("A is done, now B"), plan recaps, summarizing a tool result, ' +
    'and restating a point already made in this turn. Save findings for the final report.\n' +
    'If this section and ## Output discipline both apply, this section wins.'
  );
}
