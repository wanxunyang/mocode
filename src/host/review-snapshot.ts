import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { unifiedFileDiff } from '../changeset/unified-diff.js';
import { reviewBaseline, type ReviewOwnerKey } from '../changeset/review-baseline.js';
import { reviewGitEnv } from '../config/runtime-env.js';
import { within } from './review-repos.js';

const MAX_BYTES = 96 * 1024 * 1024;
const MAX_FILES = 12000;
const MAX_DIFF = 120000;
const MAX_RESULT = 16000;
type Entry = { mode: string; id: string; skipWorktree: boolean };
type Source = { mode: string; bytes: Buffer };

function checkPath(path: string) {
  if (
    !path ||
    /[\\:\x00-\x1f]/.test(path) ||
    path.split('/').some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')
  ) {
    throw new Error(`Unsupported review path: ${path}`);
  }
}

function records(data: Buffer) {
  return new TextDecoder('utf8', { fatal: true }).decode(data).split('\0').filter(Boolean);
}

function entries(data: Buffer, staged = false) {
  const result = new Map<string, Entry>();
  const rows = records(data);
  // --debug emits metadata AFTER each NUL. CE_INTENT_TO_ADD and a staged
  // empty file have the same blob ID, so inspect the index flags themselves.
  if (staged) {
    for (let i = 1; i < rows.length; i++) {
      const meta = /^(?: {2}[^\n]*\n){4} {2}size: \d+\s+flags: ([0-9a-f]+)\r?\n/.exec(rows[i]);
      if (!meta) throw new Error('Unsupported Git index metadata');
      if (parseInt(meta[1], 16) & 0x20000000) rows[i - 1] = '';
      rows[i] = rows[i].slice(meta[0].length);
    }
  }
  for (const row of rows) {
    if (!row) continue;
    const parts = /^(?:([HS]) )?(\d+) (?:blob |commit )?([0-9a-f]{40,64})(?: 0)?\t(.+)$/.exec(row);
    if (!parts) throw new Error('Resolve Git conflicts or unsupported entries before review');
    const [, tag, mode, id, path] = parts;
    checkPath(path);
    result.set(path, { mode, id, skipWorktree: tag === 'S' });
  }
  if (result.size > MAX_FILES) throw new Error('Too many files for review');
  return result;
}

// Only object IDs parsed from Git are ever submitted to cat-file. No attributes,
// filters, textconv or external diff drivers participate in building the snapshot.
function decodeBlobs(data: Buffer, ids: string[]) {
  let pos = 0;
  const blobs = new Map<string, Buffer>();
  for (const id of ids) {
    const end = data.indexOf(10, pos);
    const header = data.toString('ascii', pos, end).split(' ');
    const size = Number(header[2]);
    if (header[0] !== id || header[1] !== 'blob' || !Number.isSafeInteger(size) || data[end + 1 + size] !== 10) {
      throw new Error('Missing or invalid review blob');
    }
    blobs.set(id, data.subarray(end + 1, end + 1 + size));
    pos = end + 2 + size;
  }
  return blobs;
}

async function workingFile(root: string, path: string, mode: string | undefined, reserve: (n: number) => void) {
  let full = root;
  try {
    for (const part of path.split('/')) {
      full = join(full, part);
      if ((await lstat(full)).isSymbolicLink()) throw new Error(`Review refuses symlink: ${path}`);
    }
    const info = await lstat(full);
    if (info.isDirectory()) return;
    if (
      !info.isFile() ||
      relative(root, await realpath(full))
        .split('\\')
        .join('/') !== path
    ) {
      throw new Error(`Unsupported review file: ${path}`);
    }
    reserve(info.size);
    const file = await open(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const actual = await file.stat();
      if (actual.ino !== info.ino || actual.dev !== info.dev || actual.size !== info.size)
        throw new Error(`File changed: ${path}`);
      const bytes = Buffer.alloc(info.size);
      let n = 0;
      while (n < bytes.length) {
        const read = await file.read(bytes, n, bytes.length - n, n);
        if (!read.bytesRead) throw new Error(`File changed: ${path}`);
        n += read.bytesRead;
      }
      return { mode: mode ?? (info.mode & 0o100 ? '100755' : '100644'), bytes };
    } finally {
      await file.close();
    }
  } catch (e) {
    if (!['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
  }
}

function text(bytes: Buffer) {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes).replace(/\r\n/g, '\n');
  } catch {
    return null;
  }
}

function endings(bytes: Buffer) {
  let crlf = 0,
    lf = 0;
  for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, i + 1)) {
    if (bytes[i - 1] === 13) crlf++;
    else lf++;
  }
  return crlf && lf ? `mixed (${lf} LF, ${crlf} CRLF)` : crlf ? 'CRLF' : 'LF';
}

// Split distant edits at matching runs instead of marking every intervening line as changed.
function reviewPatch(path: string, before: string | null, after: string | null) {
  if (!before || !after) return unifiedFileDiff(path, before, after);
  const a = before.split('\n'),
    b = after.split('\n');
  const anchors = new Map<string, number>();
  for (let j = 0; j < b.length; j++) anchors.set(b[j], anchors.has(b[j]) ? -1 : j);
  let startA = 0,
    startB = 0;
  const hunks: string[] = [];
  function flush(endA: number, endB: number) {
    const patch = unifiedFileDiff(path, a.slice(startA, endA).join('\n'), b.slice(startB, endB).join('\n'));
    if (patch)
      hunks.push(
        patch
          .split('\n')
          .slice(2)
          .join('\n')
          .replace(
            /^@@ -(\d+),(\d+) \+(\d+),/,
            (_, oldLine, count, newLine) => `@@ -${startA + Number(oldLine)},${count} +${startB + Number(newLine)},`,
          ),
      );
    startA = endA;
    startB = endB;
  }
  for (let i = 4; i + 4 < a.length; i++) {
    const j = anchors.get(a[i]);
    if (j === undefined || j < startB + 4 || i < startA + 4 || j + 4 >= b.length) continue;
    if (a.slice(i - 4, i + 5).every((line, k) => line === b[j - 4 + k])) flush(i, j);
  }
  flush(a.length, b.length);
  return hunks.length ? `--- a/${path}\n+++ b/${path}\n${hunks.join('\n')}` : '';
}

function tools(snapshot: Map<string, Source>, signal?: AbortSignal) {
  return async (name: string, args: Record<string, unknown>) => {
    signal?.throwIfAborted();
    if (name === 'read_file') {
      const source = typeof args.path === 'string' && snapshot.get(args.path);
      if (!source) throw new Error('Path not in review snapshot');
      const { offset = 1, limit = 120 } = args;
      if (
        typeof offset !== 'number' ||
        !Number.isSafeInteger(offset) ||
        offset < 1 ||
        typeof limit !== 'number' ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 500
      )
        throw new Error('Invalid line range (limit 1..500)');
      const value = text(source.bytes);
      if (value === null) throw new Error('Binary file');
      return value
        .split('\n')
        .slice(offset - 1, offset - 1 + limit)
        .map((line, i) => `${i + offset}: ${line}`)
        .join('\n')
        .slice(0, MAX_RESULT);
    }
    if (name !== 'list_files' && name !== 'search_text') throw new Error('Tool not permitted in review');
    const query = args.query ?? '';
    if (typeof query !== 'string' || query.length > 256 || (!query && name === 'search_text'))
      throw new Error('Invalid query');
    let result = '';
    for (const [path, source] of snapshot) {
      if (name === 'list_files') {
        if (path.includes(query)) result += `${path}\n`;
      } else {
        const value = text(source.bytes);
        if (!value?.includes(query)) continue;
        let n = 0;
        for (const line of value.split('\n')) {
          n++;
          if (line.includes(query)) result += `${path}:${n}: ${line.slice(0, 500)}\n`;
          if (result.length > MAX_RESULT) break;
        }
      }
      if (result.length > MAX_RESULT) return result.slice(0, MAX_RESULT) + '\n[truncated]';
    }
    return result;
  };
}

export async function reviewSnapshot(
  selection: string | string[],
  scope: 'all' | 'staged' | 'task',
  signal?: AbortSignal,
) {
  const roots = typeof selection === 'string' ? [selection] : selection;
  if (!roots.length || roots.length > 20 || new Set(roots).size !== roots.length)
    throw new Error('Invalid review repositories');
  if (scope === 'task') {
    const owner = (await import('./background-review.js')).reviewOwner();
    if (!owner) throw new Error('Task review requires an active user task');
    return taskSnapshot(roots, owner, signal);
  }
  const combined = new Map<string, Source>();
  const files: string[] = [];
  const digest = createHash('sha256').update(JSON.stringify(roots));
  let diff = '',
    bytes = 0;
  for (const [index, root] of roots.entries()) {
    signal?.throwIfAborted();
    const prefix = roots.length > 1 ? `@${index + 1}/` : '';
    const part = await repositorySnapshot(root, scope, prefix, signal);
    for (const [path, source] of part.snapshot) {
      bytes += source.bytes.length;
      if (bytes > MAX_BYTES || combined.size >= MAX_FILES) throw new Error('Review selection exceeds snapshot limits');
      combined.set(prefix + path, source);
    }
    files.push(...part.files);
    diff += part.diff;
    if (diff.length > MAX_DIFF) throw new Error('Review diff exceeds 120000 characters');
    digest.update(part.fingerprint);
  }
  return { files, diff, fingerprint: digest.digest('hex'), tool: tools(combined, signal) };
}

async function repositorySnapshot(root: string, scope: 'all' | 'staged', prefix: string, signal?: AbortSignal) {
  if (scope !== 'all' && scope !== 'staged') throw new Error('Invalid review scope');
  root = await realpath(root);
  const git = (args: string[], input?: string) =>
    new Promise<Buffer>((resolve, reject) => {
      const child = execFile(
        'git',
        ['--no-pager', '--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', ...args],
        {
          cwd: root,
          windowsHide: true,
          encoding: 'buffer',
          signal,
          timeout: 30000,
          maxBuffer: MAX_BYTES,
          env: reviewGitEnv(),
        },
        (error, data) => (error ? reject(error) : resolve(data)),
      );
      child.stdin?.on('error', reject).end(input);
    });
  const [rev, indexData, others, trustFileMode] = await Promise.all([
    git(['rev-parse', '--verify', '--quiet', 'HEAD']).catch((e) => {
      if (e.code === 1) return Buffer.alloc(0);
      throw e;
    }),
    git(['ls-files', '--stage', '-t', '-z', ...(scope === 'staged' ? ['--debug'] : [])]),
    scope === 'all' ? git(['ls-files', '--others', '--exclude-standard', '-z']) : Buffer.alloc(0),
    scope === 'all' && process.platform !== 'win32'
      ? git(['config', '--bool', '--default', 'true', 'core.filemode']).then(
          (value) => value.toString().trim() === 'true',
        )
      : false,
  ]);
  const head = rev.toString().trim();
  const base = entries(head ? await git(['ls-tree', '-rz', head]) : Buffer.alloc(0));
  const index = entries(indexData, scope === 'staged');
  // ls-files emits an untracked nested repository as a directory, not a file.
  const paths = new Set([...index.keys(), ...records(others).filter((path) => !path.endsWith('/'))]);
  if (paths.size > MAX_FILES) throw new Error('Too many files for review');
  const snapshot = new Map<string, Source>();
  const ids = new Set<string>();
  let size = 0;
  const reserve = (n: number) => {
    size += n;
    if (size > MAX_BYTES || n > 32 * 1024 * 1024) throw new Error('Review snapshot exceeds size limit');
  };
  for (const [path, entry] of base) {
    if (entry.mode.startsWith('100')) {
      if (scope === 'all' || index.get(path)?.id !== entry.id) ids.add(entry.id);
    } else if (index.get(path)?.id !== entry.id || index.get(path)?.mode !== entry.mode) {
      throw new Error(`Unsupported symlink/submodule change: ${path}`);
    } else if (scope === 'all' && entry.mode === '120000') ids.add(entry.id);
  }
  for (const [path, entry] of index) {
    if (entry.mode.startsWith('100')) {
      if (scope === 'staged' || entry.skipWorktree) ids.add(entry.id);
    } else if (base.get(path)?.id !== entry.id || base.get(path)?.mode !== entry.mode) {
      throw new Error(`Unsupported symlink/submodule change: ${path}`);
    }
  }
  const blobs = decodeBlobs(
    ids.size ? await git(['cat-file', '--batch'], [...ids].join('\n') + '\n') : Buffer.alloc(0),
    [...ids],
  );
  const linkFiles =
    scope === 'all' &&
    [...index.values()].some((e) => e.mode === '120000') &&
    (await git(['config', '--bool', '--default', 'true', 'core.symlinks'])).toString().trim() === 'false';
  async function unchangedSpecial(path: string, entry: Entry) {
    const parts = path.split('/');
    let full = root;
    try {
      for (const part of parts.slice(0, -1)) {
        full = join(full, part);
        if (!(await lstat(full)).isDirectory()) return false;
      }
      full = join(full, parts.at(-1)!);
      const info = await lstat(full);
      if (entry.mode === '120000') {
        const bytes = info.isSymbolicLink()
          ? await readlink(full, { encoding: 'buffer' })
          : linkFiles && info.isFile()
            ? (await workingFile(root, path, entry.mode, reserve))?.bytes
            : undefined;
        return bytes?.equals(blobs.get(entry.id)!);
      }
      if (entry.mode !== '160000' || !info.isDirectory()) return false;
      // A gitlink records the nested HEAD only. Never run status or inspect its file contents.
      const children = await readdir(full);
      if (!children.length) return true; // uninitialized submodule
      if (!children.includes('.git') || (await lstat(join(full, '.git'))).isSymbolicLink()) return false;
      return (await git(['-C', full, 'rev-parse', '--verify', 'HEAD'])).toString().trim() === entry.id;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return entry.skipWorktree;
      throw error;
    }
  }
  const queue = [...paths].sort().values();
  await Promise.all(
    Array.from({ length: 12 }, async () => {
      for (const path of queue) {
        signal?.throwIfAborted();
        checkPath(path);
        const entry = index.get(path);
        if (entry && !entry.mode.startsWith('100')) {
          if (scope === 'all' && !(await unchangedSpecial(path, entry)))
            throw new Error(`Unsupported symlink/submodule change: ${path}`);
          continue;
        }
        if (scope === 'all') {
          const file = await workingFile(root, path, trustFileMode ? undefined : (entry?.mode ?? '100644'), reserve);
          if (file) {
            snapshot.set(path, file);
            continue;
          }
          // Only absent skip-worktree paths fall back to the index; other absences are deletions.
          if (!entry?.skipWorktree) continue;
        }
        if (entry) {
          const bytes = blobs.get(entry.id)!;
          reserve(bytes.length);
          snapshot.set(path, { mode: entry.mode, bytes });
        }
      }
    }),
  );
  const digest = createHash('sha256').update(`${head}:${scope}`);
  const files: string[] = [];
  let diff = '';
  for (const path of [...new Set([...base.keys(), ...snapshot.keys()])].sort()) {
    signal?.throwIfAborted();
    const old = base.get(path);
    const current = snapshot.get(path);
    if (old && !old.mode.startsWith('100')) continue;
    if (current) digest.update(`${path}\0${current.mode}:${current.bytes.length}:`).update(current.bytes);
    const before = old && blobs.get(old.id);
    const sameBytes = before && current && before.equals(current.bytes);
    if (sameBytes && old?.mode === current.mode) continue;
    const a = before ? text(before) : null;
    const b = current ? text(current.bytes) : null;
    const binary = (before && a === null) || (current && b === null);
    // The index contains exact commit bytes, unlike a worktree with automatic EOL conversion.
    const eolOnly = scope === 'staged' && !sameBytes && a !== null && a === b;
    if (!eolOnly && !binary && a === b && old?.mode === current?.mode) continue;
    const qualified = prefix + path;
    files.push(qualified);
    diff += `diff --git a/${qualified} b/${qualified}\n`;
    if (old?.mode !== current?.mode)
      diff += !old
        ? `new file mode ${current?.mode}\n`
        : !current
          ? `deleted file mode ${old.mode}\n`
          : `old mode ${old.mode}\nnew mode ${current.mode}\n`;
    if (eolOnly && before && current)
      diff += `Line endings: ${endings(before)} -> ${endings(current.bytes)} (positions changed)\n`;
    else if (binary) diff += 'Binary files differ\n';
    else {
      if ((a?.length ?? 0) + (b?.length ?? 0) > 3_000_000)
        throw new Error(`Changed file too large for review: ${path}`);
      let patch = reviewPatch(qualified, a, b);
      if (!old) patch = patch.replace(/^--- [^\n]+/, '--- /dev/null');
      if (!current) patch = patch.replace(/^\+\+\+ [^\n]+/m, '+++ /dev/null');
      diff += patch + '\n';
    }
    if (diff.length > MAX_DIFF) throw new Error('Review diff exceeds 120000 characters');
  }
  return { files, diff, fingerprint: digest.digest('hex'), snapshot };
}

/** No fallback to the worktree diff: only expose files in the verified ChangeSet chain. */
export async function taskSnapshot(roots: string[], owner: ReviewOwnerKey, signal?: AbortSignal) {
  const workspace = await realpath(owner.workspace);
  const selected = await Promise.all(roots.map((root) => realpath(root)));
  if (selected.some((root) => !within(workspace, root))) throw new Error('Invalid task repository');
  const changes = reviewBaseline(owner);
  const snapshot = new Map<string, Source>();
  const files: string[] = [];
  let diff = '';
  const digest = createHash('sha256').update(JSON.stringify(['task', owner.sessionId, owner.turnId, selected]));
  for (const [file, { before, after }] of changes.sort(([a], [b]) => a.localeCompare(b))) {
    signal?.throwIfAborted();
    const index = selected.findIndex(
      (root) =>
        within(root, file) && !selected.some((other) => other !== root && within(root, other) && within(other, file)),
    );
    if (index === -1) continue;
    const root = selected[index];
    const path = relative(root, file).replaceAll('\\', '/');
    checkPath(path);
    let dir = root;
    let nested = false;
    for (const part of path.split('/').slice(0, -1)) {
      dir = join(dir, part);
      try {
        if (!(await lstat(dir)).isDirectory()) throw new Error('Unsupported task review directory');
        await lstat(join(dir, '.git'));
        nested = true;
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    if (nested) continue;
    const current = await workingFile(root, path, undefined, (n) => {
      if (n !== after?.length) throw new Error(`Task version changed: ${path}`);
    });
    if (after ? !current?.bytes.equals(after) : current) throw new Error(`Task version changed: ${path}`);
    const name = selected.length > 1 ? `@${index + 1}/${path}` : path;
    const a = before && text(before),
      b = after && text(after);
    if ((before && a === null) || (after && b === null)) throw new Error(`Unsupported task binary: ${path}`);
    if ((a?.length ?? 0) + (b?.length ?? 0) > 3_000_000) throw new Error(`Changed file too large for review: ${path}`);
    if (current) snapshot.set(name, current);
    files.push(name);
    digest
      .update(JSON.stringify([name, before?.length, after?.length]))
      .update(before ?? '')
      .update(after ?? '');
    diff += `diff --git a/${name} b/${name}\n`;
    if (before && after && a === b)
      diff += `Line endings: ${endings(before)} -> ${endings(after)} (positions changed)\n`;
    else diff += reviewPatch(name, a, b) + '\n';
    if (diff.length > MAX_DIFF || files.length > MAX_FILES) throw new Error('Task review exceeds limits');
  }
  if (!files.length) throw new Error('No verified task changes in selected repositories');
  return { files, diff, fingerprint: digest.digest('hex'), tool: tools(snapshot, signal) };
}
