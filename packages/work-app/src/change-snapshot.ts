export interface ChangeSnapshotFile {
  path: string;
  added: number;
  removed: number;
  untracked: boolean;
  /** 这一轮该文件的 unified diff（host 轮末从回滚快照算出）。缺失 = 没有这一轮的 diff 记录。 */
  diff?: string;
  diffTruncated?: boolean;
}

export interface ChangeSnapshot {
  kind: 'changes';
  snapshotId?: string;
  files: ChangeSnapshotFile[];
}

export function changeFilesFrom(raw: unknown): ChangeSnapshotFile[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    if (!item || typeof item !== 'object' || typeof item.path !== 'string' || !item.path) return [];
    const extra: Partial<ChangeSnapshotFile> = {};
    if (typeof item.diff === 'string') extra.diff = item.diff;
    if (item.diffTruncated === true) extra.diffTruncated = true;
    return [{
      path: item.path,
      added: typeof item.added === 'number' && Number.isFinite(item.added) ? item.added : 0,
      removed: typeof item.removed === 'number' && Number.isFinite(item.removed) ? item.removed : 0,
      untracked: item.untracked === true,
      ...extra,
    }];
  });
}

/** run_completed 的 editedFileDiffs → path → 本轮 diff。路径统一成正斜杠。 */
export function changeDiffsFrom(raw: unknown): Map<string, { diff: string; diffTruncated?: boolean }> {
  const result = new Map<string, { diff: string; diffTruncated?: boolean }>();
  if (!Array.isArray(raw)) return result;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as { path?: unknown; diff?: unknown; truncated?: unknown };
    if (typeof entry.path !== 'string' || !entry.path || typeof entry.diff !== 'string') continue;
    result.set(entry.path.replaceAll('\\', '/'), {
      diff: entry.diff,
      ...(entry.truncated === true ? { diffTruncated: true } : {}),
    });
  }
  return result;
}

/**
 * 轮末先记录文件归属，异步行数统计只更新这一个快照。
 *
 * 清单只取 `editedFiles`（write_file/edit_file 这类显式编辑）。`changedFiles` 是工作区差量，
 * 里面混着 run_command 的副产物（dev server 的 logs/dev/*.log、写进 .mocode/tmp 的临时脚本），
 * 列出来既不是「本轮改了什么」，点开也常常是空白 diff。只有老 host 没这个字段时才退回差量。
 */
export function completedChangeSnapshot(payload: Record<string, unknown>): ChangeSnapshot | undefined {
  const { changeSnapshotId, changedFiles } = payload;
  if (typeof changeSnapshotId !== 'string' || !changeSnapshotId) return;
  const source = Array.isArray(payload.editedFiles) ? payload.editedFiles : changedFiles;
  if (!Array.isArray(source)) return;
  const diffs = changeDiffsFrom(payload.editedFileDiffs);
  const paths = new Set(source.flatMap((file) => typeof file === 'string' && file
    ? [file.replaceAll('\\', '/')] : []));
  const files = [...paths].map((path) => {
    const entry = diffs.get(path);
    // 只数正文，跳过 --- / +++ 文件头；截断的快照不能用局部行数冒充总数。
    const rows = entry && !entry.diffTruncated ? entry.diff.split('\n').slice(2) : [];
    return {
      path,
      added: rows.filter(line => line.startsWith('+')).length,
      removed: rows.filter(line => line.startsWith('-')).length,
      untracked: entry?.diff.startsWith('--- /dev/null\n') ?? false,
      ...(entry ? { diff: entry.diff } : {}),
      ...(entry?.diffTruncated ? { diffTruncated: true } : {}),
    };
  });
  // 有字段但没有文件 = 这一轮没显式编辑：不出改动卡（不能拿差量兜底，否则日志又回来了）。
  if (files.length) return { kind: 'changes', snapshotId: changeSnapshotId, files };
  return undefined;
}

export function updateChangeSnapshot(
  items: ReadonlyArray<{ kind: string } | ChangeSnapshot>,
  id: string,
  files: ChangeSnapshotFile[],
): ChangeSnapshot | undefined {
  const snapshot = items.find((item): item is ChangeSnapshot =>
    item.kind === 'changes' && 'snapshotId' in item && item.snapshotId === id);
  if (!snapshot || !files.length) return;
  // 异步过滤只能缩小本轮清单，不能引入其他文件或用 HEAD 统计覆盖本轮 diff。
  const previous = new Map(snapshot.files.map(file => [file.path, file]));
  const filtered: ChangeSnapshotFile[] = [];
  for (const file of files) {
    const path = file.path.replaceAll('\\', '/');
    const prev = previous.get(path);
    if (!prev) continue;
    filtered.push(prev.diff !== undefined ? prev : { ...file, path });
  }
  if (!filtered.length) return;
  snapshot.files = filtered;
  return snapshot;
}
