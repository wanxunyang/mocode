import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { SEGMENT_FILE_RE } from '../session/compact-archive.js';
import { hashTraceValue } from '../session/trace-sanitize.js';

// 不使用 SessionStore.load：它会解包归档并写回工作区。
const unzip = promisify(gunzip);
const idPattern = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,159}$/;
const limit = 64 * 1024 * 1024;
type Line = { role: string; text: string; matched?: boolean };
type Hit = Line & { session: string; ref: string; at: string };
type Source = { session: string; file: string; kind: 'live' | 'legacy' | 'gzip' };

async function files(dir: string) {
  try {
    if (!(await lstat(dir)).isDirectory()) throw new Error('Not a session directory');
    return await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

async function catalog() {
  const root = path.join(await realpath(process.cwd()), '.mocode', 'sessions');
  const sources = new Map<string, Source>();
  if ((await realpath(root).catch(() => '')) !== root) {
    await lstat(root);
    throw new Error('Invalid session root');
  }
  const archive = path.join(root, 'archive');
  for (const entry of await files(archive)) {
    const session = entry.name.slice(0, -8);
    if (entry.isFile() && entry.name.endsWith('.json.gz') && idPattern.test(session))
      sources.set(session, { session, file: path.join(archive, entry.name), kind: 'gzip' });
  }
  const entries = await files(root);
  for (const entry of entries) {
    const session = entry.name.slice(0, -5);
    if (entry.isFile() && entry.name.endsWith('.json') && idPattern.test(session))
      sources.set(session, { session, file: path.join(root, entry.name), kind: 'legacy' });
  }
  for (const entry of entries) {
    const session = entry.name;
    if (entry.isDirectory() && idPattern.test(session) && session !== 'archive')
      sources.set(session, { session, file: path.join(root, session, 'session.json'), kind: 'live' });
  }
  return { root, sources };
}

async function read(file: string) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > limit || (await realpath(file)) !== file) throw new Error('Unavailable');
  return readFile(file);
}

// 只展示对话文本；系统提示、工具参数、工具原始日志和推理字段均不进入结果。
function append(lines: Line[], role: string, raw: string) {
  if (role !== 'user' && role !== 'assistant') return;
  const text = raw
    .replace(/<(think|thinking|reasoning|analysis|system-reminder)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(
      /^.*(?:(?:api[_-]?key|password|passwd|secret|cookie|token|authorization|密码|密钥)["'\s]*[:=：]|bearer\s+|\b(?:sk-|ghp_|github_pat_|AKIA)[\w-]{8,}|data:image\/\S+;base64,).*$/gim,
      '[redacted]',
    )
    .trim();
  if (text) lines.push({ role, text });
}

function segment(lines: Line[], markdown: string) {
  const blocks = markdown.split(/^### \[(?:turn \d+|prior-summary)\] /m);
  for (const block of blocks.slice(1)) {
    const split = block.indexOf('\n');
    if (split >= 0) append(lines, block.slice(0, split).trim(), block.slice(split + 1));
  }
}

async function load(source: Source) {
  const bytes = await read(source.file);
  const raw = source.kind === 'gzip' ? await unzip(bytes, { maxOutputLength: limit }) : bytes;
  const record = JSON.parse(raw.toString('utf8'));
  if (record.id !== source.session || !Array.isArray(record.history)) throw new Error('Invalid record');
  const lines: Line[] = [];
  let partial = false;
  const dir = path.join(path.dirname(source.file), 'compacted');
  const live = source.kind === 'live';
  const assets = record.compactedAssets ?? {};
  const names = live
    ? (await files(dir)).map((entry) => entry.name)
    : Object.keys(assets)
        .filter((key) => key.startsWith('compacted/'))
        .map((key) => key.slice(10));
  for (const name of names
    .filter((name) => SEGMENT_FILE_RE.test(name))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
    try {
      segment(lines, live ? (await read(path.join(dir, name))).toString('utf8') : assets[`compacted/${name}`]);
    } catch {
      partial = true;
    }
  }
  for (const message of record.history) {
    if (!message || message.hidden || message.visible === false) continue;
    const content = message.content;
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .filter((p) => p?.type === 'text' && typeof p.text === 'string')
              .map((p) => p.text)
              .join('')
          : '';
    append(lines, message.role, text);
  }
  return { lines, partial, at: typeof record.createdAt === 'string' ? record.createdAt : '' };
}

function reference(session: string, index: number, line: Line) {
  return `${index}:${hashTraceValue(JSON.stringify([session, line.role, line.text]))}`;
}

export async function searchSessions(
  query: string,
  cursor?: string,
): Promise<{ hits: Hit[]; next?: string; partial?: boolean }> {
  const needle = query.trim().toLowerCase();
  const hits: Hit[] = [];
  if (!needle) return { hits };
  let partial = false;
  try {
    const { root, sources } = await catalog();
    const ids = [...sources.keys()].sort().reverse();
    const version = hashTraceValue(JSON.stringify([root, needle, ids]));
    const [key, index, offset] = cursor?.split(':') ?? [];
    if (cursor && (key !== version || !/^\d+$/.test(index) || !/^\d+$/.test(offset))) return { hits, partial: true };
    const start = Number(index ?? 0);
    for (let i = start; i < ids.length; i++) {
      if (i - start >= 16) return { hits, next: `${version}:${i}:0`, partial };
      const session = ids[i];
      try {
        const result = await load(sources.get(session)!);
        partial ||= result.partial;
        for (let n = i === start ? Number(offset ?? 0) : 0; n < result.lines.length; n++) {
          const line = result.lines[n];
          const pos = line.text.toLowerCase().indexOf(needle);
          if (pos < 0) continue;
          if (hits.length >= 20) return { hits, next: `${version}:${i}:${n}`, partial };
          hits.push({
            session,
            at: result.at,
            role: line.role,
            ref: reference(session, n, line),
            text: line.text.slice(Math.max(0, pos - 80), pos + 240),
          });
        }
      } catch {
        partial = true;
      }
    }
  } catch (err) {
    partial = (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  return { hits, partial };
}

export async function readContext(
  session: string,
  ref?: string,
  radius = 2,
): Promise<{ messages: Line[]; more?: boolean; missing?: boolean }> {
  const missing = { messages: [], missing: true };
  if (!idPattern.test(session)) return missing;
  try {
    const source = (await catalog()).sources.get(session);
    if (!source) return missing;
    const { lines } = await load(source);
    const index = ref === undefined ? 0 : Number(ref.split(':')[0]);
    if (!lines[index] || (ref !== undefined && reference(session, index, lines[index]) !== ref)) return missing;
    const width = Number.isFinite(radius) ? Math.min(100, Math.max(0, Math.floor(radius))) : 2;
    const start = Math.max(0, index - width);
    const end = index + width + 1;
    const messages = lines.slice(start, end).map((line, n) => ({ ...line, matched: !!ref && n + start === index }));
    return { messages, more: width < 100 && (start > 0 || end < lines.length) };
  } catch {
    return missing;
  }
}
