/**
 * 记忆命令组:/memory · /reflect · /memory profile|confirm|demote|drop|promote|show|pause|export|import|forget
 *
 * 只读概览 + 后台反思触发 + 长期画像检视/纠错 + **用户主权面**(R8:导出/导入/批量遗忘/暂停)。
 * /memory_switch /memory_status 是**配置写入**命令,与 /subagent /fe /mcp 同属 tool-group,
 * 放 tool-group.ts,不在这里。
 * 注意:顶层 /profile 被刻意禁用(见 tests/tools/tool-profiles.test.ts),画像命令并入 /memory 组。
 */
import * as layout from '../../ui/layout.js';
import { ui } from '../../ui/theme.js';
import { isMemoryEnabled } from '../../config/index.js';
import { getAgentMode } from '../../agent/mode.js';
import {
  kickoffReflection,
  snapshotTranscript,
  loadAll,
  loadAllGraph,
  loadStalenessMap,
  listInternalizedProfile,
  listProfileCandidates,
  listPromotableEntries,
  promoteEntryToProfile,
  promoteEdge,
  demoteProfileEdge,
  invalidateEdge,
  writeMemoryHealth,
  formatMemoryHealth,
  flushProactiveStats,
  pendingCandidateCount,
  adoptionEvents,
  adoptionStats,
  flushAdoptionSuppressions,
  pruneAdoptionLedger,
  // R8 用户主权面
  purgeEntries,
  buildPack,
  writePack,
  importPackFile,
  memoryWriteBlockedMessage,
  setMemoryWritesPaused,
  isMemoryWritesPaused,
  appendAudit,
  readAudit,
  // R9.1 冷启动播种
  collectSeedCandidates,
  applySeedCandidates,
  // R2.6 存量锚点回填
  collectAnchorCandidates,
  applyAnchorCandidates,
  // R2.7 锚点重定位
  collectRelocationProposals,
  applyRelocations,
  // R2.8 锚点复核(内容已变的锚点重新确认)
  listReviewQueue,
  inspectReviewItem,
  applyReviewPick,
  // G9 字段级改错
  updateEntry,
  type AuditRecord,
  type MemoryEntry,
} from '../../memory/index.js';
import { evaluateAnchors, evaluateAnchor, anchorLabel } from '../../memory/anchor.js';
import { syncSystemMessage } from '../../prompt/system-prompt.js';
import { unhandled, next, type CommandHandler } from './types.js';

/** /profile 改动画像后,让 About you 段(history[0])立刻反映,不用等重启。 */
function refreshSystemPrompt(ctx: Parameters<CommandHandler>[0]): void {
  syncSystemMessage(ctx.history, ctx.buildSystemMessage(getAgentMode() === 'plan'));
  ctx.refreshStatusBase(ctx.history);
}

/**
 * 渲染 /profile:已内化(L2)、待确认候选(L1)与可提升的 global 条目(R1.2)三段。
 *
 * R1.4 补上来源列:`prov` 直接回答「这条凭什么常驻在我的人设里」——用户亲述、
 * 显式确认、多次行为印证、还是反思推断+高置信。没有它,内化段看起来是一堆无差别的断言。
 */
function renderProfile(): string {
  const internalized = listInternalizedProfile();
  const candidates = listProfileCandidates();
  const promotable = listPromotableEntries();
  const ev = (e: { confirmed?: number; contradicted?: number } | undefined): string => {
    const c = e?.confirmed ?? 0;
    const x = e?.contradicted ?? 0;
    return c || x ? ` [印证${c}/相悖${x}]` : '';
  };
  const provMark = (p: string | undefined): string => {
    switch (p) {
      case 'user_said':
        return '亲述';
      case 'user_confirmed':
        return '已确认';
      case 'tool_observed':
        return '工具观测';
      case 'reflection':
        return '反思推断';
      default:
        return '未标注';
    }
  };
  const lines: string[] = [];
  lines.push(`${ui.accent}长期画像(已内化,每轮常驻 About you)${ui.reset}`);
  if (internalized.length === 0) {
    lines.push(`${ui.dim}  (暂无;用户亲述/确认,或多次行为印证零反驳的稳定事实才会进这里)${ui.reset}`);
  } else {
    for (const c of internalized) {
      lines.push(
        `  ${ui.accent}${c.edge.id}${ui.reset}  ${c.text}${ui.dim} [${provMark(c.edge.prov)}${
          typeof c.edge.confidence === 'number' ? ` ${c.edge.confidence}` : ''
        }${ev(c.edge.evidence)}]${ui.reset}`,
      );
    }
  }
  lines.push('');
  lines.push(`${ui.accent}待确认候选(反思推断,未内化、不常驻)${ui.reset}`);
  if (candidates.length === 0) {
    lines.push(`${ui.dim}  (暂无)${ui.reset}`);
  } else {
    for (const c of candidates) {
      lines.push(
        `  ${ui.dim}${c.edge.id}${ui.reset}  ${c.text} ${ui.dim}[${provMark(c.edge.prov)} conf ${c.edge.confidence ?? '?'}${ev(c.edge.evidence)}]${ui.reset}`,
      );
    }
  }
  lines.push('');
  // R1.2:global 条目与画像边本来是两条互不相通的轨道——这条段就是把「你反复说过的
  // 那条记忆」显式摆出来,让用户决定要不要它变成每轮常驻的人设事实。
  lines.push(`${ui.accent}可提升为画像的 global 条目(仍是可检索条目,未内化)${ui.reset}`);
  if (promotable.length === 0) {
    lines.push(`${ui.dim}  (暂无)${ui.reset}`);
  } else {
    for (const p of promotable) {
      lines.push(
        `  ${ui.dim}${p.entry.id}${ui.reset}  ${p.entry.summary} ${ui.dim}[${p.entry.type} → ${p.suggestedRelation}]${ui.reset}`,
      );
    }
  }
  lines.push('');
  lines.push(
    `${ui.dim}/memory confirm|demote <edge-id> 升级/降级画像 · /memory drop <edge-id> 撤销 · /memory promote <id> 把条目提升为画像${ui.reset}`,
  );
  return lines.join('\n') + '\n';
}

/**
 * R8.4 来源标记(概览单行用)。
 *
 * 只有两种可得信息:有条目级 `source.session` 说明它由**后台**产生(反思/情节),
 * 否则就是会话里 `memory_save` 亲手写的。刻意不猜更细的 prov——条目结构里没有置信字段,
 * 编一个出来比不显示更糟;要看得更细用 `/memory show <id>` 看图谱边的 prov/confidence。
 */
export function sourceMark(e: MemoryEntry): string {
  // R16.1:工具输出衍生的条目必须与“模型亲述”区分开——它可能是从网页里逐字抄来的一段话。
  // 不把两类混成一个标记：用户判断“要不要信这条”时，二手转述本来就该多一层怀疑。
  //
  // R9.1:`source.file` 是第三种来源——来自用户自己维护的文档(AGENTS.md/草稿)，
  // 既不是模型判断、也不是反思推断。它单独一个标记，因为"我写的"与"它想的"
  // 在可信度上正好相反：文档是用户的主权声明，反思是模型的猜测。
  const base = e.source?.file ? '[seed]' : e.source?.session ? '[reflection]' : '[tool]';
  return e.origin === 'tool_output' ? `${base} [UNVERIFIED-ORIGIN]` : base;
}

/** `/memory show <id>`:一条记忆的全部出处。导出仅供测试断言渲染结果。 */
export function renderEntryDetail(e: MemoryEntry): string {
  const lines: string[] = [];
  const kv = (k: string, v: string): void => {
    lines.push(`  ${ui.dim}${k.padEnd(12)}${ui.reset}${v}`);
  };
  lines.push(`${ui.accent}${e.id}${ui.reset}  ${e.name}`);
  kv('类型/状态', `${e.type} · ${e.status}${e.pinned ? ' · pinned(不受自动衰减)' : ''}`);
  kv('作用域', e.scope === 'global' ? 'global(跨项目)' : 'project(本仓库)');
  kv('创建/更新', `${e.createdAt} → ${e.updatedAt}`);
  kv('召回', `${e.recallCount} 次${e.lastRecalledAt ? ` · 最近 ${e.lastRecalledAt}` : ''}`);
  // R8.4 的核心一行:凭什么信它。
  kv(
    '来源',
    e.source?.session
      ? `后台产生(反思/情节),会话 ${e.source.session.slice(0, 8)}${e.source.turn !== undefined ? ` 第 ${e.source.turn} 轮` : ''}`
      : '会话内工具写入(memory_save)',
  );
  // R16.1:来源可信度单独一行，不与上面的“谁写的”混在一起——
  // “反思写的”与“反思从网页上抄的”是两件完全不同的事。
  if (e.origin === 'tool_output') {
    kv('来源可信度', '工具输出衍生(内容逐字来自网页/文件/命令输出，未经用户确认)');
  }
  if (e.firstSeen) kv('首次出现', e.firstSeen);
  if (e.lastUpdateReason) kv('最近变更', e.lastUpdateReason);
  if (e.trigger) kv('trigger', e.trigger);
  if (e.action) kv('action', e.action);
  if (e.supersededBy) kv('被取代于', e.supersededBy);
  if (e.derivedFrom?.length) kv('派生自', e.derivedFrom.join(', '));
  if (e.derivedInto) kv('已巩固到', e.derivedInto);

  // 图谱边:条目自身没有置信字段,真正的 prov/confidence 挂在边上。
  const edges = loadAllGraph().edges.filter((ed) => ed.sourceEntry === e.id);
  if (edges.length > 0) {
    lines.push(`${ui.dim}  关联断言(${edges.length} 条):${ui.reset}`);
    for (const ed of edges.slice(0, 8)) {
      const prov = ed.prov ?? '未标注';
      const conf = typeof ed.confidence === 'number' ? ` conf ${ed.confidence}` : '';
      const dead = ed.invalidAt ? ` ${ui.dim}(已失效 ${ed.invalidReason ?? ''})${ui.reset}` : '';
      lines.push(`    ${ui.dim}${ed.src} --${ed.relation}--> ${ed.dst} [${prov}${conf}]${ui.reset}${dead}`);
    }
  }

  if (e.anchors?.length) {
    const st = evaluateAnchors(e.anchors);
    lines.push(
      `${ui.dim}  代码锚点(${e.anchors.length}):${st.stale ? `已变动 ${st.changed.length}/缺失 ${st.missing.length}` : '全部 fresh'}${ui.reset}`,
    );
    for (const a of e.anchors) {
      const r = evaluateAnchor(a);
      const label = anchorLabel(a);
      const flag = r.status === 'fresh' ? '' : ` ${ui.dim}[${r.status}${r.detail ? `: ${r.detail}` : ''}]${ui.reset}`;
      lines.push(`    ${ui.dim}${label}${ui.reset}${flag}`);
    }
  }

  lines.push('');
  lines.push(`${ui.dim}${e.summary}${ui.reset}`);
  lines.push(`${ui.dim}${e.body}${ui.reset}`);
  return lines.join('\n') + '\n';
}

/**
 * R16.4 来源链:该 id 相关的审计轨迹(写入/被拒/被遗忘/被导出)。
 *
 * 为什么按 id **过滤审计文件**而不是给条目加一个"历史版本"字段:审计是 append-only
 * 的事件流,条目是当前状态。把历史塞进条目会让每次写入都重写正文,而审计行天然
 * 可跨进程、可被 `--match` 批量操作一起记录——两者的生命周期根本不同。
 *
 * 被拒记录(`action: 'refuse'`)不挂 id(内容压根没进库),所以额外按名字前缀匹配
 * `detail`:用户查一条"是不是曾经想写但被拦过"时,那是最有用的线索。
 */
export function renderAuditTrail(id: string, records: readonly AuditRecord[], nameHint?: string): string {
  const lines: string[] = [];
  const related = records.filter((r) => {
    if (r.ids?.some((x) => x === id)) return true;
    if (r.action !== 'refuse') return false;
    // 被拒记录没有 id（内容压根没进库），只能按 detail 里的名字/被查串匹配。
    if (r.detail.includes(id)) return true;
    return !!nameHint && r.detail.includes(nameHint.slice(0, 60));
  });
  lines.push(`${ui.accent}来源链${ui.reset} ${ui.dim}(${related.length} 条审计记录)${ui.reset}`);
  if (related.length === 0) {
    lines.push(`${ui.dim}  (无:该条目没有写入/拒绝/遗忘轨迹。审计从 R8 起才有记录，更早的条目自然为空)${ui.reset}`);
    return lines.join('\n');
  }
  for (const r of related.slice(-12)) {
    const mark = r.action === 'refuse' ? `${ui.yellow}拒绝` : r.action === 'write' ? `${ui.accent}写入` : r.action;
    lines.push(`  ${ui.dim}${r.at}${ui.reset}  ${mark}${ui.reset} ${ui.dim}${r.detail}${ui.reset}`);
    if (r.reason) lines.push(`    ${ui.dim}原因: ${r.reason}${ui.reset}`);
    if (r.snippet) lines.push(`    ${ui.dim}证据: ${r.snippet}${ui.reset}`);
  }
  return lines.join('\n');
}

/** 解析 `/memory forget` 的参数。返回 null 表示使用错误(调用方打用法)。 */
function parseForgetArgs(
  rest: string,
): { all: boolean; scope?: 'global' | 'project'; since?: string; match?: string; dryRun: boolean } | null {
  const toks = rest.split(/\s+/).filter(Boolean);
  const out: { all: boolean; scope?: 'global' | 'project'; since?: string; match?: string; dryRun: boolean } = {
    all: false,
    dryRun: false,
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t === '--all') out.all = true;
    else if (t === '--dry-run') out.dryRun = true;
    else if (t === '--scope') {
      const v = toks[++i];
      if (v !== 'global' && v !== 'project') return null;
      out.scope = v;
    } else if (t === '--since') {
      const v = toks[++i];
      if (!v || !Number.isFinite(Date.parse(v))) return null;
      out.since = v;
    } else if (t === '--match') {
      const v = toks[++i];
      if (!v) return null;
      out.match = v;
    } else return null;
  }
  return out;
}

const FORGET_USAGE =
  '用法:/memory forget --all | --match <关键词> | --since <YYYY-MM-DD> [--scope global|project] [--dry-run]';

/**
 * 最近一次 `/memory anchor review <n>` 实际展示给用户的锚点令牌。
 *
 * 终端把「看」与「确认」拆成两条独立命令,两次之间文件完全可能被改过。若确认时
 * 当场重算令牌,就变成「用旧判断认可新内容」——这正是 `anchor-review.ts` 里
 * contentHash 令牌要防的事。所以这里留住展示时的那一份,确认时传回去比对,
 * 不一致就让用户重看。只存当前进程内最近一次,不做持久化:过了几轮再确认本来就该重看。
 */
const lastReviewShown = new Map<string, { scope: 'project' | 'global'; tokens: string[]; refreshable: boolean[] }>();

/**
 * 解析 `/memory seed 1,3,5` 的序号列表。
 *
 * 容忍中文逗号、空格分隔与重复(`1, 1, 3` → `[1,3]`)——用户从列表里抄序号时
 * 这些写法都会出现,为格式差异报错纯属给用户添堵。非法输入返回空数组,调用方打用法。
 */
export function parseSeedPicks(raw: string): number[] {
  const out = new Set<number>();
  for (const tok of raw.split(/[,，\s]+/).filter(Boolean)) {
    const n = Number(tok);
    if (!Number.isInteger(n) || n < 1) return [];
    out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

export const memoryCommands: CommandHandler[] = [
  (ctx) => {
    if (ctx.line !== '/memory') return unhandled();
    // 记忆库概览:计数 + 近期 active 索引(详情用 memory op=search)。
    const all = loadAll();
    const active = all.filter((e) => e.status === 'active');
    const archived = all.filter((e) => e.status === 'archived').length;
    const byType: Record<string, number> = {};
    for (const e of active) byType[e.type] = (byType[e.type] || 0) + 1;
    // R14:派生条目里有多少条已经该复核了。这一项是「级联失效」唯一的观测口——
    // 只有数字会涨(或恒为 0)时,才知道源失效有没有真的传导到派生结论上。
    // 恒为 0 有两种可能:没有派生条目,或派生链条根本没建立,两者都必须看得见。
    const staleMap = loadStalenessMap(all);
    const staleCount = active.filter((e) => staleMap.get(e.id)?.stale).length;
    const derivedCount = active.filter((e) => (e.derivedFrom?.length ?? 0) > 0).length;
    layout.contentWrite(
      `${ui.dim}记忆库:active ${active.length}${archived ? ` · archived ${archived}` : ''}${
        derivedCount ? ` · 派生 ${derivedCount}(其中 ${staleCount} 条待复核)` : ''
      }${ui.reset}\n`,
    );
    if (Object.keys(byType).length) {
      layout.contentWrite(
        `${ui.dim}按类:${Object.entries(byType)
          .map(([t, n]) => `${t} ${n}`)
          .join('  ')}${ui.reset}\n`,
      );
    }
    const recent = [...active].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '')).slice(0, 10);
    for (const e of recent) {
      // R8.4:每行带来源标记。用户判断「要不要信这条」的第一步是知道它是**谁写的**——
      // 模型在会话里主动存(tool)与后台反思/情节自动产生(session)的可信度完全不同。
      layout.contentWrite(
        `  ${ui.accent}${e.id}${ui.reset}  ${ui.dim}${e.name} — ${e.summary} ${ui.reset}${ui.dim}${sourceMark(e)}${ui.reset}\n`,
      );
    }
    if (active.length === 0)
      layout.contentWrite(`${ui.dim}(无 active 记忆;用 memory_save 存,或 /init 生成 AGENTS.md)${ui.reset}\n`);
    // R13:压缩候选是"待裁决原料",积压时用户看到的是记忆库正常而通道在漏料。
    // 只在真有积压时出一行——队列空是常态,常态不占屏幕。
    const pendingCandidates = pendingCandidateCount();
    if (pendingCandidates > 0) {
      layout.contentWrite(
        `${ui.dim}(压缩候选 ${pendingCandidates} 条待裁决:运行 /reflect 让既有反思调用处理)${ui.reset}\n`,
      );
    }
    // R8.3:暂停状态必须在概览里可见——否则用户以为在记,其实一条都没落盘。
    if (isMemoryWritesPaused()) {
      layout.contentWrite(`${ui.dim}(写入已暂停:本会话不再新增/修改记忆;用 /memory pause off 恢复)${ui.reset}\n`);
    }
    layout.contentWrite(`${ui.dim}(详情用 memory op=search;启动索引已注入 systemPrompt)${ui.reset}\n`);
    return next();
  },
  (ctx) => {
    if (ctx.line !== '/memory adoption' && !ctx.line.startsWith('/memory adoption ')) return unhandled();
    if (!isMemoryEnabled()) {
      layout.contentWrite(`${ui.dim}(记忆子系统已关闭,/memory adoption 无效。用 /memory_switch 打开)${ui.reset}\n`);
      return next();
    }
    // 抑制计数在内存聚合(每工具调用一次"记录"会把账本撑到几十 MB),看之前先落盘。
    flushAdoptionSuppressions();
    pruneAdoptionLedger();
    const id = ctx.line.slice('/memory adoption'.length).trim();
    const stats = adoptionStats();
    // 「本会话待评估」与「已结束会话滞留」必须分开写：前者能靠 /reflect 消化，
    // 后者永远不会再降（只有 90 天归档会带走），混成一个数会让人反复去跑无效动作。
    layout.contentWrite(
      `${ui.dim}送达 ${stats.delivered} · 已评估 ${stats.evaluated}(采纳 ${stats.adopted} / 无关 ${stats.notApplicable} / 不明 ${stats.unclear}) · 本会话待评估 ${stats.pending}` +
        `${stats.stranded ? ` · 已结束会话滞留 ${stats.stranded}(不会再降)` : ''} · 已抑制 ${stats.suppressed}${ui.reset}\n`,
    );
    const channels = Object.entries(stats.byChannel)
      .filter(([, count]) => count > 0)
      .map(([channel, count]) => `${channel} ${count}`)
      .join('  ');
    if (channels) layout.contentWrite(`${ui.dim}送达通道:${channels}${ui.reset}\n`);
    const events = adoptionEvents(id || undefined);
    if (events.length === 0) {
      layout.contentWrite(`${ui.dim}(${id ? `没有 [${id}] 的送达/采纳记录` : '暂无送达/采纳记录'})${ui.reset}\n`);
      return next();
    }
    for (const event of events) {
      const outcome =
        event.kind === 'evaluated'
          ? ` ${event.verdict}${event.reason ? ` — ${event.reason}` : ''}`
          : event.reason
            ? ` (${event.reason})`
            : '';
      layout.contentWrite(
        `${ui.dim}${event.at}  [${event.memoryId}] ${event.channel} · ${event.kind}${outcome}${ui.reset}\n`,
      );
    }
    layout.contentWrite(
      `${ui.dim}(最近 ${events.length} 条明细；/memory adoption <memory-id> 按条目过滤)${ui.reset}\n`,
    );
    return next();
  },
  (ctx) => {
    if (ctx.line !== '/memory health') return unhandled();
    // R4.1:先落一次盘再读,让本次会话的前摄计数也进快照(计数器是内存累计的)。
    if (!isMemoryEnabled()) {
      layout.contentWrite(`${ui.dim}(记忆子系统已关闭,/memory health 无效。用 /memory_switch 打开)${ui.reset}\n`);
      return next();
    }
    flushProactiveStats();
    flushAdoptionSuppressions();
    pruneAdoptionLedger();
    const health = writeMemoryHealth(true);
    if (!health) {
      layout.contentWrite(`${ui.dim}(健康快照生成失败,详见 .mocode/memory-health.json)${ui.reset}\n`);
      return next();
    }
    for (const line of formatMemoryHealth(health)) layout.contentWrite(`${ui.dim}${line}${ui.reset}\n`);
    layout.contentWrite(`${ui.dim}(快照已写入 .mocode/memory-health.json)${ui.reset}\n`);
    return next();
  },
  (ctx) => {
    if (ctx.line !== '/reflect') return unhandled();
    // 记忆子系统总开关关闭时反思无意义(kickoffReflection 内部也会短路),直接提示,不误导用户"已触发"。
    if (!isMemoryEnabled()) {
      layout.contentWrite(`${ui.dim}(记忆子系统已关闭,/reflect 无效。用 /memory_switch 打开后再试)${ui.reset}\n`);
      return next();
    }
    // 手动触发后台反思 pass(不等;完成后下次 INPUT 态显摘要)。
    // manual=true:绕过自动节流(次数/转录闸门),但记忆总开关关闭时仍短路。
    kickoffReflection(snapshotTranscript(ctx.history, 20), true);
    layout.contentWrite(
      `${ui.dim}(反思已触发,后台进行;完成后下次输入态显示摘要。日志见 .mocode/memory.log)${ui.reset}\n`,
    );
    return next();
  },
  (ctx) => {
    if (ctx.line !== '/memory profile') return unhandled();
    if (!isMemoryEnabled()) {
      layout.contentWrite(`${ui.dim}(记忆子系统已关闭,/memory profile 无效。用 /memory_switch 打开)${ui.reset}\n`);
      return next();
    }
    layout.contentWrite(renderProfile());
    return next();
  },
  (ctx) => {
    if (!ctx.line.startsWith('/memory confirm')) return unhandled();
    const edgeId = ctx.line.slice('/memory confirm'.length).trim();
    if (!edgeId) {
      layout.contentWrite(`${ui.dim}用法:/memory confirm <edge-id>(先 /memory profile 看候选)${ui.reset}\n`);
      return next();
    }
    const r = promoteEdge(edgeId);
    if (!r.ok) {
      layout.contentWrite(`${ui.dim}(确认失败:${r.reason})${ui.reset}\n`);
      return next();
    }
    refreshSystemPrompt(ctx);
    layout.contentWrite(`${ui.dim}(已确认并内化 [${edgeId}],下一轮起常驻 About you)${ui.reset}\n`);
    return next();
  },
  (ctx) => {
    if (!ctx.line.startsWith('/memory drop')) return unhandled();
    const edgeId = ctx.line.slice('/memory drop'.length).trim();
    if (!edgeId) {
      layout.contentWrite(`${ui.dim}用法:/memory drop <edge-id>(先 /memory profile 看列表)${ui.reset}\n`);
      return next();
    }
    const r = invalidateEdge(edgeId, 'profile-dropped');
    if (!r.ok) {
      layout.contentWrite(`${ui.dim}(撤销失败:${r.reason})${ui.reset}\n`);
      return next();
    }
    refreshSystemPrompt(ctx);
    layout.contentWrite(`${ui.dim}(已撤销画像 [${edgeId}],时序失效、可审计;下一轮 About you 不再含它)${ui.reset}\n`);
    return next();
  },
  (ctx) => {
    if (!ctx.line.startsWith('/memory demote')) return unhandled();
    const edgeId = ctx.line.slice('/memory demote'.length).trim();
    if (!edgeId) {
      layout.contentWrite(`${ui.dim}用法:/memory demote <edge-id>(先 /memory profile 看内化列表)${ui.reset}\n`);
      return next();
    }
    const r = demoteProfileEdge(edgeId);
    if (!r.ok) {
      layout.contentWrite(`${ui.dim}(降级失败:${r.reason})${ui.reset}\n`);
      return next();
    }
    refreshSystemPrompt(ctx);
    layout.contentWrite(
      `${ui.dim}(已降级 [${edgeId}] 回候选:下一轮 About you 不再含它,用 /memory confirm 可翻案)${ui.reset}\n`,
    );
    return next();
  },
  // ── R1.2 global 条目 → 画像边 ───────────────────────────────────────────
  (ctx) => {
    if (!ctx.line.startsWith('/memory promote')) return unhandled();
    const arg = ctx.line.slice('/memory promote'.length).trim();
    if (!arg) {
      layout.contentWrite(
        `${ui.dim}用法:/memory promote <id> [relation] [dst](先 /memory profile 看可提升段)${ui.reset}\n`,
      );
      return next();
    }
    // 支持前缀匹配,同 /memory show:条目 id 很长,用户常只记得前几个字符。
    const [idArg, relation, dst] = arg.split(/\s+/);
    const all = loadAll();
    const hit = all.find((e) => e.id === idArg) ?? all.find((e) => e.id.startsWith(idArg));
    if (!hit) {
      layout.contentWrite(`${ui.dim}(找不到记忆 [${idArg}],用 /memory 概览或 /memory profile 看候选)${ui.reset}\n`);
      return next();
    }
    const r = promoteEntryToProfile(hit.id, { relation, dst });
    if (!r.ok) {
      layout.contentWrite(`${ui.dim}(提升失败:${r.reason};只有 global 的 fact/feedback 条目可提升)${ui.reset}\n`);
      return next();
    }
    refreshSystemPrompt(ctx);
    layout.contentWrite(
      r.duplicate
        ? `${ui.dim}(该条目此前已提升为画像 [${r.edgeId}],未重复写入)${ui.reset}\n`
        : `${ui.dim}(已把条目 [${hit.id}] 提升为画像边 [${r.edgeId}],下一轮起常驻 About you;条目本身保留)${ui.reset}\n`,
    );
    return next();
  },
  // ── R8.4 单条详情 ──────────────────────────────────────────────────────
  (ctx) => {
    if (!ctx.line.startsWith('/memory show')) return unhandled();
    const id = ctx.line.slice('/memory show'.length).trim();
    if (!id) {
      layout.contentWrite(`${ui.dim}用法:/memory show <id>(id 见 /memory 概览或 memory_list)${ui.reset}\n`);
      return next();
    }
    // 允许前缀:概览里 id 很长,用户常只记得前几个字符。
    const all = loadAll();
    const hit = all.find((e) => e.id === id) ?? all.find((e) => e.id.startsWith(id));
    if (!hit) {
      layout.contentWrite(`${ui.dim}(找不到记忆 [${id}])${ui.reset}\n`);
      return next();
    }
    layout.contentWrite(renderEntryDetail(hit) + '\n');
    return next();
  },
  // ── G9 字段级改错 ──────────────────────────────────────────────────────
  //
  // 为什么需要它:`memory_update` 是给模型用的整体改写,而「这条的 trigger 写错了」
  // 是用户视角的**单字段**动作。让用户为了改一行 trigger 去重写 summary+body,
  // 等于逼他把正文打一遍——代价高到没人会用,于是写错的 trigger 会永久留着,
  // 而 trigger 直接进前摄倒排索引,错了就是持续的错误命中。
  //
  // 刻意只开放四个字段:summary/body(内容)、trigger/action(条件与动作)。
  // name 会牵动 id(由归一化 name 派生),改它等于换一条记忆;type/scope 会改变
  // 生命周期与可见范围,两者都该走「存新条 + supersede」而不是原地改。
  (ctx) => {
    if (ctx.line !== '/memory edit' && !ctx.line.startsWith('/memory edit ')) return unhandled();
    const rest = ctx.line.slice('/memory edit'.length).trim();
    // value 允许含空格,所以只切前两段,其余整体作为值。
    const m = /^(\S+)\s+(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
    if (!m) {
      layout.contentWrite(
        `${ui.dim}用法:/memory edit <id> <summary|body|trigger|action> <新值>${ui.reset}` +
          `${ui.dim}(清空条件/动作用 --clear)${ui.reset}\n`,
      );
      return next();
    }
    const [, rawId, rawField, rawValue] = m;
    const field = rawField!.toLowerCase();
    const value = (rawValue ?? '').trim();
    const FIELDS = ['summary', 'body', 'trigger', 'action'] as const;
    if (!(FIELDS as readonly string[]).includes(field)) {
      layout.contentWrite(
        `${ui.dim}(不支持的字段 ${field};只能改 ${FIELDS.join(' / ')}。` +
          `name 会牵动 id、type/scope 会改生命周期,请用 memory_save + supersede)${ui.reset}\n`,
      );
      return next();
    }
    const clearing = value === '--clear';
    if (!clearing && !value) {
      layout.contentWrite(`${ui.dim}(缺少新值;清空 trigger/action 用 --clear)${ui.reset}\n`);
      return next();
    }
    // summary 与 body 是必填内容,清空会让条目失去索引行与正文,直接拒绝。
    if (clearing && (field === 'summary' || field === 'body')) {
      layout.contentWrite(`${ui.dim}(${field} 不能清空:它是条目内容本身;要删整条用 /memory forget)${ui.reset}\n`);
      return next();
    }
    // 支持 id 前缀,与 /memory show 同一口径(概览里的 id 很长)。
    const all = loadAll();
    const hit = all.find((e) => e.id === rawId) ?? all.find((e) => e.id.startsWith(rawId!));
    if (!hit) {
      layout.contentWrite(`${ui.dim}(找不到记忆 [${rawId}])${ui.reset}\n`);
      return next();
    }
    const before =
      field === 'summary'
        ? hit.summary
        : field === 'body'
          ? hit.body
          : field === 'trigger'
            ? (hit.trigger ?? '')
            : (hit.action ?? '');
    const r = updateEntry(hit.id, {
      [field]: clearing ? '' : value,
      reason: `user edited ${field} via /memory edit`,
    });
    if (!r.ok) {
      if ('blocked' in r) {
        layout.contentWrite(`${ui.dim}(${memoryWriteBlockedMessage(r.blocked)})${ui.reset}\n`);
      } else {
        layout.contentWrite(`${ui.dim}(条目 ${hit.id} 已不存在,可能刚被删除)${ui.reset}\n`);
      }
      return next();
    }
    appendAudit({
      at: new Date().toISOString(),
      action: 'write',
      detail: `user edited ${field} via /memory edit`,
      ids: [hit.id],
      scope: hit.scope,
    });
    // summary 进启动索引段,trigger 进前摄倒排索引:两者都必须让当前会话立刻生效,
    // 否则用户改完看不到效果,会以为没写进去。
    refreshSystemPrompt(ctx);
    const shownBefore = before.length > 120 ? `${before.slice(0, 120)}…` : before || '(空)';
    const shownAfter = clearing ? '(已清空)' : value.length > 120 ? `${value.slice(0, 120)}…` : value;
    layout.contentWrite(`${ui.accent}${hit.id}${ui.reset}${ui.dim} ${field}${ui.reset}\n`);
    layout.contentWrite(`  ${ui.dim}- ${shownBefore}${ui.reset}\n`);
    layout.contentWrite(`  ${ui.dim}+ ${shownAfter}${ui.reset}\n`);
    return next();
  },
  // ── R16.4 来源链 ────────────────────────────────────────────────────────
  (ctx) => {
    if (!ctx.line.startsWith('/memory audit')) return unhandled();
    const id = ctx.line.slice('/memory audit'.length).trim();
    if (!id) {
      layout.contentWrite(`${ui.dim}用法:/memory audit <id>(条目详情 + 写入/拒绝轨迹)${ui.reset}\n`);
      return next();
    }
    // 允许前缀，同 /memory show：概览里的 id 很长，用户常只记得前几个字符。
    const all = loadAll();
    const hit = all.find((e) => e.id === id) ?? all.find((e) => e.id.startsWith(id));
    if (hit) layout.contentWrite(renderEntryDetail(hit) + '\n');
    else layout.contentWrite(`${ui.dim}(找不到记忆 [${id}]；下面只显示审计轨迹)${ui.reset}\n`);
    layout.contentWrite(renderAuditTrail(hit?.id ?? id, readAudit(300)) + '\n');
    layout.contentWrite(`${ui.dim}(审计文件 .mocode/memory-audit.jsonl · 只记动作与 id，不存正文)${ui.reset}\n`);
    return next();
  },
  // ── R8.3 暂停写入 ──────────────────────────────────────────────────────
  (ctx) => {
    if (ctx.line !== '/memory pause' && !ctx.line.startsWith('/memory pause ')) return unhandled();
    const arg = ctx.line.slice('/memory pause'.length).trim().toLowerCase();
    if (arg && arg !== 'off' && arg !== 'on') {
      layout.contentWrite(`${ui.dim}用法:/memory pause(暂停写入) · /memory pause off(恢复)${ui.reset}\n`);
      return next();
    }
    const pause = arg !== 'off';
    setMemoryWritesPaused(pause);
    appendAudit({
      at: new Date().toISOString(),
      action: pause ? 'pause' : 'resume',
      detail: pause ? '本会话暂停记忆写入' : '本会话恢复记忆写入',
    });
    layout.contentWrite(
      pause
        ? `${ui.dim}(已暂停记忆写入:本轮不会新增/修改任何记忆,反思与情节也停止落盘;` +
            `检索、注入、画像读取照常。退出后自动恢复。用 /memory pause off 手动恢复)${ui.reset}\n`
        : `${ui.dim}(已恢复记忆写入)${ui.reset}\n`,
    );
    return next();
  },
  // ── R8.1 导出 ──────────────────────────────────────────────────────────
  (ctx) => {
    if (ctx.line !== '/memory export' && !ctx.line.startsWith('/memory export ')) return unhandled();
    const target = ctx.line.slice('/memory export'.length).trim() || undefined;
    try {
      const pack = buildPack();
      const p = writePack(pack, target);
      layout.contentWrite(
        `${ui.dim}(已导出 ${pack.entries.length} 条记忆 + ${pack.graph.entities.length} 实体/` +
          `${pack.graph.edges.length} 边 → ${p};schemaVersion ${pack.schemaVersion})${ui.reset}\n`,
      );
    } catch (e) {
      layout.contentWrite(`${ui.dim}(导出失败:${e instanceof Error ? e.message : String(e)})${ui.reset}\n`);
    }
    return next();
  },
  // ── R9.2 导入 ──────────────────────────────────────────────────────────
  (ctx) => {
    if (!ctx.line.startsWith('/memory import')) return unhandled();
    const file = ctx.line.slice('/memory import'.length).trim();
    if (!file) {
      layout.contentWrite(`${ui.dim}用法:/memory import <包路径>(由 /memory export 生成)${ui.reset}\n`);
      return next();
    }
    const r = importPackFile(file);
    if (!r.ok) {
      const why = 'blocked' in r ? memoryWriteBlockedMessage(r.blocked) : r.reason;
      layout.contentWrite(`${ui.dim}(导入失败:${why})${ui.reset}\n`);
      return next();
    }
    refreshSystemPrompt(ctx); // 新条目要进索引,下一轮就该看得见
    layout.contentWrite(
      `${ui.dim}(导入完成:新增 ${r.added} · 更新 ${r.updated} · 跳过 ${r.skipped}(同 id 且更新时刻不更晚);` +
        `图谱 +${r.addedEntities} 实体/+${r.addedEdges} 边)${ui.reset}\n`,
    );
    return next();
  },
  // ── R9.1 冷启动播种 ────────────────────────────────────────────────────
  (ctx) => {
    if (ctx.line !== '/memory seed' && !ctx.line.startsWith('/memory seed ')) return unhandled();
    if (!isMemoryEnabled()) {
      layout.contentWrite(`${ui.dim}(记忆子系统已关闭,/memory seed 无效。用 /memory_switch 打开)${ui.reset}\n`);
      return next();
    }
    const arg = ctx.line.slice('/memory seed'.length).trim();
    // 每次都重新扫:AGENTS.md 可能在上一轮被 /init 改写过,缓存反而制造"列表过期"的怪象。
    const scan = collectSeedCandidates(ctx.banner().cwd);

    // 无参数 = 只看不写。先让用户核对自己写了什么,再决定记哪些。
    if (!arg) {
      if (scan.files.length === 0) {
        layout.contentWrite(
          `${ui.dim}(工作区里没有 AGENTS.md / CLAUDE.md / .mocode/agents-draft.md,无可播种内容)${ui.reset}\n`,
        );
        return next();
      }
      if (scan.candidates.length === 0) {
        layout.contentWrite(
          `${ui.dim}(读了 ${scan.files.join('、')},但没找到「约定」段的 bullet;` +
            `只抽 ## 约定 / ## Conventions 下的条目,或首个二级标题之前的 bullet)${ui.reset}\n`,
        );
        return next();
      }
      layout.contentWrite(
        `${ui.accent}可从已有文档播种 ${scan.candidates.length} 条约定${ui.reset}` +
          `${ui.dim}(来源:${scan.files.join('、')})${ui.reset}\n`,
      );
      for (const [i, c] of scan.candidates.entries()) {
        layout.contentWrite(`  ${ui.accent}${i + 1}${ui.reset}  ${ui.dim}${c.name}${ui.reset}\n`);
        layout.contentWrite(`      ${ui.dim}${c.summary}${ui.reset}\n`);
      }
      if (scan.truncated > 0) {
        layout.contentWrite(`  ${ui.dim}… 另有 ${scan.truncated} 条超出上限未列出${ui.reset}\n`);
      }
      layout.contentWrite(
        `${ui.dim}/memory seed <序号>[,<序号>…] 写入选中的 · /memory seed all 全部写入(${ui.reset}` +
          `${ui.dim}只提议不自动写:这些是项目的约定,不是你的偏好)${ui.reset}\n`,
      );
      return next();
    }

    // 写入:解析 `all` 或逗号分隔的序号。
    const picks: number[] | 'all' = arg === 'all' ? 'all' : parseSeedPicks(arg);
    if (picks !== 'all' && picks.length === 0) {
      layout.contentWrite(`${ui.dim}用法:/memory seed · /memory seed all · /memory seed 1,3,5${ui.reset}\n`);
      return next();
    }
    if (scan.candidates.length === 0) {
      layout.contentWrite(`${ui.dim}(没有可播种的约定;先跑 /memory seed 看列表)${ui.reset}\n`);
      return next();
    }
    if (picks !== 'all') {
      const outOfRange = picks.filter((n) => n > scan.candidates.length);
      if (outOfRange.length > 0) {
        layout.contentWrite(
          `${ui.dim}(序号 ${outOfRange.join(',')} 超出范围:只有 ${scan.candidates.length} 条;先跑 /memory seed 看列表)${ui.reset}\n`,
        );
        return next();
      }
    }

    const r = applySeedCandidates(scan.candidates, picks);
    if (r.saved.length > 0) refreshSystemPrompt(ctx); // 新条目要进索引,下一轮就该看得见
    layout.contentWrite(
      `${ui.dim}(播种完成:新增 ${r.saved.length} · 已存在 ${r.existed.length} · 拒绝 ${r.refused.length})${ui.reset}\n`,
    );
    for (const s of r.saved) layout.contentWrite(`  ${ui.dim}+ [${s.id}] ${s.name}${ui.reset}\n`);
    // 已存在不逐条列:那是「本来就记过了」,安静跳过比刷一屏更有用。
    for (const f of r.refused) {
      layout.contentWrite(`  ${ui.yellow}! ${f.name}${ui.reset}${ui.dim}(命中守卫 ${f.rule},未写入)${ui.reset}\n`);
    }
    return next();
  },
  // ── R2.6 存量锚点回填(只提议不自动写)──────────────────────────────────
  (ctx) => {
    if (ctx.line !== '/memory anchor' && !ctx.line.startsWith('/memory anchor ')) return unhandled();
    if (!isMemoryEnabled()) {
      layout.contentWrite(`${ui.dim}(记忆子系统已关闭,/memory anchor 无效。用 /memory_switch 打开)${ui.reset}\n`);
      return next();
    }
    const arg = ctx.line.slice('/memory anchor'.length).trim();
    const cwd = ctx.banner().cwd;
    // 每次重扫:两次命令之间可能刚改过文件,列表必须反映此刻的磁盘。
    const scan = collectAnchorCandidates(cwd);

    if (!arg) {
      if (scan.candidates.length === 0) {
        layout.contentWrite(
          `${ui.dim}(没有可回填的条目:${scan.alreadyAnchored} 条已有锚点,` +
            `${scan.noPath} 条 body 里没有可解析的工作区路径)${ui.reset}\n`,
        );
        return next();
      }
      layout.contentWrite(
        `${ui.accent}可为 ${scan.candidates.length} 条记忆回填代码锚点${ui.reset}` +
          `${ui.dim}(已有锚点 ${scan.alreadyAnchored} 条已跳过;路径取自条目正文,且此刻文件存在)${ui.reset}\n`,
      );
      for (const c of scan.candidates) {
        layout.contentWrite(`  ${ui.accent}${c.index}${ui.reset}  ${ui.dim}${c.id}${ui.reset}\n`);
        layout.contentWrite(`      ${ui.dim}${c.paths.join('  ')}${ui.reset}\n`);
      }
      if (scan.truncated > 0) {
        layout.contentWrite(`  ${ui.dim}… 另有 ${scan.truncated} 条超出上限未列出${ui.reset}\n`);
      }
      layout.contentWrite(
        `${ui.dim}/memory anchor <序号>[,<序号>…] 写入选中的 · /memory anchor all 全部写入(${ui.reset}` +
          `${ui.dim}锚点写入后,代码一改就会在这些条目上显示 STALE-CODE)${ui.reset}\n`,
      );
      return next();
    }

    // ── R2.7 锚点重定位(文件搬家)─────────────────────────────────────────
    // 独立分支放在序号解析之前:`relocate` 不是序号,落到下面会被当成非法输入打用法。
    if (arg === 'relocate' || arg.startsWith('relocate ')) {
      const sub = arg.slice('relocate'.length).trim();
      const rel = collectRelocationProposals(cwd);
      if (!sub) {
        if (rel.proposals.length === 0) {
          layout.contentWrite(
            `${ui.dim}(没有可重定位的锚点:${rel.weak.length} 条只有同名文件、${rel.ambiguous.length} 条同名多个、` +
              `${rel.unresolved.length} 条连同名文件都没有)${ui.reset}\n`,
          );
          for (const w of rel.weak) {
            layout.contentWrite(
              `  ${ui.dim}${w.id}${ui.reset} ${ui.dim}${w.from} → ${w.candidate}(同名但父目录不符,需人工判断)${ui.reset}\n`,
            );
          }
          return next();
        }
        layout.contentWrite(
          `${ui.accent}可为 ${rel.proposals.length} 个失效锚点重定位${ui.reset}` +
            `${ui.dim}(同名文件唯一且旧父目录名仍在新路径里;扫过 ${rel.files} 个文件${rel.truncated ? ',已达上限' : ''})${ui.reset}\n`,
        );
        for (const p of rel.proposals) {
          layout.contentWrite(`  ${ui.accent}${p.index}${ui.reset}  ${ui.dim}${p.id}${ui.reset}\n`);
          layout.contentWrite(`      ${ui.dim}${p.from} → ${p.to}${p.symbol ? `#${p.symbol}` : ''}${ui.reset}\n`);
        }
        if (rel.weak.length > 0) {
          layout.contentWrite(`  ${ui.dim}另有 ${rel.weak.length} 条只有同名文件、父目录不符,未提议${ui.reset}\n`);
        }
        if (rel.ambiguous.length > 0) {
          layout.contentWrite(`  ${ui.dim}另有 ${rel.ambiguous.length} 条同名文件多个,需人工判断${ui.reset}\n`);
        }
        if (rel.unresolved.length > 0) {
          layout.contentWrite(
            `  ${ui.dim}另有 ${rel.unresolved.length} 条工作区里找不到同名文件(多半是真删了,不是搬家)${ui.reset}\n`,
          );
        }
        layout.contentWrite(
          `${ui.dim}/memory anchor relocate <序号>[,<序号>…] 写入 · all 全部写入${ui.reset}` +
            `${ui.dim}(只换路径;其它锚点与内容一律不动)${ui.reset}\n`,
        );
        return next();
      }
      const relPicks: number[] | 'all' = sub === 'all' ? 'all' : parseSeedPicks(sub);
      if (relPicks !== 'all' && relPicks.length === 0) {
        layout.contentWrite(
          `${ui.dim}用法:/memory anchor relocate · /memory anchor relocate all · /memory anchor relocate 1,2${ui.reset}\n`,
        );
        return next();
      }
      if (rel.proposals.length === 0) {
        layout.contentWrite(`${ui.dim}(没有可重定位的锚点;先跑 /memory anchor relocate 看扫描结果)${ui.reset}\n`);
        return next();
      }
      if (relPicks !== 'all') {
        const bad = relPicks.filter((n) => !rel.proposals.some((p) => p.index === n));
        if (bad.length > 0) {
          layout.contentWrite(
            `${ui.dim}(序号 ${bad.join(',')} 超出范围:只有 ${rel.proposals.length} 条;先跑 /memory anchor relocate 看列表)${ui.reset}\n`,
          );
          return next();
        }
      }
      const rr = applyRelocations(rel.proposals, relPicks, cwd);
      layout.contentWrite(`${ui.dim}(重定位完成:写入 ${rr.saved.length} · 失败 ${rr.failed.length})${ui.reset}\n`);
      for (const s of rr.saved) layout.contentWrite(`  ${ui.dim}+ ${s.id}  ${s.from} → ${s.to}${ui.reset}\n`);
      // 失败必须逐条说清:静默跳过会让人以为锚点已经修好了。
      for (const f of rr.failed) {
        layout.contentWrite(`  ${ui.yellow}! ${f.id}${ui.reset}${ui.dim}(${f.from}:${f.reason};未写入)${ui.reset}\n`);
      }
      return next();
    }

    // ── R2.8 锚点复核(内容已变 / 文件搬家的锚点,核对后重新确认)─────────
    // 与 relocate 分开:relocate 只处理「路径不见了且能找到唯一新位置」,
    // 而这里是「路径还在但内容变了」——判据与动作都不同,混在一个分支里
    // 会让两边都读不懂自己该干什么。
    if (arg === 'review' || arg.startsWith('review ')) {
      const sub = arg.slice('review'.length).trim();
      const queue = listReviewQueue();

      if (!sub) {
        if (queue.length === 0) {
          layout.contentWrite(`${ui.dim}(没有待复核的锚点:当前没有失效锚点)${ui.reset}\n`);
          return next();
        }
        layout.contentWrite(
          `${ui.accent}${queue.length} 条记忆的锚点已失效${ui.reset}` +
            `${ui.dim}(内容已变 → 核对结论是否仍成立;文件丢失 → 确认新位置)${ui.reset}\n`,
        );
        for (const q of queue) {
          const parts: string[] = [];
          if (q.changed > 0) parts.push(`内容已变 ${q.changed}`);
          if (q.missing > 0) parts.push(`文件丢失 ${q.missing}`);
          layout.contentWrite(
            `  ${ui.accent}${q.index}${ui.reset}  ${ui.dim}${q.id}${ui.reset}` +
              `${ui.dim}(${parts.join(' · ')})${ui.reset}\n`,
          );
        }
        layout.contentWrite(
          `${ui.dim}/memory anchor review <序号> 看详情 · ` +
            `/memory anchor review <序号> <锚点序号|all> 确认刷新${ui.reset}\n`,
        );
        return next();
      }

      // 只接受「<条目序号> [锚点序号|all]」两段:多写一段会被 parseSeedPicks 吞掉,
      // 静默忽略用户意图比直接打用法更糟。
      const tokens = sub.split(/\s+/).filter(Boolean);
      const entryPicks = tokens.length > 0 ? parseSeedPicks(tokens[0]!) : [];
      if (entryPicks.length !== 1 || tokens.length > 2) {
        layout.contentWrite(
          `${ui.dim}用法:/memory anchor review · /memory anchor review 3 · ` +
            `/memory anchor review 3 2 · /memory anchor review 3 all${ui.reset}\n`,
        );
        return next();
      }
      const n = entryPicks[0]!;
      const item = queue.find((q) => q.index === n);
      if (!item) {
        layout.contentWrite(
          `${ui.dim}(序号 ${n} 超出范围:只有 ${queue.length} 条;先跑 /memory anchor review 看列表)${ui.reset}\n`,
        );
        return next();
      }

      if (tokens.length === 1) {
        const detail = inspectReviewItem(item.id, item.scope);
        if (!detail) {
          // 列表与详情两次读之间条目被改/删:让用户重扫,而不是拿旧序号硬刷。
          layout.contentWrite(`${ui.dim}(这条记忆刚刚变化了,重新跑 /memory anchor review 看列表)${ui.reset}\n`);
          return next();
        }
        // 记住**这次展示的**令牌:确认时必须拿它去比对,否则「先看后改文件、
        // 再确认」会被当成对当前内容的认可,而那正是 contentHash 令牌要防的事。
        lastReviewShown.set(detail.id, {
          scope: detail.scope,
          tokens: detail.anchors.map((a) => a.token),
          refreshable: detail.anchors.map((a) => a.refreshable),
        });
        layout.contentWrite(`${ui.accent}${detail.name}${ui.reset}${ui.dim}  ${detail.id}${ui.reset}\n`);
        if (detail.summary) layout.contentWrite(`  ${ui.dim}${detail.summary}${ui.reset}\n`);
        for (const a of detail.anchors) {
          const tone = a.status === 'fresh' ? ui.dim : ui.yellow;
          const moved = a.movedTo ? `${ui.dim} → ${a.movedTo}${ui.reset}` : '';
          const why = a.refreshable ? '' : `${ui.dim}(不可刷新)${ui.reset}`;
          layout.contentWrite(
            `  ${ui.accent}${a.index + 1}${ui.reset} ${tone}[${a.status}]${ui.reset} ${a.label}${moved}` +
              `${why}${a.detail ? `${ui.dim} — ${a.detail}${ui.reset}` : ''}\n`,
          );
        }
        layout.contentWrite(
          `${ui.dim}/memory anchor review ${n} <锚点序号|all> 确认刷新` +
            `${ui.reset}${ui.dim}(确认即把「现在的内容」记为锚点,STALE 标记随之消失)${ui.reset}\n`,
        );
        return next();
      }

      // 确认必须建立在**看过详情**之上:没有那次展示就没有可供比对的令牌,
      // 此时写入等于认可一份用户没看过的内容。
      const shown = lastReviewShown.get(item.id);
      if (!shown) {
        layout.contentWrite(
          `${ui.dim}(先看详情再确认:/memory anchor review ${n};刷新会把当前内容记为锚点)${ui.reset}\n`,
        );
        return next();
      }

      // 展示用 1-based,内部下标 0-based(与 inspectReviewItem().anchors[].index 一致)。
      const picks = tokens[1] === 'all' ? [] : parseSeedPicks(tokens[1]!);
      if (tokens[1] !== 'all' && picks.length === 0) {
        layout.contentWrite(
          `${ui.dim}用法:/memory anchor review ${n} <锚点序号>[,<序号>…] 或 /memory anchor review ${n} all${ui.reset}\n`,
        );
        return next();
      }
      const targets =
        tokens[1] === 'all' ? shown.refreshable.flatMap((ok, i) => (ok ? [i] : [])) : picks.map((p) => p - 1);
      if (targets.length === 0) {
        layout.contentWrite(`${ui.dim}(这条没有可刷新的锚点;看 /memory anchor review ${n} 的详情)${ui.reset}\n`);
        return next();
      }

      let refreshed = 0;
      for (const idx of targets) {
        if (!shown.refreshable[idx]) {
          layout.contentWrite(
            `  ${ui.yellow}! 锚点 ${idx + 1}${ui.reset}${ui.dim}(不可刷新:无替代锚点或文件已删;未写入)${ui.reset}\n`,
          );
          continue;
        }
        const r = applyReviewPick(item.id, shown.scope, idx, shown.tokens[idx]);
        if (r.ok) {
          refreshed += 1;
          layout.contentWrite(`  ${ui.dim}+ ${r.label}${r.movedTo ? ` → ${r.movedTo}` : ''}${ui.reset}\n`);
          continue;
        }
        // 失败逐条说清:静默跳过会让人以为锚点已经核对过了。
        const why =
          r.reason === 'review-changed'
            ? '看详情之后条目或文件又被改过,请重新看一遍详情'
            : r.reason === 'blocked'
              ? '记忆写入已暂停(/memory pause 或 MEMORY_ENABLED=false)'
              : r.reason === 'not-found'
                ? '条目已不存在'
                : '这个锚点没有可写入的替代(文件已删且找不到新位置)';
        layout.contentWrite(`  ${ui.yellow}! 锚点 ${idx + 1}${ui.reset}${ui.dim}(${why};未写入)${ui.reset}\n`);
      }
      // 一次确认之后令牌即作废:锚点已重算,再拿旧令牌比对必然失败,
      // 而「再确认一次」本身就该先重新看一遍。
      lastReviewShown.delete(item.id);
      layout.contentWrite(`${ui.dim}(复核完成:刷新 ${refreshed} · 未写入 ${targets.length - refreshed})${ui.reset}\n`);
      return next();
    }

    const picks: number[] | 'all' = arg === 'all' ? 'all' : parseSeedPicks(arg);
    if (picks !== 'all' && picks.length === 0) {
      layout.contentWrite(
        `${ui.dim}用法:/memory anchor · /memory anchor all · /memory anchor 1,3,5 · /memory anchor relocate${ui.reset}\n`,
      );
      return next();
    }
    if (scan.candidates.length === 0) {
      layout.contentWrite(`${ui.dim}(没有可回填的条目;先跑 /memory anchor 看列表)${ui.reset}\n`);
      return next();
    }
    if (picks !== 'all') {
      const outOfRange = picks.filter((n) => !scan.candidates.some((c) => c.index === n));
      if (outOfRange.length > 0) {
        layout.contentWrite(
          `${ui.dim}(序号 ${outOfRange.join(',')} 超出范围:只有 ${scan.candidates.length} 条;先跑 /memory anchor 看列表)${ui.reset}\n`,
        );
        return next();
      }
    }

    const r = applyAnchorCandidates(scan.candidates, picks, cwd);
    layout.contentWrite(
      `${ui.dim}(回填完成:写入 ${r.saved.length} · 条目已消失 ${r.missing.length} · 路径已失效 ${r.lost.length})${ui.reset}\n`,
    );
    for (const s of r.saved) {
      layout.contentWrite(`  ${ui.dim}+ ${s.id}  ${s.paths.join('  ')}${ui.reset}\n`);
    }
    // 路径在两次扫描之间消失:必须说出来,否则用户以为"选中的都写好了"。
    for (const l of r.lost) {
      layout.contentWrite(
        `  ${ui.yellow}! ${l.id}${ui.reset}${ui.dim}(正文提到的路径已不存在:${l.paths.join(', ')};未写入)${ui.reset}\n`,
      );
    }
    return next();
  },
  // ── R8.2 批量遗忘 ──────────────────────────────────────────────────────
  (ctx) => {
    if (!ctx.line.startsWith('/memory forget')) return unhandled();
    const rest = ctx.line.slice('/memory forget'.length).trim();
    const parsed = parseForgetArgs(rest);
    if (!parsed) {
      layout.contentWrite(`${ui.dim}${FORGET_USAGE}${ui.reset}\n`);
      return next();
    }
    if (!parsed.all && !parsed.match && !parsed.since) {
      layout.contentWrite(`${ui.dim}${FORGET_USAGE}${ui.reset}\n`);
      return next();
    }
    const r = purgeEntries(parsed);
    if ('blocked' in r) {
      layout.contentWrite(`${ui.dim}(${memoryWriteBlockedMessage(r.blocked)})${ui.reset}\n`);
      return next();
    }
    if (r.ids.length === 0) {
      layout.contentWrite(`${ui.dim}(没有匹配的条目${r.pinned ? `;${r.pinned} 条 pinned 已跳过` : ''})${ui.reset}\n`);
      return next();
    }
    const label = r.dryRun ? '将删除' : '已删除';
    layout.contentWrite(
      `${ui.dim}${label} ${r.ids.length} 条${r.pinned ? `(pinned 跳过 ${r.pinned} 条)` : ''}:${ui.reset}\n`,
    );
    for (const id of r.ids.slice(0, 20)) layout.contentWrite(`  ${ui.dim}${id}${ui.reset}\n`);
    if (r.ids.length > 20) layout.contentWrite(`  ${ui.dim}… 其余 ${r.ids.length - 20} 条${ui.reset}\n`);
    if (r.dryRun) {
      layout.contentWrite(`${ui.dim}(这是预览;去掉 --dry-run 才会真删。删除不可撤销)${ui.reset}\n`);
    } else {
      refreshSystemPrompt(ctx);
      layout.contentWrite(
        `${ui.dim}(audit 已记录到 .mocode/memory-audit.jsonl。注意:知识图谱里由这些条目派生的边不会自动清理,` +
          `需要时用 /memory drop <edge-id>)${ui.reset}\n`,
      );
    }
    return next();
  },
];
