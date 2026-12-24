import { unifiedFileDiff } from '../changeset/unified-diff.js';

type Patch = { diff: string; files: string[] };

function sections({ diff, files }: Patch) {
  const headers = new Map(files.map((path) => [`diff --git a/${path} b/${path}`, path]));
  const result = new Map<string, string>();
  for (const section of diff.split(/(?=^diff --git )/m)) {
    const path = headers.get(section.split('\n', 1)[0]);
    if (path) result.set(path, section.slice(section.indexOf('\n') + 1));
  }
  return result;
}

// Compare saved patches, not live files: reverted paths must remain visible to the verifier.
export function reviewDelta(previous: Patch, current: Patch) {
  const before = sections(previous),
    after = sections(current);
  const changes: string[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(path) === after.get(path)) continue;
    changes.push(unifiedFileDiff(path, before.get(path) ?? null, after.get(path) ?? null));
  }
  const delta = changes.join('\n');
  return (
    'Diff of patches (outer +/- = removed/added patch rows, not source line numbers).\n' +
    (delta.length > 40000
      ? delta.slice(0, 40000) + '\n[delta truncated; use the current patch and snapshot]'
      : delta || '(no patch changes)')
  );
}
