/**
 * Glued spans: one span whose log lines come in groups far apart in time.
 *
 * When logs are turned into spans by a grouping field, two calls that share the field value end up in
 * one span, and the span then has a burst of lines, a long silence and another burst. A gap between
 * consecutive events longer than {@link GLUE_GAP_MS} splits the events into groups; a span with two
 * or more groups is reported as `quality:glued:<span id>`, the ones with the largest gap first.
 *
 * Headless: no DOM, no browser globals.
 */

import type { InfoRow } from '../describe.ts';
import type { SpanIndex } from '../span-index.ts';
import { duration, endOf, joinList, nameOf, quote } from './shared.ts';
import type { Insight } from './types.ts';

/** Silence between two consecutive events of a span, in ms, above which they count as belonging to different calls. */
export const GLUE_GAP_MS = 10_000;

/** The most glued spans reported. */
const MAX_GLUED = 20;
/** The most groups of events a summary tells about, the first one included. */
const MAX_GROUPS_SHOWN = 4;

/** Events `from … to` (indices into `evT`) of one group. */
interface Group {
  readonly from: number;
  readonly to: number;
}

/**
 * Find spans that seem to glue several calls together.
 *
 * @param index - The trace.
 * @returns Up to 20 findings, largest gap first.
 */
export function detectGluedSpans(index: SpanIndex): Insight[] {
  const t = index.table;
  const found: { row: number; gap: number }[] = [];
  for (let r = 0; r < t.length; r++) {
    let largest = 0;
    for (let k = t.evOff[r] + 1; k < t.evOff[r + 1]; k++) {
      const gap = t.evT[k] - t.evT[k - 1];
      if (gap > largest) largest = gap;
    }
    if (largest > GLUE_GAP_MS) found.push({ row: r, gap: largest });
  }
  found.sort((a, b) => b.gap - a.gap || a.row - b.row);
  return found.slice(0, MAX_GLUED).map(({ row, gap }) => describeGlued(index, row, gap));
}

function groupsOf(index: SpanIndex, row: number): Group[] {
  const { evT, evOff } = index.table;
  const groups: Group[] = [];
  let from = evOff[row];
  for (let k = from + 1; k < evOff[row + 1]; k++) {
    if (evT[k] - evT[k - 1] > GLUE_GAP_MS) {
      groups.push({ from, to: k - 1 });
      from = k;
    }
  }
  groups.push({ from, to: evOff[row + 1] - 1 });
  return groups;
}

function describeGlued(index: SpanIndex, row: number, gap: number): Insight {
  const t = index.table;
  const groups = groupsOf(index, row);
  const lines = t.evOff[row + 1] - t.evOff[row];
  const length = endOf(t, row) - t.start[row];
  const seconds = (ms: number): number => Math.round((ms - t.start[row]) / 1000);

  const first = groups[0];
  const firstCount = first.to - first.from + 1;
  const later = groups.slice(1, MAX_GROUPS_SHOWN).map((group) => {
    const from = seconds(t.evT[group.from]);
    const to = seconds(t.evT[group.to]);
    return from === to ? `~${from} s` : `~${from}–${to} s`;
  });
  if (groups.length > MAX_GROUPS_SHOWN) later.push(`${groups.length - MAX_GROUPS_SHOWN} more groups`);
  const summary = `Span ${quote(nameOf(t, row))} (${duration(length)}) seems to glue several calls together: `
    + `${firstCount} log ${firstCount === 1 ? 'line falls' : 'lines fall'} in the first ${duration(t.evT[first.to] - t.start[row])}, then lines come at ${joinList(later)}. `
    + 'Check how logs are grouped into spans (span-group-fields).';

  const facts: InfoRow[] = [
    ['Duration', duration(length)],
    ['Log lines', String(lines)],
    ['Largest gap', duration(gap)],
    ['Groups', String(groups.length)],
  ];
  return {
    id: `quality:glued:${t.ids[row]}`,
    kind: 'data-quality',
    severity: 'warning',
    title: 'One span seems to hold several calls',
    summary,
    spans: [t.ids[row]],
    primary: t.ids[row],
    window: { t0: t.start[row], t1: endOf(t, row) },
    impactMs: gap,
    facts,
  };
}
