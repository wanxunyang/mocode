export interface ChangeSnapshotFile {
  path: string;
  added: number;
  removed: number;
  untracked: boolean;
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
    return [{
      path: item.path,
      added: typeof item.added === 'number' && Number.isFinite(item.added) ? item.added : 0,
      removed: typeof item.removed === 'number' && Number.isFinite(item.removed) ? item.removed : 0,
      untracked: item.untracked === true,
    }];
  });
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
  const paths = new Set(source.flatMap((file) => typeof file === 'string' && file
    ? [file.replaceAll('\\', '/')] : []));
  const files = [...paths].map((path) => ({ path, added: 0, removed: 0, untracked: false }));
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
  // 主进程这份已过 filterIgnoredPaths + 行数统计，是最终真相：整体替换而不按 path 合并。
  // 合并会留下清单里本次没出现的路径（初版曾用 changedFiles 建快照，日志就此赖住）。
  snapshot.files = files.map((file) => ({ ...file, path: file.path.replaceAll('\\', '/') }));
  return snapshot;
}
