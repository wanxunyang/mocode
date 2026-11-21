import type { HostComposerCatalog } from '@mocode/protocol/host';
import { t, type LocaleKey } from '../i18n/index.js';

const COMMANDS = ['compact', 'plan', 'auto'] as const;
const EMPTY_CATALOG: HostComposerCatalog = { skills: [], mcpTools: [] };

type CommandName = typeof COMMANDS[number];
export type ComposerCommand = { name: CommandName; focus?: string };
type MenuEntry = { kind: 'command'; name: CommandName } | { kind: 'skill' | 'mcp'; name: string };

export function parseComposerCommand(value: string): ComposerCommand | null {
  const match = /^\/([a-z]+)(?:\s+([\s\S]+))?$/i.exec(value.trim());
  if (!match) return null;
  const name = COMMANDS.find((command) => command === match[1]?.toLowerCase());
  const focus = match[2]?.trim();
  if (!name || (focus && name !== 'compact')) return null;
  return { name, ...(focus ? { focus } : {}) };
}

function slashQuery(input: HTMLTextAreaElement) {
  const end = input.selectionStart;
  if (input.selectionEnd !== end || /\S/.test(input.value[end] ?? '')) return null;
  const prefix = /(?:^|\s)\/([^\s/]*)$/u.exec(input.value.slice(0, end))?.[1];
  if (prefix === undefined) return null;
  const start = end - prefix.length - 1;
  const standalone = !input.value.slice(0, start).trim() && !input.value.slice(end).trim();
  return { start, end, prefix: prefix.toLowerCase(), standalone };
}

interface SlashPickerOptions {
  input: HTMLTextAreaElement;
  picker: HTMLElement;
  loadCatalog: (signal: AbortSignal) => Promise<HostComposerCatalog>;
  unavailable: (name: CommandName) => LocaleKey | undefined;
  execute: (command: ComposerCommand) => void;
  onEdit: () => void;
  position: () => void;
}

export function bindSlashPicker({ input, picker, loadCatalog, unavailable, execute, onEdit, position }: SlashPickerOptions) {
  let dismissed: string | null = null;
  let active: HTMLElement | undefined;
  let composing = false;
  let catalog = EMPTY_CATALOG;
  let catalogRequest: AbortController | undefined;
  const entries = new WeakMap<HTMLElement, MenuEntry>();

  function hidePanel(): void {
    picker.classList.add('hidden');
    input.removeAttribute('aria-activedescendant');
    active = undefined;
  }

  function hide(): void {
    if (catalogRequest) dismissed = input.value;
    catalogRequest?.abort();
    catalogRequest = undefined;
    catalog = EMPTY_CATALOG;
    hidePanel();
  }

  function select(option: HTMLElement | undefined): void {
    active?.setAttribute('aria-selected', 'false');
    active = option;
    if (!option) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    option.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }

  function refresh(): void {
    if (document.activeElement !== input || composing || dismissed === input.value) return;
    const query = slashQuery(input);
    if (!query) { hide(); return; }
    if (!catalogRequest) {
      const request = new AbortController();
      catalogRequest = request;
      void loadCatalog(request.signal).then((result) => {
        if (request.signal.aborted) return;
        catalog = result;
        refresh();
      }, () => {});
    }
    const { prefix, standalone } = query;
    const commands = standalone ? COMMANDS.filter((name) => name.startsWith(prefix)) : [];
    const skills = catalog.skills.filter((name) => prefix === 'skill' || name.toLowerCase().includes(prefix));
    const mcp = catalog.mcpTools.filter((name) => name.toLowerCase().includes(prefix));
    if (!commands.length && !skills.length && !mcp.length) { hidePanel(); return; }

    const previous = active?.dataset.entry;
    function row(entry: MenuEntry, id: string): HTMLElement {
      const reason = entry.kind === 'command' ? unavailable(entry.name) : undefined;
      const label = entry.kind === 'command' ? '/' + entry.name : entry.kind === 'mcp' ? entry.name.slice(5) : entry.name;
      const option = document.createElement('div');
      option.id = 'slash-option-' + id;
      option.className = 'composer-option slash-option';
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', 'false');
      option.setAttribute('aria-disabled', String(Boolean(reason)));
      option.dataset.entry = entry.kind + ':' + entry.name;
      option.textContent = label;
      if (reason) option.title = t(reason);
      else if (entry.kind !== 'command') option.title = label;
      entries.set(option, entry);
      return option;
    }

    function group(kind: 'skill' | 'mcp', names: string[]): HTMLElement {
      const label = kind === 'skill' ? 'Skill' : 'MCP';
      const section = document.createElement('div');
      section.className = 'slash-group';
      section.setAttribute('role', 'group');
      section.setAttribute('aria-label', label);
      const heading = document.createElement('div');
      heading.className = 'slash-group-label';
      heading.setAttribute('aria-hidden', 'true');
      heading.textContent = label;
      section.append(heading, ...names.map((name, i) => row({ kind, name }, kind + '-' + i)));
      return section;
    }

    const content = commands.map((name) => row({ kind: 'command', name }, name));
    if (skills.length) content.push(group('skill', skills));
    if (mcp.length) content.push(group('mcp', mcp));
    picker.replaceChildren(...content);
    const enabled = Array.from(picker.querySelectorAll<HTMLElement>('[aria-disabled="false"]'));
    const exact = standalone ? parseComposerCommand(input.value) : null;
    picker.classList.remove('hidden');
    position();
    select(enabled.find((option) => option.dataset.entry === previous) ??
      (exact && unavailable(exact.name) ? undefined : enabled[0]));
  }

  function choose(option: HTMLElement, complete: boolean): void {
    const entry = entries.get(option);
    if (!entry) return;
    if (entry.kind === 'command' && !complete) {
      execute({ name: entry.name });
      return;
    }
    const query = slashQuery(input);
    if (!query) return;
    const rawName = entry.kind === 'mcp' ? entry.name.slice(5) : entry.name;
    const name = /^[\w.-]+$/.test(rawName) ? rawName : JSON.stringify(rawName);
    const reference = entry.kind === 'command' ? '/' + name : '@' + entry.kind + ':' + name;
    const suffix = entry.kind !== 'command' || entry.name === 'compact' ? ' ' : '';
    const end = suffix && input.value[query.end] === ' ' ? query.end + 1 : query.end;
    hide();
    input.setRangeText(reference + suffix, query.start, end, 'end');
    dismissed = input.value;
    onEdit();
  }

  input.addEventListener('input', () => { dismissed = null; refresh(); });
  input.addEventListener('focus', refresh);
  input.addEventListener('blur', hide);
  input.addEventListener('compositionstart', () => { composing = true; hide(); });
  input.addEventListener('compositionend', () => { composing = false; dismissed = null; refresh(); });
  // 选择命令前保留输入框焦点和光标位置。
  picker.addEventListener('mousedown', (event) => event.preventDefault());
  picker.addEventListener('pointermove', (event) => {
    const option = (event.target as Element).closest<HTMLElement>('[aria-disabled="false"]');
    if (option && option !== active) select(option);
  });
  picker.addEventListener('click', (event) => {
    const option = (event.target as Element).closest<HTMLElement>('[aria-disabled="false"]');
    if (option) choose(option, false);
  });

  function executeSelected(): boolean {
    if (picker.classList.contains('hidden')) return false;
    if (active) choose(active, false);
    else {
      const command = parseComposerCommand(input.value);
      if (command) execute(command);
    }
    return true;
  }

  function handleKeyDown(event: KeyboardEvent): boolean {
    if (picker.classList.contains('hidden') || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
    if (event.key === 'Escape') {
      hide();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const options = Array.from(picker.querySelectorAll<HTMLElement>('[aria-disabled="false"]'));
      if (active) {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        select(options[(options.indexOf(active) + step + options.length) % options.length]);
      } else select(event.key === 'ArrowDown' ? options[0] : options.at(-1));
    } else if (event.key === 'Enter') {
      executeSelected();
    } else if (event.key === 'Tab' && active) {
      choose(active, true);
    } else {
      return false;
    }
    event.preventDefault();
    return true;
  }

  return { refresh, hide, handleKeyDown, executeSelected };
}
