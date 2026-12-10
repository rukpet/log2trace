/**
 * The `data-quality` detector: is the trace itself trustworthy.
 *
 * Each check is a finding of its own, so a host can show or hide them one by one:
 * `quality:roots` (several roots), `quality:orphan-root` (the only root points at a missing parent),
 * `quality:negative` (spans that end before they start), `quality:duplicates` (span ids that repeat in
 * the source data), `quality:outside-parent` (a child outside the time range of its parent on a
 * synchronous edge) and `quality:glued:<span id>` (a span whose log lines come in far-apart groups,
 * which usually means several calls were grouped into one span; see `detect-glued.ts`).
 *
 * Headless: no DOM, no browser globals.
 */

import type { InfoRow } from '../describe.ts';
import type { SpanIndex } from '../span-index.ts';
import {
  MAX_SPANS, durationOf, duration, endOf, isAsyncEdge, mainRootRow, nameOf, quote, serviceOf,
} from './shared.ts';
import { detectGluedSpans } from './detect-glued.ts';
import type { DetectOptions, Insight } from './types.ts';

/** The most examples listed in the facts of a finding. */
const MAX_EXAMPLES = 5;

/**
 * Check the trace for signs that its data is incomplete or malformed.
 *
 * @param index - The trace.
 * @param options - `sourceSpanCount` overrides the number of spans read from the data that the duplicate-id check
 *   compares with (`index.sourceSize` by default).
 * @returns The findings, all of severity `warning` except the orphan root (`info`).
 */
export function detectDataQuality(index: SpanIndex, options: DetectOptions = {}): Insight[] {
  if (index.size === 0) return [];
  const insights: Insight[] = [];
  insights.push(...rootFindings(index));
  const negative = negativeDurations(index);
  if (negative) insights.push(negative);
  const duplicates = duplicateIds(index, options.sourceSpanCount ?? index.sourceSize);
  if (duplicates) insights.push(duplicates);
  const outside = outsideParent(index);
  if (outside) insights.push(outside);
  insights.push(...detectGluedSpans(index));
  return insights;
}

/** `quality:roots` when there are several roots, `quality:orphan-root` when the only root names a parent that is missing. */
function rootFindings(index: SpanIndex): Insight[] {
  const t = index.table;
  const roots: number[] = [];
  for (let r = 0; r < t.length; r = t.subtreeEnd[r]) roots.push(r);
  // a root whose parent is in the data was cut out of a parent cycle; that is not a missing parent
  const isOrphan = (row: number): boolean => {
    const { parentId } = index.ordered[row];
    return parentId !== undefined && !index.spans.has(parentId);
  };
  const orphans = roots.filter(isOrphan).length;
  const main = mainRootRow(t);

  if (roots.length === 1) {
    if (orphans === 0) return [];
    return [{
      id: 'quality:orphan-root',
      kind: 'data-quality',
      severity: 'info',
      title: 'The root names a missing parent',
      summary: `The only root ${quote(nameOf(t, main))} points at a parent span that is not in the data, so the trace may be partial.`,
      spans: [t.ids[main]],
      primary: t.ids[main],
      facts: [['Root', nameOf(t, main)], ['Parent span id', index.ordered[main].parentId ?? '']],
    }];
  }

  const facts: InfoRow[] = [['Roots', String(roots.length)], ['Orphans', String(orphans)]];
  for (const row of roots.slice(0, MAX_EXAMPLES)) {
    facts.push([`${nameOf(t, row)} (${serviceOf(t, row)})`, duration(durationOf(t, row))]);
  }
  const orphanText = orphans === 0
    ? 'none of them names a parent, so the spans may belong to separate requests or lack their parent links'
    : `${orphans} of them ${orphans === 1 ? 'names' : 'name'} a parent that is not in the data`;
  return [{
    id: 'quality:roots',
    kind: 'data-quality',
    severity: 'warning',
    title: `${roots.length} separate roots`,
    summary: `There are ${roots.length} roots; ${orphanText}. Durations and shares are measured against the longest one, ${quote(nameOf(t, main))}.`,
    spans: roots.slice(0, MAX_SPANS).map((row) => t.ids[row]),
    primary: t.ids[main],
    facts,
  }];
}

/** `quality:negative`: spans whose end is before their start. */
function negativeDurations(index: SpanIndex): Insight | null {
  const t = index.table;
  const rows: number[] = [];
  for (let r = 0; r < t.length; r++) if (t.end[r] < t.start[r]) rows.push(r);
  if (rows.length === 0) return null;

  const backwards = (row: number): number => t.start[row] - t.end[row];
  rows.sort((a, b) => backwards(b) - backwards(a) || a - b);
  const worst = rows[0];
  const facts: InfoRow[] = [['Spans', String(rows.length)], ['Largest', `-${duration(backwards(worst))}`]];
  for (const row of rows.slice(0, MAX_EXAMPLES)) facts.push([nameOf(t, row), `-${duration(backwards(row))}`]);
  return {
    id: 'quality:negative',
    kind: 'data-quality',
    severity: 'warning',
    title: `${rows.length} ${rows.length === 1 ? 'span ends' : 'spans end'} before ${rows.length === 1 ? 'it starts' : 'they start'}`,
    summary: `${rows.length === 1 ? 'A span ends' : `${rows.length} spans end`} before ${rows.length === 1 ? 'it starts' : 'they start'} (by up to ${duration(backwards(worst))}, `
      + `for example ${quote(nameOf(t, worst))}); they count as having no duration, so the times in the trace may be wrong.`,
    spans: rows.slice(0, MAX_SPANS).map((row) => t.ids[row]),
    primary: t.ids[worst],
    impactMs: backwards(worst),
    facts,
  };
}

/** `quality:duplicates`: the source had more spans than the index holds, because span ids repeated. */
function duplicateIds(index: SpanIndex, sourceSpanCount: number | undefined): Insight | null {
  if (sourceSpanCount === undefined || sourceSpanCount <= index.size) return null;
  const repeated = sourceSpanCount - index.size;
  return {
    id: 'quality:duplicates',
    kind: 'data-quality',
    severity: 'warning',
    title: 'Repeated span ids',
    summary: `The data has ${sourceSpanCount} spans but only ${index.size} distinct span ids; ${repeated} repeated an id and were merged into the last span with that id.`,
    spans: [],
    primary: null,
    facts: [['Spans in the data', String(sourceSpanCount)], ['Distinct span ids', String(index.size)], ['Repeated', String(repeated)]],
  };
}

/** `quality:outside-parent`: children that start before or end after their parent on a synchronous edge. */
function outsideParent(index: SpanIndex): Insight | null {
  const t = index.table;
  const rows: number[] = [];
  const overshoot: number[] = [];
  let endsAfter = 0;
  let startsBefore = 0;
  let maxEnd = 0;
  let maxStart = 0;
  for (let c = 0; c < t.length; c++) {
    const p = t.parent[c];
    if (p < 0 || isAsyncEdge(t, c, p)) continue;
    const early = t.start[p] - t.start[c];
    const late = endOf(t, c) - endOf(t, p);
    if (early <= 0 && late <= 0) continue;
    if (early > 0) {
      startsBefore++;
      if (early > maxStart) maxStart = early;
    }
    if (late > 0) {
      endsAfter++;
      if (late > maxEnd) maxEnd = late;
    }
    rows.push(c);
    overshoot.push(Math.max(early, late));
  }
  if (rows.length === 0) return null;

  const order = rows.map((_, k) => k).sort((a, b) => overshoot[b] - overshoot[a] || rows[a] - rows[b]);
  const worst = rows[order[0]];
  const parts: string[] = [];
  if (endsAfter > 0) parts.push(`ends after its parent (by up to ${duration(maxEnd)})`);
  if (startsBefore > 0) parts.push(`starts before ${endsAfter > 0 ? 'it' : 'its parent'}${endsAfter > 0 ? '' : ` (by up to ${duration(maxStart)})`}`);
  const facts: InfoRow[] = [['Ends after its parent', String(endsAfter)], ['Starts before its parent', String(startsBefore)]];
  for (const k of order.slice(0, MAX_EXAMPLES)) {
    facts.push([`${quote(nameOf(t, rows[k]))} in ${quote(nameOf(t, t.parent[rows[k]]))}`, `+${duration(overshoot[k])}`]);
  }
  return {
    id: 'quality:outside-parent',
    kind: 'data-quality',
    severity: 'warning',
    title: 'Children outside their parent',
    summary: `In ${rows.length} places a child span ${parts.join(' or ')}. The clocks of the services may differ, or the spans may be wrongly grouped.`,
    spans: order.slice(0, MAX_SPANS).map((k) => t.ids[rows[k]]),
    primary: t.ids[worst],
    impactMs: overshoot[order[0]],
    facts,
  };
}
