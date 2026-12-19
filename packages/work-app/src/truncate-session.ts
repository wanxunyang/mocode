/**
 * 「回滚到第 N 条用户消息之前」的会话截断规则 —— 从 main.ts 抽出来是有意的:
 * 它是一份纯函数(get 一份会话记录 → 就地砍到指定位置),可以脱离 Electron 直接验证。
 *
 * 为什么只截断 history,别的字段也要跟着动:
 *   · queryHistory —— core 用它做标题/摘要,与 user 消息一一对应,不截会残留被回滚掉的提问;
 *   · firstUser —— 列表展示用的元信息,得跟着剩余的第一条 user 重算(可能已经没有 user 了)。
 *
 * 失败文案由调用方注入(`messages`),纯函数本身不依赖 i18n —— 这样它能脱离主进程单测,
 * 又能让主进程按当前语言把提示本地化。
 */
export interface RawSessionRecord {
  history: Array<Record<string, unknown>>;
  queryHistory?: string[];
  firstUser?: string;
}

/** 截断失败时的提示文案;缺省时回退到 key 名（仅用于无 i18n 的测试场景）。 */
export interface TruncateMessages {
  noHistory: string;
  compacted: string;
}

function contentTextOf(message: Record<string, unknown>): string {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : '')).join('');
  }
  return content == null ? '' : JSON.stringify(content);
}

/**
 * 工具经 modelAttachments 注入的合成 user 消息前言(与 core 的
 * agent/tool-turn.ts ATTACHMENT_PREAMBLE、rollback/store.ts 中的副本保持一致)。
 * 这类消息 role 也是 'user' 但不是一个真实用户轮,把它算进 user 序号会让
 * 「回滚到这条消息之前」切错位置、连带删掉后面好几轮真实对话。
 */
const TOOL_ATTACHMENT_PREAMBLE = 'The read_file tool loaded the following visual input: ';
/**
 * 视觉滑动窗口剪枝占位行(与 core 的 rollback/store.ts PRUNED_FRAME_LINE_RE 保持一致):
 * 一行或多行 `[screenshot omitted: <帧名> · step N]`,首行可能再跟固定恢复提示后缀。
 * 按整行正则而非前缀判定,避免把用户恰好以该前缀开头的真实输入误判成占位。
 */
const PRUNED_FRAME_LINE_RE = /^\[screenshot omitted: .+? · step \d+\]$/;
const PRUNED_FRAME_HINT_SUFFIX = " Call computer{screenshot} if you need the current screen.";

function isPrunedFrameText(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const lines = text.split('\n');
  return lines.every((line, i) => {
    const core =
      i === 0 && line.endsWith(PRUNED_FRAME_HINT_SUFFIX)
        ? line.slice(0, -PRUNED_FRAME_HINT_SUFFIX.length)
        : line;
    return PRUNED_FRAME_LINE_RE.test(core);
  });
}

/**
 * role==='user' 且不是工具附件注入/剪枝占位的合成消息,才算一个真实用户轮。
 *
 * 导出的理由:`main.ts` 的 `flattenHistory` 回放磁盘历史时也要用同一口径 ——
 * computer 每一步回灌的屏幕帧都是 role:'user' 的**合成**消息,不排除就会被画成一
 * 个用户气泡 + 一次 turn 收尾,一轮对话裂成几十段(见该函数调用点注释)。
 */
export function isRealUserMessage(message: Record<string, unknown>): boolean {
  if (message.role !== 'user') return false;
  const content = message.content;
  if (typeof content === 'string') return !isPrunedFrameText(content);
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (
      part &&
      typeof part === 'object' &&
      (part as { type?: unknown }).type === 'text' &&
      typeof (part as { text?: unknown }).text === 'string'
    ) {
      const text = (part as { text: string }).text;
      if (text.startsWith(TOOL_ATTACHMENT_PREAMBLE) || isPrunedFrameText(text)) return false;
    }
  }
  return true;
}

/**
 * 把会话砍到「第 userIndex 条用户消息」之前 —— 那条 user 本身以及它之后的一整轮都作废。
 * userIndex 是**用户消息序号**(不是 history 数组下标):中间夹着多少 tool / assistant 都不影响。
 */
export function truncateSessionAtUser(record: RawSessionRecord, userIndex: number, messages: TruncateMessages, displayed?: readonly string[]): { ok: boolean; message?: string } {
  if (!record || !Array.isArray(record.history)) return { ok: false, message: messages.noHistory };
  const userAt: number[] = [];
  record.history.forEach((message, index) => { if (isRealUserMessage(message)) userAt.push(index); });
  const mismatch = { ok: false, message: messages.noHistory };
  if (!Number.isInteger(userIndex) || userIndex < 0 || userIndex >= (displayed ?? userAt).length) return mismatch;
  const prompts = userAt.map(index => {
    const { content } = record.history[index]!;
    if (!Array.isArray(content)) return content as string;
    return contentTextOf({ content: content.filter(part => part?.type === 'text' && !part.attachment) });
  });
  const queries = record.queryHistory;
  let cut = userIndex;
  let queryCut = userIndex;
  if (displayed) {
    // 恢复日志在提交时就记一条，引导则到 step 边界才进入 history。中断可能留下空档。
    // 从两端分别匹配，只有所有可行对齐给出同一截断位置时才允许改写。
    const boundary = (values: readonly string[]): number | undefined => {
      let left = 0;
      for (let i = 0; i < userIndex; i++) if (left < values.length && displayed[i] === values[left]) left++;
      let right = values.length;
      for (let i = displayed.length - 1; i >= userIndex; i--) if (right && displayed[i] === values[right - 1]) right--;
      return left === right ? left : undefined;
    };
    const mapped = boundary(prompts);
    if (mapped === undefined) return mismatch;
    if (mapped === 0 && prompts[mapped] !== displayed[userIndex] &&
        record.history.slice(1, userAt[0]).some(m => m.role === 'system')) {
      return { ok: false, message: messages.compacted };
    }
    cut = mapped;
    queryCut = queries?.length ? boundary(queries) ?? -1 : 0;
    if (queryCut < 0) return mismatch;
    // 没有任何已落盘的锚点时，不可用一份不相关的日志清空会话。
    if (!prompts.length && !queries?.length) return mismatch;
  }
  const remaining = record.history.slice(0, userAt[cut] ?? record.history.length);
  record.history = remaining;
  if (Array.isArray(record.queryHistory)) record.queryHistory = record.queryHistory.slice(0, queryCut);
  const nextFirstUser = remaining.find((message) => isRealUserMessage(message));
  record.firstUser = nextFirstUser ? contentTextOf(nextFirstUser).replace(/\n/g, ' ').trim().slice(0, 40) : '';
  return { ok: true };
}

/**
 * 分叉用：把会话**保留到第 userIndex 轮结束**（含那一轮的助手回答），之后的所有轮次丢弃。
 *
 * 与 truncateSessionAtUser 恰好互补：那个砍掉第 userIndex 轮及之后，这个保留到它为止。
 * 边界取「下一条真实 user 消息之前」而不是按 assistant 数 —— 一轮里可能夹任意多条
 * assistant / tool 记录，按轮边界切才和设备无关。
 *
 * userIndex 越界（含压缩后老消息已被摘要替换）按失败返回，由调用方决定是否放弃这次分叉。
 */
export function truncateSessionAfterUser(
  record: RawSessionRecord,
  userIndex: number,
  messages: TruncateMessages,
): { ok: boolean; message?: string } {
  if (!record || !Array.isArray(record.history)) return { ok: false, message: messages.noHistory };
  const userAt: number[] = [];
  record.history.forEach((message, index) => { if (isRealUserMessage(message)) userAt.push(index); });
  if (!Number.isInteger(userIndex) || userIndex < 0 || userIndex >= userAt.length) {
    return { ok: false, message: messages.compacted };
  }
  const cutAt = userAt[userIndex + 1] ?? record.history.length;
  record.history = record.history.slice(0, cutAt);
  // queryHistory 与 user 消息一一对应：留到第 userIndex 条（含）。
  if (Array.isArray(record.queryHistory)) record.queryHistory = record.queryHistory.slice(0, userIndex + 1);
  // firstUser 也不动：第一条 user 消息仍在副本里。
  return { ok: true };
}
