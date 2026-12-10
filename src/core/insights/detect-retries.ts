/**
 * The `retries` detector: the same call repeated after it failed.
 *
 * Within each parent (and among the roots), the children with the same (service, name) are looked at in
 * start order. A call continues a chain when it starts after the chain's last call ended and
 * that call failed, or it carries an attempt number (`retry.attempt`, `attempt`, `http.request.resend_count`)
 * greater than the previous one. A chain of two or more calls is a retry. Calls that merely repeat,
 * such as polling, with no failure and no attempt numbers, are not retries.
 *
 * Headless: no DOM, no browser globals.
 */

import type { InfoRow } from '../describe.ts';
import type { SpanIndex } from '../span-index.ts';
import type { SpanTable } from '../span-table.ts';
import {
  MAX_SPANS, attributeOf, duration, durationOf, endOf, groupKey, mainRootRow, nameOf, percent, quote, statusMessage,
} from './shared.ts';
import type { Insight, InsightSeverity } from './types.ts';

/** Siblings up to this many are sorted by insertion; more use the built-in sort. */
const INSERTION_SORT_LIMIT = 16;
/** How many of the most recent chains of a group a new call is compared with. */
const CHAINS_CONSIDERED = 64;
/** The most attempts listed one by one in the facts. */
const MAX_ATTEMPT_FACTS = 10;

/**
 * Find calls that were repeated after they failed.
 *
 * @param index - The trace.
 * @returns One finding per chain of repeated calls, in trace order.
 */
export function detectRetries(index: SpanIndex): Insight[] {
  const t = index.table;
  const n = t.length;
  if (n === 0) return [];
  const rootDuration = durationOf(t, mainRootRow(t));
  const found: number[][] = [];
  const buffer = new Int32Array(n);

  const inspect = (count: number): void => {
    if (count < 2) return;
    const kids = buffer.subarray(0, count);
    sortByGroup(t, kids);
    for (let from = 0; from < count;) {
      let to = from + 1;
      const key = groupKey(t, kids[from]);
      while (to < count && groupKey(t, kids[to]) === key) to++;
      if (to - from >= 2) {
        found.push(...chainsOf(index, Array.from(kids.subarray(from, to))));
      }
      from = to;
    }
  };

  let count = 0;
  for (let r = 0; r < n; r = t.subtreeEnd[r]) buffer[count++] = r;
  inspect(count);
  for (let p = 0; p < n; p++) {
    if (t.subtreeEnd[p] - p < 3) continue;
    count = 0;
    for (let c = p + 1; c < t.subtreeEnd[p]; c = t.subtreeEnd[c]) buffer[count++] = c;
    inspect(count);
  }
  return found.sort((a, b) => a[0] - b[0]).map((chain) => describeRetry(index, chain, rootDuration));
}

/** Order rows by (service, name) group, then by row, which is start order among siblings. */
function sortByGroup(t: SpanTable, rows: Int32Array): void {
  const count = rows.length;
  if (count > INSERTION_SORT_LIMIT) {
    rows.sort((a, b) => groupKey(t, a) - groupKey(t, b) || a - b);
    return;
  }
  for (let i = 1; i < count; i++) {
    const row = rows[i];
    const key = groupKey(t, row);
    let j = i - 1;
    while (j >= 0 && groupKey(t, rows[j]) > key) {
      rows[j + 1] = rows[j];
      j--;
    }
    rows[j + 1] = row;
  }
}

/** The attempt number a span carries: `retry.attempt` or `attempt`, else `http.request.resend_count` + 1; 0 when there is none. */
function attemptOf(index: SpanIndex, row: number): number {
  const { attributes } = index.ordered[row].span;
  const attempt = Number(attributeOf(attributes, 'retry.attempt') ?? attributeOf(attributes, 'attempt'));
  if (Number.isFinite(attempt) && attempt > 0) return attempt;
  const resend = attributeOf(attributes, 'http.request.resend_count');
  const resends = resend === undefined ? Number.NaN : Number(resend);
  return Number.isFinite(resends) && resends >= 0 ? resends + 1 : 0;
}

/** Split the calls of one group (in start order) into chains of repeated calls; chains of one call are dropped. */
function chainsOf(index: SpanIndex, members: readonly number[]): number[][] {
  const t = index.table;
  const attempts = members.map((row) => attemptOf(index, row));
  const chains: number[][] = [];
  const tailAttempt: number[] = [];
  members.forEach((b, position) => {
    let best = -1;
    let bestEnd = -Infinity;
    for (let c = chains.length - 1; c >= 0 && c >= chains.length - CHAINS_CONSIDERED; c--) {
      const tail = chains[c][chains[c].length - 1];
      if (t.start[b] < endOf(t, tail)) continue;
      const continues = t.status[tail] === 2 || (attempts[position] >= 2 && attempts[position] > tailAttempt[c]);
      if (continues && endOf(t, tail) > bestEnd) {
        best = c;
        bestEnd = endOf(t, tail);
      }
    }
    if (best < 0) {
      chains.push([b]);
      tailAttempt.push(attempts[position]);
    } else {
      chains[best].push(b);
      tailAttempt[best] = attempts[position];
    }
  });
  return chains.filter((chain) => chain.length >= 2);
}

function outcomeOf(index: SpanIndex, row: number): string {
  const status = index.table.status[row];
  if (status === 2) {
    const message = statusMessage(index.ordered[row].span);
    return message ? `failed: ${message}` : 'failed';
  }
  return status === 1 ? 'OK' : 'no status';
}

function describeRetry(index: SpanIndex, chain: readonly number[], rootDuration: number): Insight {
  const t = index.table;
  const first = chain[0];
  const last = chain[chain.length - 1];
  const attempts = chain.length;
  const failed = chain.filter((row) => t.status[row] === 2);
  const lost = t.start[last] - t.start[first];
  const total = endOf(t, last) - t.start[first];
  const lastFailed = t.status[last] === 2;
  const name = nameOf(t, first);

  const severity: InsightSeverity = lastFailed || (rootDuration > 0 && lost >= 0.1 * rootDuration) ? 'warning' : 'info';
  const ending = failed.length === attempts ? 'all failed'
    : lastFailed ? 'the last failed'
      : t.status[last] === 1 ? 'the last succeeded' : 'the last did not fail';
  const request = rootDuration > 0 ? ` (${percent(lost, rootDuration)} of the request)` : '';
  const firstMessage = failed.length > 0 ? statusMessage(index.ordered[failed[0]].span) : '';
  const summary = `${attempts} attempts with their pauses took ${duration(total)}${rootDuration > 0 ? ` of ${duration(rootDuration)}` : ''}; `
    + `${duration(lost)}${request} passed before the last attempt started.`
    + (firstMessage ? ` The first failure was "${firstMessage}".` : '');

  const facts: InfoRow[] = [
    ['Attempts', String(attempts)],
    ['Failed', String(failed.length)],
    ['Lost before the last attempt', duration(lost)],
    ['All attempts', duration(total)],
  ];
  chain.slice(0, MAX_ATTEMPT_FACTS).forEach((row, k) => {
    facts.push([`Attempt ${k + 1}`, `${duration(durationOf(t, row))} · ${outcomeOf(index, row)}`]);
  });
  if (attempts > MAX_ATTEMPT_FACTS) facts.push(['More attempts', String(attempts - MAX_ATTEMPT_FACTS)]);

  return {
    id: `retry:${t.ids[first]}`,
    kind: 'retry',
    severity,
    title: `${quote(name)} retried: ${attempts} attempts, ${ending}`,
    summary,
    spans: chain.slice(0, MAX_SPANS).map((row) => t.ids[row]),
    primary: t.ids[first],
    window: { t0: t.start[first], t1: endOf(t, last) },
    impactMs: lost,
    facts,
  };
}
