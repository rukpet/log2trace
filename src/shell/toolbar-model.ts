/**
 * Shell: toolbar button labels and shortcut formatting
 *
 * Headless helper for toolbar buttons: maps well-known command ids to short
 * labels and turns `ViewCommand.keys` into tooltip hints (`title`) and WAI-ARIA
 * `aria-keyshortcuts` strings. Zero DOM dependencies so it runs directly in Node.
 */

import type { ViewCommand } from '../kit/commands.ts';

const ASCII_LETTER = /^[a-zA-Z]$/;

/** Deduplicated keys in display order, dropping alias symbols when their primary symbol is present. */
function canonicalKeys(keys: readonly string[] | undefined): string[] {
  if (keys === undefined || keys.length === 0) return [];
  const hasPlus = keys.includes('+');
  const hasMinus = keys.includes('-');
  const seen = new Set<string>();
  const result: string[] = [];

  for (const key of keys) {
    if (key === '') continue;
    if (hasPlus && key === '=') continue;
    if (hasMinus && key === '_') continue;
    const dedupeKey = ASCII_LETTER.test(key) ? key.toLowerCase() : key;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push(key);
  }

  return result;
}

/** The text of a toolbar button: a compact symbol for well-known commands, else the label. */
export function shortLabel(command: Pick<ViewCommand, 'id' | 'label'>): string {
  switch (command.id) {
    case 'zoom-in': return '+';
    case 'zoom-out': return '−';
    case 'zoom-reset': return 'Reset';
    case 'pan-left': return '←';
    case 'pan-right': return '→';
    default: return command.label;
  }
}

/** Format a command's shortcut keys for a human-readable tooltip, or `null` when none are declared. */
export function formatCommandKeys(keys: readonly string[] | undefined): string | null {
  const canonical = canonicalKeys(keys);
  if (canonical.length === 0) return null;
  return canonical
    .map((key) => {
      switch (key) {
        case 'ArrowLeft': return '←';
        case 'ArrowRight': return '→';
        case 'ArrowUp': return '↑';
        case 'ArrowDown': return '↓';
        case 'Escape': return 'Esc';
        case ' ': return 'Space';
        default: return ASCII_LETTER.test(key) ? key.toUpperCase() : key;
      }
    })
    .join(', ');
}

/** Full button tooltip combining the command label with any declared shortcut hint. */
export function commandTitle(command: Pick<ViewCommand, 'label' | 'keys'>): string {
  const hint = formatCommandKeys(command.keys);
  return hint === null ? command.label : `${command.label} (${hint})`;
}

/** Format a command's shortcut keys per WAI-ARIA `aria-keyshortcuts`, or `undefined` when absent. */
export function commandAriaKeyshortcuts(keys: readonly string[] | undefined): string | undefined {
  const canonical = canonicalKeys(keys);
  if (canonical.length === 0) return undefined;
  return canonical
    .map((key) => {
      switch (key) {
        case '+': return 'Plus';
        case ' ': return 'Space';
        default: return ASCII_LETTER.test(key) ? key.toLowerCase() : key;
      }
    })
    .join(' ');
}
