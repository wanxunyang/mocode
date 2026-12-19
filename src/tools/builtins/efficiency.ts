import type { BuiltinToolName } from './index.js';
import type { ToolCapabilities } from '../types.js';

// 描述选择依据，不授予权限，也不代替运行时的重试与并发判定。
type ToolEfficiencyHints = {
  prefer: string;
  batch?: string;
  verify?: string;
  freshness?: string;
  retry?: string;
};

const hints: Partial<Record<BuiltinToolName, ToolEfficiencyHints>> = {
  read_file: {
    prefer:
      'Known path: read the relevant span directly; for a small file needing full context, read once, not in slices.',
  },
  glob: { prefer: 'Find paths by name or inventory required files. Skip for known paths; use grep for content.' },
  grep: {
    prefer: 'Locate text in the narrowest scope. For unfamiliar call chains prefer codegraph when indexed.',
    batch: 'Combine related literals in one scoped pattern.',
  },
  edit_file: {
    prefer: 'Local changes, not a whole-file rewrite.',
    batch: 'Group same-file edits in replacements; send independent files as separate calls in one step.',
    freshness: 'Refresh conflicting text before retrying.',
  },
  write_file: {
    prefer: 'Create or fully rewrite; use edit_file for local patches.',
    retry: 'Check current content before repeating an uncertain write, especially append.',
  },
  run_command: {
    prefer: 'Use codegraph for indexed symbol relationships, not a repository sweep.',
    batch: 'Group related checks in one bounded command with per-check results.',
    retry: 'Commands can mutate state; verify effects before retrying.',
  },
  browser: {
    prefer:
      'Prefer authorized structured data or DOM selectors; check text/wait_for next. Use selector-scoped screenshots for unresolved visual evidence, not after every click.',
    verify: 'Check resulting page state before repeating a click or submission.',
  },
  computer: {
    prefer:
      'Inspect standard controls first. For visual targets or missing UIA content, use screenshot with window or title_regex; zoom only for missing detail.',
    freshness: 'Refresh targets after UI changes; verify effects before repeating input.',
  },
  screenshot: {
    prefer: 'Use for visual evidence or inaccessible elements, not structured text available via DOM or UIA.',
    freshness: 'Capture again only after a relevant change or for missing detail.',
  },
};

export function selectionHint(name: BuiltinToolName, capabilities: ToolCapabilities): string {
  const hint = hints[name];
  if (!hint) return '';
  const label = capabilities.effect === 'read' ? 'Read-only' : 'Selection';
  return `\n${label}: ${[hint.prefer, hint.batch, hint.verify, hint.freshness, hint.retry].filter(Boolean).join(' ')}`;
}
