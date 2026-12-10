/**
 * Small helpers the detectors share: the async-edge test, the (service, name) group key, attribute
 * and status-message lookup, the root of each row, and the text formatting of figures.
 *
 * Everything per row works on the {@link SpanTable}; the span objects are read only for the few rows
 * a finding needs attributes, status messages or events from.
 *
 * Headless: no DOM, no browser globals.
 */

import { extractAnyValue, formatDuration } from '../format.ts';
import type { KeyValue } from '../otel/common.ts';
import { SpanKind, type Span } from '../otel/trace.ts';
import type { SpanTable } from '../span-table.ts';

/** The most span ids one finding lists; its facts carry the full count. */
export const MAX_SPANS = 500;

/**
 * Whether the edge between `child` and `parent` is asynchronous: the child is a Consumer, or the
 * parent is a Producer. The child then runs on its own time, not inside the parent's call.
 */
export function isAsyncEdge(table: SpanTable, child: number, parent: number): boolean {
  return table.kind[child] === SpanKind.Consumer || table.kind[parent] === SpanKind.Producer;
}

/** Integer key of a row's (service, name) pair; rows with the same key are the "same call". */
export function groupKey(table: SpanTable, row: number): number {
  return table.svc[row] * table.names.length + table.nameId[row];
}

/** Name of the span in `row`. */
export function nameOf(table: SpanTable, row: number): string {
  return table.names[table.nameId[row]];
}

/** Service of the span in `row`. */
export function serviceOf(table: SpanTable, row: number): string {
  return table.services[table.svc[row]];
}

/** End of a row, clamped so that a span that ends before it starts has zero length. */
export function endOf(table: SpanTable, row: number): number {
  const end = table.end[row];
  const start = table.start[row];
  return end > start ? end : start;
}

/** Duration of a row in ms: `max(0, end - start)`. */
export function durationOf(table: SpanTable, row: number): number {
  const length = table.end[row] - table.start[row];
  return length > 0 ? length : 0;
}

/** The root row of every row (forward pass: parents come before their children). */
export function computeRootOf(table: SpanTable): Int32Array {
  const n = table.length;
  const rootOf = new Int32Array(n);
  for (let r = 0; r < n; r++) {
    const p = table.parent[r];
    rootOf[r] = p < 0 ? r : rootOf[p];
  }
  return rootOf;
}

/** The root with the longest duration, ties to the earlier root; -1 for an empty table. */
export function mainRootRow(table: SpanTable): number {
  let best = -1;
  let bestDuration = -1;
  for (let r = 0; r < table.length; r = table.subtreeEnd[r]) {
    const duration = durationOf(table, r);
    if (duration > bestDuration) {
      best = r;
      bestDuration = duration;
    }
  }
  return best;
}

/**
 * The text value of the attribute `key` in a list of attributes (of a span or an event); `undefined` when there is none.
 * OTLP JSON leaves an empty list out, so the list may be missing.
 */
export function attributeOf(attributes: readonly KeyValue[] | undefined, key: string): string | undefined {
  for (const attribute of attributes ?? []) {
    if (attribute.key === key) return extractAnyValue(attribute.value);
  }
  return undefined;
}

/**
 * What the span says about why it failed: its status message, else the message of its first
 * `exception` event (prefixed with `exception.type: ` when the event has one), else an empty string.
 */
export function statusMessage(span: Span): string {
  const message = span.status?.message;
  if (message) return message;
  for (const event of span.events ?? []) {
    if (event.name !== 'exception') continue;
    const text = attributeOf(event.attributes, 'exception.message');
    if (!text) return '';
    const type = attributeOf(event.attributes, 'exception.type');
    return type ? `${type}: ${text}` : text;
  }
  return '';
}

/** A span name in backticks, as summaries quote them. */
export function quote(name: string): string {
  return `\`${name}\``;
}

/** `part` as a whole-number percentage of `total`, e.g. `63%`; `0%` when `total` is not positive. */
export function percent(part: number, total: number): string {
  return `${total > 0 ? Math.round((part / total) * 100) : 0}%`;
}

/** A duration, in the same units the rest of the library shows. */
export function duration(ms: number): string {
  return formatDuration(ms);
}

/** Items joined as a sentence list: `a`, `a and b`, `a, b and c`. */
export function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The distinct messages in order of first appearance, at most `limit`, joined with ` → `; `…` is appended when some were left out. */
export function joinMessages(messages: readonly string[], limit = 3): string {
  const distinct = new Set<string>();
  for (const message of messages) {
    if (message === '' || distinct.has(message)) continue;
    if (distinct.size === limit) return `${[...distinct].join(' → ')} …`;
    distinct.add(message);
  }
  return [...distinct].join(' → ');
}
