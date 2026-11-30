/**
 * 正文里的"路径 token"识别(叶子模块:只依赖 render 里的宽度工具,不依赖 UI 状态)。
 *
 * 两个消费者共用同一套判据,避免"能点"与"看起来能点"漂移:
 *  - src/ui/content.ts 的 pathAt:点击时反查物理行,决定命中后交给 openExternal;
 *  - src/ui/markdown.ts 的内联渲染:把路径染成 cyan+下划线,让用户知道这里能点。
 *
 * 判据是启发式,不做磁盘校验(点击打开时才校验存在性与扩展名)。宁可少认几个,
 * 也不要把 `and/or`、`v1.2` 这类普通词染成可点——
 * 一旦染错,用户点一下就报"文件不存在",比不染更烦。
 */

/** 行尾常见中英文标点:紧贴路径但不属于路径。 */
const TRAILING_PUNCT = /[,.!?;:，。！？；：、）)」』】》>"'`]+$/u;

/** 看起来像"最后一段是文件名.扩展名"。 */
const FILE_TAIL = /\.[A-Za-z][A-Za-z0-9]{0,7}$/;

/** 行号后缀 `:12` / `:12:5`(编辑器风格),判扩展名时先剥掉。 */
const LINE_SUFFIX = /(:\d+){1,2}$/;

/** 外部链接:交给系统浏览器而不是文件关联。 */
const URL_SHAPE = /^(https?|file):\/\/\S+$/i;

/**
 * token 是否"可打开的路径或 URL"(渲染染色与点击命中共用同一判据)。
 *
 * 认这几种:
 *  - 盘符 `C:\...` / `C:/...`;
 *  - 显式相对/根路径 `./x`、`../x`、`~/x`、`/x`、`\\server\share`;
 *  - 含反斜杠(Windows 分隔符在散文里几乎只出现在路径中);
 *  - 含正斜杠且末段带扩展名或 token 以 `/` 结尾(`src/ui/content.ts`、`design-notes/`);
 *  - 不含分隔符但整 token 是 `名字.扩展名`(如 `报告.docx`,相对 cwd 的文件名);
 *  - 带 `:行:列` 后缀的同上(`src/agent/model-turn.ts:312`);
 *  - http(s)/file URL。
 */
export function looksLikePath(token: string, opts: { allowSpace?: boolean } = {}): boolean {
  const t = token.trim().replace(/^[`'"]+|[`'"]+$/g, '');
  // 引号包裹的路径可以含空格(`"C:\My Docs\a.docx"`);裸 token 含空格就不是路径了。
  if (!t || (!opts.allowSpace && /\s/u.test(t))) return false;
  if (URL_SHAPE.test(t)) return true;
  if (/^[A-Za-z]:[\\/]/.test(t)) return true;
  if (/^(\.{1,2}[\\/]|~[\\/]|[\\/]{1,2})/.test(t)) return true;
  // 行号后缀只影响"末段是不是扩展名"的判断,比较时剥掉(`a.ts:312` 与 `a.ts` 同等看待)
  const core = t.replace(LINE_SUFFIX, '');
  if (t.includes('\\')) return true;
  if (t.includes('/')) return FILE_TAIL.test(core) || core.endsWith('/');
  return FILE_TAIL.test(core);
}

/**
 * token 分隔符:空白 + 中文标点 + 英文常见分隔标点。
 *
 * 必须在这里断,而不能只靠「按空白切」:中文行文里标点后常直接接下一个词
 * (`model-turn.ts:312,以及…`),不断开就会把 `,以及` 并进路径 token,路径识别整条失效。
 * 刻意**不**包含 ASCII 冒号:盘符 `C:` 与行号后缀 `:312` 都要保留。
 */
const BREAK = /[\s，。！？；：、（）「」『』【】《》,;()]/u;

/**
 * token 内部的"路径起点":盘符、显式相对/根前缀、UNC。
 *
 * 用于救回被前文粘住的路径(`已生成到C:\a\b.docx`——中文没有空格分隔的写法很常见)。
 * 只认这些强特征,不认裸反斜杠:否则 `a/b` 这类词中斜杠也会被切成一半。
 */
const PATH_HEAD = /(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|~[\\/]|\\\\[^\s\\])/u;

/** 扫描结果:剥引号后的 raw,与它在纯文本里的 UTF-16 下标区间 [start,end)。 */
export interface PathToken {
  start: number;
  end: number;
  raw: string;
}

/**
 * 扫一行纯文本(须已剥 ANSI)里的候选路径。
 *
 * 处理三种边界:引号包裹的整段当一个 token(路径可含空格);中文/英文标点作为分隔符;
 * 裸 token 再去掉行尾标点后判定。
 */
export function scanPathTokens(plain: string): PathToken[] {
  const out: PathToken[] = [];
  const n = plain.length;
  let i = 0;
  while (i < n) {
    const ch = plain[i];
    // 引号包裹:整段当一个 token(路径里可能带空格)
    if (ch === '"' || ch === "'" || ch === '`') {
      const close = plain.indexOf(ch, i + 1);
      if (close > i + 1) {
        const inner = plain.slice(i + 1, close);
        if (looksLikePath(inner, { allowSpace: true })) out.push({ start: i, end: close + 1, raw: inner });
        i = close + 1;
        continue;
      }
      i++;
      continue;
    }
    if (BREAK.test(ch)) {
      i++;
      continue;
    }
    let j = i;
    while (j < n && !BREAK.test(plain[j])) j++;
    const raw = plain.slice(i, j);
    const trimmed = raw.replace(TRAILING_PUNCT, '');
    if (trimmed && looksLikePath(trimmed)) {
      out.push({ start: i, end: i + trimmed.length, raw: trimmed });
      i = j;
      continue;
    }
    // 中文正文里路径常紧贴前一个字(`已生成到C:\a\b.docx`):整 token 不是路径,但内部有真路径。
    // 从第一个可能的路径起点重扫,否则这种行点上去只能打开 `到C:\a\b.docx`(不存在)。
    const head = PATH_HEAD.exec(trimmed);
    if (head && head.index > 0) {
      const rest = trimmed.slice(head.index);
      if (looksLikePath(rest)) {
        out.push({ start: i + head.index, end: i + trimmed.length, raw: rest });
      }
    }
    i = j;
  }
  return out;
}
