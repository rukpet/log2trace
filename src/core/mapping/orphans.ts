/**
 * Spans that name a parent: how many of the spans a mapping builds say, in their records, which service
 * called them. A span that names a parent and still has none is cut off from its tree (an orphan), unlike
 * a root, which names none.
 *
 * Headless: no DOM, no browser globals.
 */

import type { TransformConfig } from '../config.ts';
import { getField } from '../transform.ts';
import { asList } from './context.ts';

const NONE = 0;
const NAMES_PARENT = 1;
const NAMES_ITSELF = 2;

/**
 * Number of spans whose records name a parent through `parentSpanLookupFields`, counted as the transform
 * does: spans are the records of one trace with equal `spanGroupFields` (or single records), the lookup is
 * read from the first record that has one, and a lookup that names the span's own group is no parent.
 */
export function spansNamingParent(records: readonly object[], config: TransformConfig): number {
  const lookups = asList(config.parentSpanLookupFields);
  if (lookups.length === 0) return 0;
  const groupFields = asList(config.spanGroupFields);
  const state = new Map<string, number>();
  let named = 0;
  records.forEach((record, i) => {
    const keyParts = groupFields.map((field) => String(getField(record, field) ?? ''));
    const key = `${String(getField(record, config.traceIdField) ?? 'unknown-trace')}\x00${groupFields.length > 0 ? keyParts.join('\x00') : i}`;
    if ((state.get(key) ?? NONE) !== NONE) return;
    const parts = lookups.map((field) => {
      const value = getField(record, field);
      return value != null && String(value) !== '' ? String(value) : '';
    });
    if (parts.every((part) => part === '')) return;
    const itself = keyParts.length > 0 && parts.every((part, at) => keyParts[at] === part);
    state.set(key, itself ? NAMES_ITSELF : NAMES_PARENT);
    if (!itself) named++;
  });
  return named;
}
