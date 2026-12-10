/**
 * The critical path: the chain of spans that decided how long the trace took, and the finding
 * that says where the time went.
 *
 * Walking backwards from the end of the main root, the path always follows whichever child
 * finished last before the current point, so every millisecond of the root is blamed on exactly
 * one span: the one that was actually running (or, for a message queue, the one that was waiting
 * to be picked up). The walk is iterative with an explicit stack of frames kept in typed arrays,
 * so a chain of 50 000 nested spans does not overflow the call stack and nothing is allocated per
 * span but the result.
 *
 * Headless: no DOM, no browser globals.
 */

import type { SpanIndex } from '../span-index.ts';
import type { SpanId } from '../span-set.ts';
import { SpanKind } from '../otel/trace.ts';
import {
  MAX_SPANS, durationOf, duration, endOf, groupKey, isAsyncEdge, joinList, mainRootRow, nameOf, percent, quote, serviceOf,
} from './shared.ts';
import type { CriticalPath, CriticalPathSegment, Insight } from './types.ts';
import type { InfoRow } from '../describe.ts';

/** Largest number of entries of one frame that are sorted by insertion; bigger frames use the built-in sort. */
const INSERTION_SORT_LIMIT = 32;

/**
 * Work out the critical path of the main root of `index`: the root with the longest duration.
 *
 * Starting at the end of the root and going backwards, the path takes the child that finished
 * last before the current point (a child that overlaps the point is clipped to it), walks into it,
 * and continues from the child's start. What no child covers is the span's own time. Two rules
 * keep it honest about asynchronous work:
 *
 * - a branch behind an async edge (a Consumer, or a child of a Producer) counts only when it ended
 *   before the current point, so work that finished after its parent returned is not blamed for the parent's time;
 * - a Producer is reached through the end of its latest Consumer, so the walk can enter the
 *   consumers; the time between the Producer's own end and the Consumer's start is a wait segment.
 *
 * The segments come out in ascending time order, do not overlap, and cover the root's duration exactly.
 *
 * @param index - The trace.
 * @returns The path; `root` is -1 and `segments` empty for an empty trace.
 */
export function computeCriticalPath(index: SpanIndex): CriticalPath {
  const t = index.table;
  const n = t.length;
  const root = mainRootRow(t);
  if (root < 0) return { root: -1, segments: [], totalMs: 0 };

  const { start, kind, subtreeEnd, ids } = t;
  const totalMs = durationOf(t, root);

  // The pool of entries of the frames on the stack: frame `f` owns entries `fBase[f] … fEnd[f] - 1`.
  const poolSize = 2 * n;
  const entRow = new Int32Array(poolSize);
  const entKey = new Float64Array(poolSize);
  const entFlag = new Uint8Array(poolSize); // 1: a Producer entered through the end of its consumers
  let poolTop = 0;

  const fRow = new Int32Array(n);
  const fFloor = new Float64Array(n);
  const fCursor = new Float64Array(n);
  const fLast = new Int32Array(n);
  const fBase = new Int32Array(n);
  const fPtr = new Int32Array(n);
  const fEnd = new Int32Array(n);
  const stepped = new Uint8Array(n);
  let top = -1;

  // Segments are found newest first and reversed at the end.
  const segRow: number[] = [];
  const segFrom: number[] = [];
  const segTo: number[] = [];
  const segWait: boolean[] = [];
  const emit = (row: number, from: number, to: number, wait: boolean): void => {
    if (to > from) {
      segRow.push(row);
      segFrom.push(from);
      segTo.push(to);
      segWait.push(wait);
    }
  };

  const sortRange = (from: number, to: number): void => {
    const count = to - from;
    if (count <= INSERTION_SORT_LIMIT) {
      for (let i = from + 1; i < to; i++) {
        const row = entRow[i];
        const key = entKey[i];
        const flag = entFlag[i];
        let j = i - 1;
        while (j >= from && (entKey[j] < key || (entKey[j] === key && entRow[j] < row))) {
          entRow[j + 1] = entRow[j];
          entKey[j + 1] = entKey[j];
          entFlag[j + 1] = entFlag[j];
          j--;
        }
        entRow[j + 1] = row;
        entKey[j + 1] = key;
        entFlag[j + 1] = flag;
      }
      return;
    }
    const order = Array.from({ length: count }, (_, k) => from + k);
    order.sort((a, b) => entKey[b] - entKey[a] || entRow[b] - entRow[a] || entFlag[b] - entFlag[a]);
    const rows = order.map((k) => entRow[k]);
    const keys = order.map((k) => entKey[k]);
    const flags = order.map((k) => entFlag[k]);
    for (let k = 0; k < count; k++) {
      entRow[from + k] = rows[k];
      entKey[from + k] = keys[k];
      entFlag[from + k] = flags[k];
    }
  };

  const pushFrame = (row: number, floor: number, cursor: number): void => {
    top++;
    fRow[top] = row;
    fFloor[top] = floor;
    fCursor[top] = cursor;
    fLast[top] = -1;
    fBase[top] = poolTop;
    for (let c = row + 1; c < subtreeEnd[row]; c = subtreeEnd[c]) {
      const key = endOf(t, c);
      if (kind[c] === SpanKind.Producer) {
        // every child of a Producer is on an async edge; the latest of them sets how far the Producer reaches
        let reach = key;
        for (let d = c + 1; d < subtreeEnd[c]; d = subtreeEnd[d]) {
          const dEnd = endOf(t, d);
          if (dEnd > reach) reach = dEnd;
        }
        if (reach > key) {
          entRow[poolTop] = c;
          entKey[poolTop] = reach;
          entFlag[poolTop++] = 1;
        }
      }
      entRow[poolTop] = c;
      entKey[poolTop] = key;
      entFlag[poolTop++] = 0;
    }
    sortRange(fBase[top], poolTop);
    fPtr[top] = fBase[top];
    fEnd[top] = poolTop;
  };

  /** The part of `(from, to)` that belongs to the frame's span: its own time up to its end, and queue wait after it. */
  const emitGap = (from: number, to: number, nextChild: number): void => {
    if (to <= from) return;
    const s = fRow[top];
    const sEnd = endOf(t, s);
    const waitFrom = from > sEnd ? from : sEnd;
    if (to > waitFrom) emit(fLast[top] >= 0 ? fLast[top] : nextChild >= 0 ? nextChild : s, waitFrom, to, true);
    const selfTo = to < sEnd ? to : sEnd;
    if (selfTo > from) emit(s, from, selfTo, false);
  };

  if (totalMs > 0) pushFrame(root, start[root], endOf(t, root));
  while (top >= 0) {
    const s = fRow[top];
    const floor = fFloor[top];
    const cursor = fCursor[top];
    let chosen = -1;
    let reachedTo = cursor;
    let p = fPtr[top];
    const end = fEnd[top];
    while (p < end) {
      const c = entRow[p];
      const key = entKey[p];
      const flag = entFlag[p];
      p++;
      if (stepped[c] === 1) continue;
      const effectiveStart = start[c] > floor ? start[c] : floor;
      if (effectiveStart >= cursor || key <= effectiveStart) continue;
      if (key > cursor && (flag === 1 || isAsyncEdge(t, c, s))) continue;
      chosen = c;
      reachedTo = key < cursor ? key : cursor;
      break;
    }
    fPtr[top] = p;

    if (chosen < 0) {
      emitGap(floor, cursor, -1);
      poolTop = fBase[top];
      top--;
      if (top >= 0) {
        fCursor[top] = start[s] > fFloor[top] ? start[s] : fFloor[top];
        fLast[top] = s;
      }
      continue;
    }
    emitGap(reachedTo, cursor, chosen);
    stepped[chosen] = 1;
    pushFrame(chosen, start[chosen] > floor ? start[chosen] : floor, reachedTo);
  }

  const count = segRow.length;
  const segments = new Array<CriticalPathSegment>(count);
  for (let k = 0; k < count; k++) {
    const from = count - 1 - k;
    segments[k] = { row: segRow[from], spanId: ids[segRow[from]], from: segFrom[from], to: segTo[from], wait: segWait[from] };
  }
  return { root, segments, totalMs };
}

/** What the time of one span or one queue wait adds up to along the path. */
interface PathGroup {
  /** Row to take the name and service from (for a wait, the consumer). */
  readonly row: number;
  readonly wait: boolean;
  ms: number;
}

/**
 * The `critical-path` finding: where the time of the main root went, by (service, name), with the
 * queue waits as groups of their own. Always present for a trace with spans; severity `info`, since it
 * is a summary, not a problem.
 *
 * @param index - The trace the path was computed for.
 * @param path - Its critical path.
 * @returns The finding, or `null` for an empty trace.
 */
export function criticalPathInsight(index: SpanIndex, path: CriticalPath): Insight | null {
  if (path.root < 0) return null;
  const t = index.table;
  const rootWindow = { t0: t.start[path.root], t1: endOf(t, path.root) };
  const total = path.totalMs;
  const common = { id: 'critical-path', kind: 'critical-path', severity: 'info', title: 'Where the time went', window: rootWindow } as const;

  const groups = new Map<number, PathGroup>();
  const selfOfRow = new Map<number, number>();
  const onPath = new Set<number>();
  const spans: SpanId[] = [];
  let waitMs = 0;
  for (const segment of path.segments) {
    const length = segment.to - segment.from;
    const key = segment.wait ? -1 - groupKey(t, segment.row) : groupKey(t, segment.row);
    const group = groups.get(key);
    if (group) group.ms += length;
    else groups.set(key, { row: segment.row, wait: segment.wait, ms: length });
    if (segment.wait) waitMs += length;
    else selfOfRow.set(segment.row, (selfOfRow.get(segment.row) ?? 0) + length);
    if (!onPath.has(segment.row)) {
      onPath.add(segment.row);
      if (spans.length < MAX_SPANS) spans.push(segment.spanId);
    }
  }

  if (groups.size === 0 || total <= 0) {
    return {
      ...common,
      summary: `The main root ${quote(nameOf(t, path.root))} has no measurable duration, so there is no critical path to show.`,
      spans: [t.ids[path.root]], primary: t.ids[path.root], facts: [['Spans on the path', '0']],
    };
  }

  let primaryRow = path.root;
  let primaryMs = -1;
  for (const [row, ms] of selfOfRow) {
    if (ms > primaryMs || (ms === primaryMs && row < primaryRow)) {
      primaryRow = row;
      primaryMs = ms;
    }
  }

  const ranked = [...groups.entries()].sort((a, b) => b[1].ms - a[1].ms || a[0] - b[0]).map(([, group]) => group);
  const label = (group: PathGroup): string => group.wait
    ? `queue wait before ${quote(nameOf(t, group.row))}`
    : `${quote(nameOf(t, group.row))} (${serviceOf(t, group.row)})`;
  const share = (group: PathGroup): string => `${duration(group.ms)} (${percent(group.ms, total)})`;

  let summary = `The biggest share of the ${duration(total)} is ${label(ranked[0])}: ${share(ranked[0])}.`;
  const next = ranked.slice(1, 3).filter((group) => group.ms / total >= 0.05);
  if (next.length > 0) summary += ` Then ${joinList(next.map((group) => `${label(group)}: ${share(group)}`))}.`;

  const facts: InfoRow[] = ranked.slice(0, 5).map((group): InfoRow => [
    group.wait ? `queue wait before ${nameOf(t, group.row)}` : `${nameOf(t, group.row)} (${serviceOf(t, group.row)})`,
    `${duration(group.ms)} · ${percent(group.ms, total)}`,
  ]);
  facts.push(['Spans on the path', String(onPath.size)]);
  if (waitMs > 0) facts.push(['Waiting in queues', duration(waitMs)]);

  return { ...common, summary, spans, primary: t.ids[primaryRow], facts };
}
