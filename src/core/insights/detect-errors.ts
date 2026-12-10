/**
 * The `errors` detector: where did an error start, and how far did it get.
 *
 * A source is an error span none of whose children failed over a sync edge. Climbing from a source through
 * failed parents over sync edges leads to its top, the highest ancestor that failed along with it. What happens
 * above the top decides the finding: no parent means the error reached the entry point (`error`), a parent that
 * did not fail means the error was handled (`info`; the failures of the same call under one parent are one
 * finding), and an async edge to the parent means it was lost at an async boundary (`warning`; the failures of
 * the same call are one finding, "3 of 40 `process image` failed").
 *
 * The `spans` of a finding list its sources first (in time order), then the other error spans on
 * the way up, in trace order, at most 500 in all; the facts carry the full counts.
 *
 * Headless: no DOM, no browser globals.
 */

import type { InfoRow } from '../describe.ts';
import type { SpanIndex } from '../span-index.ts';
import type { SpanId } from '../span-set.ts';
import {
  MAX_SPANS, computeRootOf, endOf, groupKey, isAsyncEdge, joinList, joinMessages, nameOf, quote, serviceOf, statusMessage,
} from './shared.ts';
import type { Insight, InsightSeverity } from './types.ts';

/** Largest number of source groups named in a summary, and listed in the facts. */
const MAX_GROUPS_IN_SUMMARY = 3;
const MAX_GROUPS_IN_FACTS = 10;

type Outcome = 'entry' | 'handled' | 'async';

/** The sources that belong to one finding, and the tops they climb to. */
interface FailureGroup {
  readonly outcome: Outcome;
  readonly sources: number[];
  readonly tops: Set<number>;
}

/** Sources of one (service, name), with what they said, in time order. */
interface SourceGroup {
  readonly row: number;
  count: number;
  readonly messages: string[];
}

/**
 * Find where the errors of the trace started and how far they got.
 *
 * @param index - The trace.
 * @returns One finding per failure; none when no span has the error status.
 */
export function detectErrors(index: SpanIndex): Insight[] {
  const t = index.table;
  const n = t.length;
  const { status, parent } = t;

  let errorCount = 0;
  for (let r = 0; r < n; r++) if (status[r] === 2) errorCount++;
  if (errorCount === 0) return [];

  // A failure climbs through failed parents over sync edges only. An error under a child that did not fail
  // was handled there (error → ok → error is two failures), and a consumer runs after its producer returned,
  // so its failure cannot explain the producer's.
  const climbs = (r: number): boolean => parent[r] >= 0 && status[parent[r]] === 2 && !isAsyncEdge(t, r, parent[r]);
  const hasErrorChild = new Uint8Array(n);
  for (let r = 0; r < n; r++) {
    if (status[r] === 2 && climbs(r)) hasErrorChild[parent[r]] = 1;
  }
  // the highest ancestor reachable through failed spans and sync edges only
  const errTop = new Int32Array(n);
  for (let r = 0; r < n; r++) {
    if (status[r] !== 2) continue;
    errTop[r] = climbs(r) ? errTop[parent[r]] : r;
  }

  const groups = new Map<string, FailureGroup>();
  for (let r = 0; r < n; r++) {
    if (status[r] !== 2 || hasErrorChild[r] === 1) continue;
    const top = errTop[r];
    const outcome: Outcome = parent[top] < 0 ? 'entry' : isAsyncEdge(t, top, parent[top]) ? 'async' : 'handled';
    // Failures of the same call are told once, however many of them failed: across an async edge per call,
    // handled ones per call and parent, so a loop that fails often under a healthy parent is one finding.
    const key = outcome === 'async' ? `a${groupKey(t, top)}`
      : outcome === 'handled' ? `h${parent[top]}:${groupKey(t, top)}`
        : `e${top}`;
    let group = groups.get(key);
    if (!group) {
      group = { outcome, sources: [], tops: new Set() };
      groups.set(key, group);
    }
    group.sources.push(r);
    group.tops.add(top);
  }

  const rootOf = [...groups.values()].some((group) => group.outcome === 'async') ? computeRootOf(t) : null;
  const callCounts = countCalls(index, groups);
  const seen = new Uint8Array(n);
  const insights: Insight[] = [];
  for (const group of groups.values()) {
    insights.push(describeFailure(index, group, errTop, seen, rootOf, callCounts));
  }
  return insights;
}

/** How many spans of the whole trace there are for each (service, name) of the tops of async failures. */
function countCalls(index: SpanIndex, groups: ReadonlyMap<string, FailureGroup>): Map<number, number> {
  const counts = new Map<number, number>();
  for (const group of groups.values()) {
    if (group.outcome !== 'async') continue;
    for (const top of group.tops) counts.set(groupKey(index.table, top), 0);
  }
  if (counts.size === 0) return counts;
  for (let r = 0; r < index.table.length; r++) {
    const key = groupKey(index.table, r);
    const count = counts.get(key);
    if (count !== undefined) counts.set(key, count + 1);
  }
  return counts;
}

/** How many children of a row's parent are the same call (service, name) as the row, the row included. */
function countSiblings(t: SpanIndex['table'], row: number): number {
  const p = t.parent[row];
  const key = groupKey(t, row);
  let count = 0;
  for (let c = p + 1; c < t.subtreeEnd[p]; c = t.subtreeEnd[c]) if (groupKey(t, c) === key) count++;
  return count;
}

function describeFailure(
  index: SpanIndex,
  group: FailureGroup,
  errTop: Int32Array,
  seen: Uint8Array,
  rootOf: Int32Array | null,
  callCounts: ReadonlyMap<number, number>,
): Insight {
  const t = index.table;
  const { status, parent } = t;
  const byStart = (a: number, b: number): number => t.start[a] - t.start[b] || a - b;
  const sources = [...group.sources].sort(byStart);
  const tops = [...group.tops].sort(byStart);
  const firstTop = tops[0];

  // every error span on the way from a source up to its top
  const others: number[] = [];
  let windowStart = Infinity;
  let windowEnd = -Infinity;
  let errorSpans = 0;
  for (const source of sources) {
    for (let r = source; seen[r] === 0; r = parent[r]) {
      seen[r] = 1;
      errorSpans++;
      if (r !== source) others.push(r);
      windowStart = Math.min(windowStart, t.start[r]);
      windowEnd = Math.max(windowEnd, endOf(t, r));
      if (errTop[r] === r) break;
    }
  }
  others.sort((a, b) => a - b);
  const spans: SpanId[] = [...sources, ...others].slice(0, MAX_SPANS).map((row) => t.ids[row]);

  const sourceGroups = new Map<number, SourceGroup>();
  for (const source of sources) {
    const key = groupKey(t, source);
    let entry = sourceGroups.get(key);
    if (!entry) {
      entry = { row: source, count: 0, messages: [] };
      sourceGroups.set(key, entry);
    }
    entry.count++;
    entry.messages.push(statusMessage(index.ordered[source].span));
  }
  const named = [...sourceGroups.values()].map((entry) => {
    const messages = joinMessages(entry.messages);
    return { entry, messages, text: `${quote(nameOf(t, entry.row))}${entry.count > 1 ? ` ×${entry.count}` : ''}${messages ? ` (${messages})` : ''}` };
  });
  const shown = named.slice(0, MAX_GROUPS_IN_SUMMARY).map((item) => item.text);
  const startedIn = named.length > MAX_GROUPS_IN_SUMMARY
    ? `${shown.join(', ')} and ${named.length - MAX_GROUPS_IN_SUMMARY} more`
    : joinList(shown);

  const topName = nameOf(t, firstTop);
  const topParent = parent[firstTop];
  let severity: InsightSeverity;
  let title: string;
  let summary: string;
  let outcome: string;
  if (group.outcome === 'entry') {
    severity = 'error';
    title = `${quote(topName)} failed`;
    const message = statusMessage(index.ordered[firstTop].span);
    summary = sources.length === 1 && sources[0] === firstTop
      ? `${quote(topName)} failed at the entry point${message ? `: ${message}` : ''}.`
      : `The error started in ${startedIn}, and reached the entry point${message ? `: ${message}` : ''}.`;
    outcome = 'Reached the entry point';
  } else if (group.outcome === 'handled') {
    severity = 'info';
    if (tops.length === 1) {
      title = `Handled error in ${quote(topName)}`;
      summary = `The error started in ${startedIn}, but ${quote(nameOf(t, topParent))} did not fail.`;
    } else {
      title = `${tops.length} of ${countSiblings(t, firstTop)} ${quote(topName)} failed and were handled`;
      summary = `${title}; the errors started in ${startedIn}, but ${quote(nameOf(t, topParent))} did not fail.`;
    }
    outcome = `Handled by ${quote(nameOf(t, topParent))}`;
  } else {
    severity = 'warning';
    const total = callCounts.get(groupKey(t, firstTop)) ?? tops.length;
    title = `${tops.length} of ${total} ${quote(topName)} failed`;
    const root = rootOf === null ? topParent : rootOf[firstTop];
    const rootStatus = status[root] === 1 ? 'returned OK' : status[root] === 2 ? 'reported an error too' : 'did not report an error';
    const messages = joinMessages(sources.map((source) => statusMessage(index.ordered[source].span)));
    summary = `${title}${messages ? ` (${messages})` : ''}, but the root ${quote(nameOf(t, root))} ${rootStatus}.`;
    outcome = 'Lost at an async boundary';
  }

  const facts: InfoRow[] = [
    ['Outcome', outcome],
    ['Error spans', String(errorSpans)],
    ['Sources', String(sources.length)],
  ];
  for (const item of named.slice(0, MAX_GROUPS_IN_FACTS)) {
    facts.push([`${nameOf(t, item.entry.row)} (${serviceOf(t, item.entry.row)})`, `×${item.entry.count}${item.messages ? ` · ${item.messages}` : ''}`]);
  }

  return {
    id: `error:${t.ids[firstTop]}`,
    kind: 'error-source',
    severity,
    title,
    summary,
    spans,
    primary: t.ids[sources[0]],
    window: { t0: windowStart, t1: windowEnd },
    impactMs: windowEnd - windowStart,
    facts,
  };
}
