const LONG_TEXT_CHARS = 2000;
const LONG_TEXT_LINES = 16;

export function isLongComposerText(text: string): boolean {
  return (text.length >= LONG_TEXT_CHARS || text.split(/\r\n?|\n/, LONG_TEXT_LINES).length === LONG_TEXT_LINES)
    && Boolean(text.trim());
}

export function mergeComposerText(parts: readonly string[], draft: string): string {
  if (parts.length === 0) return draft;
  return [...parts, draft].filter(Boolean).join('\n\n');
}
