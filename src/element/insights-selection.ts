/**
 * What choosing a finding does to the selection, as two plain functions the insights controller calls: which
 * spans a finding selects, and how they are selected and brought into view.
 */

import { API_ORIGIN, type SpanId } from '../core/index.ts';
import type { Insight } from '../core/insights/index.ts';
import type { SpanIndex } from '../core/span-index.ts';
import type { InsightsHost, InsightsPanelLike } from './insights-host.ts';

/** At most this many spans of a finding have their ancestors expanded when it is chosen. */
const MAX_EXPANDED = 50;

/**
 * The spans a finding selects: those of its spans that are in the trace, the main one first; the main one is
 * the finding's own if it is there, else the first that is. A finding about the trace as a whole has none.
 */
export function spansOfFinding(found: Pick<Insight, 'spans' | 'primary'>, index: SpanIndex): { spans: readonly SpanId[]; primary: SpanId | null } {
  const known = found.spans.filter((span) => index.spans.has(span));
  const primary = found.primary !== null && index.spans.has(found.primary) ? found.primary : known[0] ?? null;
  return { spans: primary === null ? [] : [primary, ...known.filter((span) => span !== primary)], primary };
}

/** Select spans as the panel's choice does: their ancestors are opened and the main one is brought into view. */
export function selectSpans(host: Pick<InsightsHost<InsightsPanelLike>, 'store' | 'selecting' | 'reveal'>, spans: readonly SpanId[], primary: SpanId): void {
  const store = host.store;
  host.selecting(() => {
    // every selected span is to be seen, not only the main one (a few dozen at most: a long list is a summary)
    for (const span of spans.slice(0, MAX_EXPANDED)) store.expandAncestors(span, { origin: API_ORIGIN });
    store.setSelection(spans, { origin: API_ORIGIN, primary });
    // the rows change when ancestors expand: bring the view up to date before it looks for the span
    store.flushSync();
    host.reveal(primary);
  });
}
