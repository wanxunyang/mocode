import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const skip = new Set([
  'node_modules',
  '.git',
  '.mocode',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  '.turbo',
  '.idea',
]);

export function within(root: string, file: string) {
  const rel = relative(root, file);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

async function git(root: string, args: string[]) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  return (
    await exec(
      'git',
      ['--no-pager', '--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', ...args],
      {
        cwd: root,
        timeout: 10000,
        windowsHide: true,
        env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' },
      },
    )
  ).stdout;
}

/** Only inspect repository metadata. Never run status/diff or follow directory symlinks. */
export async function discoverReviewRepos(
  workspace: string,
): Promise<Array<{ id: string; name: string; root: string }>> {
  const base = await realpath(workspace);
  const roots = new Set<string>();
  async function add(dir: string) {
    if (!within(base, dir) || roots.has(dir)) return;
    try {
      const marker = await lstat(join(dir, '.git'));
      if (!marker.isDirectory() && !marker.isFile()) return;
      const root = await realpath(dir);
      if (!within(base, root) || roots.has(root)) return;
      const top = (await git(root, ['rev-parse', '--show-toplevel'])).trimEnd();
      if (relative(root, resolve(top))) return;
      const gitdir = await realpath((await git(root, ['rev-parse', '--absolute-git-dir'])).trimEnd());
      if (!within(base, gitdir) && root !== base) return;
      roots.add(root);
    } catch {
      /* inaccessible or uninitialized repository */
    }
  }
  const queue = [{ dir: base, depth: 0 }];
  for (const { dir, depth } of queue) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    if (entries.some((entry) => entry.name === '.git')) await add(dir);
    if (depth < 5)
      for (const entry of entries) {
        if (entry.isDirectory() && !skip.has(entry.name)) queue.push({ dir: join(dir, entry.name), depth: depth + 1 });
      }
  }
  // Include registered in-workspace trees even if they sit in ignored deployment directories.
  for (const root of [...roots]) {
    const list = await git(root, ['worktree', 'list', '--porcelain', '-z']).catch(() => '');
    for (const field of list.split('\0')) if (field.startsWith('worktree ')) await add(resolve(field.slice(9)));
  }
  return [...roots]
    .sort()
    .map((root) => ({
      root,
      name: relative(base, root).split(sep).join('/') || basename(root),
      id: createHash('sha256').update(root).digest('hex').slice(0, 16),
    }));
}
