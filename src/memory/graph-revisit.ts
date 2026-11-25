import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'es-module-lexer/js';
import { appendAudit } from './audit.js';
import { projectDetachedComponents } from './graph-review.js';
import {
  attachVerifiedProjectFiles,
  loadScopeGraph,
  PRIMARY_PERSON_ID,
  PROJECT_ROOT_ID,
  projectSpineIds,
  verifiedProjectFile,
  type VerifiedProjectFile,
  type VerifiedProjectReference,
} from './graph.js';
import { memoryWriteBlockReason } from './write-gate.js';

const MAX_COMPONENTS = 4;
const MAX_COMPONENT_SIZE = 8;
const MAX_RECENT_FILES = 8;
const MAX_COMPONENT_FILES = 3;
const MAX_SOURCE_BYTES = 128 * 1024;
const MAX_STATIC_IMPORTS = 64;
const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const TS_REPLACEMENTS: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};

const normalizeName = (name: string): string => name.trim().normalize('NFKC').replaceAll('\\', '/').toLowerCase();
const pathKey = (file: string): string => (process.platform === 'win32' ? file.toLowerCase() : file);

function mentioned(text: string, name: string, root: string): boolean {
  const term = normalizeName(name);
  if (term.length < 3) return false;
  if (!/^[\x20-\x7e]+$/.test(term)) return text.includes(term);
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundary = '[a-z0-9_./-]';
  if (new RegExp(`(?<!${boundary})(?:\\./)?${escaped}(?!${boundary})`).test(text)) return true;
  return term.includes('/') && !path.isAbsolute(term) && text.includes(normalizeName(path.resolve(root, term)));
}

/** 只认工作区内能唯一解析的相对 JS/TS 文件。 */
function resolveImport(source: string, specifier: string, root: string): string | undefined {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return undefined;
  if (/[?#\\]/.test(specifier)) return undefined;
  const base = path.posix.join(path.posix.dirname(source), specifier);
  const ext = path.posix.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  const replacementExtensions = /\.(?:[cm]?ts|tsx)$/i.test(source) ? (TS_REPLACEMENTS[ext] ?? []) : [];
  const possibilities = ext
    ? [base, ...replacementExtensions.map((replacement) => stem + replacement)]
    : SOURCE_EXTENSIONS.flatMap((suffix) => [base + suffix, path.posix.join(base, 'index' + suffix)]);
  const paths = new Map<string, string>();
  for (const candidate of possibilities) {
    if (!CODE_FILE.test(candidate)) continue;
    const file = verifiedProjectFile(candidate, root);
    if (file) paths.set(pathKey(file), file);
  }
  return paths.size === 1 ? paths.values().next().value : undefined;
}

function localImports(file: string, root: string): string[] {
  if (!CODE_FILE.test(file)) return [];
  try {
    const absolute = path.join(root, file);
    const stat = statSync(absolute);
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return [];
    const [imports] = parse(readFileSync(absolute, 'utf8'), file);
    const staticSpecifiers = imports.flatMap((item) =>
      (item.type === 'static' || item.type === 'reexport-star') && item.phase === null ? [item.specifier] : [],
    );
    return [...new Set(staticSpecifiers)].slice(0, MAX_STATIC_IMPORTS).flatMap((specifier) => {
      const target = resolveImport(file, specifier, root);
      return target ? [target] : [];
    });
  } catch {
    return [];
  }
}

/** 复查本轮提及的旧组件，以及本轮文件直接引用到的旧组件。 */
export function revisitProjectGraph(
  transcript: string,
  previousIds: ReadonlySet<string>,
  sourceSession?: string,
): number {
  if (!previousIds.size || memoryWriteBlockReason()) return 0;
  const root = process.cwd();
  const graph = loadScopeGraph('project');
  const spine = projectSpineIds(graph);
  const components = projectDetachedComponents(graph, spine).filter(
    (component) => component.length <= MAX_COMPONENT_SIZE && component.some(({ id }) => previousIds.has(id)),
  );
  if (!components.length) return 0;
  const componentById = new Map(components.flatMap((members, index) => members.map(({ id }) => [id, index] as const)));
  const text = normalizeName(transcript.slice(-12_000));
  const entities = graph.entities.filter(
    (entity) => !entity.mergedInto && entity.id !== PROJECT_ROOT_ID && entity.id !== PRIMARY_PERSON_ID,
  );
  const recent = entities.filter((entity) =>
    [entity.name, ...entity.aliases].some((name) => mentioned(text, name, root)),
  );
  if (!recent.length) return 0;

  const byId = new Map<string, VerifiedProjectFile>();
  const byPath = new Map<string, VerifiedProjectFile[]>();
  for (const entity of entities) {
    const file = verifiedProjectFile(entity.name, root);
    if (!file) continue;
    const entry = { id: entity.id, file };
    byId.set(entity.id, entry);
    const key = pathKey(file);
    const matches = byPath.get(key) ?? [];
    matches.push(entry);
    byPath.set(key, matches);
  }
  const inspect = new Map<string, VerifiedProjectReference[]>();
  const referencesFrom = (from: VerifiedProjectFile): VerifiedProjectReference[] => {
    const cached = inspect.get(from.id);
    if (cached) return cached;
    const references =
      byPath.get(pathKey(from.file))?.length === 1
        ? localImports(from.file, root).flatMap((file) => {
            const matches = byPath.get(pathKey(file));
            const to = matches?.[0];
            return matches?.length === 1 && to && to.id !== from.id ? [{ from, to }] : [];
          })
        : [];
    inspect.set(from.id, references);
    return references;
  };
  const chosen = new Set<number>();
  const fileComponents = new Set([...byId.keys()].flatMap((id) => componentById.get(id) ?? []));
  const choose = (id: string): void => {
    const component = componentById.get(id);
    if (component !== undefined && fileComponents.has(component) && chosen.size < MAX_COMPONENTS) chosen.add(component);
  };
  const recentFiles = recent.flatMap(({ id }) => byId.get(id) ?? []).slice(0, MAX_RECENT_FILES);
  for (const file of recentFiles) choose(file.id);
  const incoming = recentFiles.flatMap(referencesFrom);
  for (const { to } of incoming) choose(to.id);
  for (const { id } of recent) choose(id);

  const anchors: VerifiedProjectFile[] = [];
  const references: VerifiedProjectReference[] = [];
  const existing = new Set(
    graph.edges.filter((edge) => edge.relation === 'depends_on').map(({ src, dst }) => JSON.stringify([src, dst])),
  );
  const previousAnchors = new Set(
    graph.edges.filter((edge) => edge.relation === 'part_of' && edge.dst === PROJECT_ROOT_ID).map(({ src }) => src),
  );
  for (const index of chosen) {
    const files = components[index]!.flatMap(({ id }) => byId.get(id) ?? []);
    const candidates = [...incoming, ...files.slice(0, MAX_COMPONENT_FILES).flatMap(referencesFrom)];
    const outside = ({ from, to }: VerifiedProjectReference) => {
      const fromHere = componentById.get(from.id) === index;
      const toHere = componentById.get(to.id) === index;
      return fromHere === toHere ? undefined : fromHere ? to.id : from.id;
    };
    const bridges = candidates.filter(
      (ref) => outside(ref) !== undefined && !existing.has(JSON.stringify([ref.from.id, ref.to.id])),
    );
    const bridge = bridges.find((ref) => spine.has(outside(ref)!)) ?? bridges[0];
    if (bridge) {
      references.push(bridge);
      existing.add(JSON.stringify([bridge.from.id, bridge.to.id]));
    }
    if (!bridge || !spine.has(outside(bridge)!)) {
      const anchor = files.find(({ id }) => !previousAnchors.has(id));
      if (anchor) anchors.push(anchor);
    }
  }
  if (!anchors.length && !references.length) return 0;
  const result = attachVerifiedProjectFiles(anchors, { references, sourceSession });
  if (!result.ok || !result.edgeIds.length) return 0;
  appendAudit({
    at: new Date().toISOString(),
    action: 'write',
    scope: 'project',
    ids: result.edgeIds,
    detail: `reflection verified ${result.edgeIds.length} graph links from workspace files`,
  });
  return result.edgeIds.length;
}
