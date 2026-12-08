/**
 * One opaque value in all records is the trace id: one transaction, a job whose runs are independent,
 * or requests that all carry a build id look the same in the values. They differ in the trace: one
 * transaction is a tree of short spans, a flow repeated 60 times under one id gives spans that last as
 * long as the whole trace. In that case the field that splits the repetitions is offered, not chosen.
 *
 * Headless: no DOM, no browser globals.
 */

import type { LogEntry, TransformConfig } from '../config.ts';
import { buildSpanIndex } from '../span-index.ts';
import { getField, transformLogs } from '../transform.ts';
import { traceCandidateOf, traceShortlist } from './candidates-trace.ts';
import type { Context } from './context.ts';
import { spansNamingParent } from './orphans.ts';
import { plural, round } from './scoring.ts';
import type { MappingChoice, MappingResult } from './types.ts';

/** The trace is a flow repeated when this share of its spans last at least half as long as the whole trace. */
const WIDE_SPAN = 0.5;
const WIDE_TRACES = 0.5;

/** A split is complete when it leaves fewer orphans than this share of the spans that name a parent (at least 1), and 1.1 roots per trace. */
const ORPHAN_SHARE = 0.05;
const MAX_ROOTS_PER_TRACE = 1.1;

/** One trace in which this share of the spans are roots has no tree in it: the records hold no parent links. */
const NO_TREE_ROOTS = 0.5;

/** A field whose value moves to the next value in order of first appearance this often is a rotation (a worker, a lane), not a trace. */
const ROTATION = 0.8;
const MIN_REVISITS = 3;

/** How many fields that split the records are tried. */
const SPLIT_CANDIDATES = 6;

/** The confidence of one trace that may be a flow repeated: below 0.6, so that it shows as worth checking. */
const REPEATED_CONFIDENCE = 0.55;
const OFFER_CONFIDENCE = 0.5;

/** The trees a config builds from the records, as far as the offer needs to know them. */
interface Trees {
  readonly spans: number;
  readonly traces: number;
  readonly roots: number;
  /** Share of spans that last at least half as long as their trace. */
  readonly wide: number;
}

/** Transform and index the records and measure the trees: size, roots, and how many spans are as long as their trace. */
export function treesOf(records: readonly object[], config: TransformConfig): Trees {
  const index = buildSpanIndex(transformLogs(records as LogEntry[], config));
  const ranges = new Map<string, { min: number; max: number }>();
  for (const { span, startMs, endMs } of index.ordered) {
    const range = ranges.get(span.traceId);
    if (range === undefined) ranges.set(span.traceId, { min: startMs, max: endMs });
    else { if (startMs < range.min) range.min = startMs; if (endMs > range.max) range.max = endMs; }
  }
  let wide = 0;
  for (const { span, startMs, endMs } of index.ordered) {
    const range = ranges.get(span.traceId);
    const length = range === undefined ? 0 : range.max - range.min;
    if (length > 0 && endMs - startMs >= WIDE_SPAN * length) wide++;
  }
  return { spans: index.size, traces: ranges.size, roots: index.roots.length, wide: index.size === 0 ? 0 : wide / index.size };
}

/**
 * How much the value of a field cycles through its values in file order: among the changes to a value seen
 * before, the share that go to the next value in order of first appearance. 1 is a strict rotation (the
 * runner of a job hands runs to worker 0, 1, 2, 3, 0, ...); -1 when there are too few such changes to say.
 */
export function rotationOf(records: readonly object[], path: string): number {
  const order = new Map<string, number>();
  let revisits = 0;
  let cyclic = 0;
  let previous: string | undefined;
  for (const record of records) {
    const value = String(getField(record, path));
    if (!order.has(value)) order.set(value, order.size);
    else if (previous !== undefined && previous !== value) {
      revisits++;
      if (order.get(value) === ((order.get(previous) ?? 0) + 1) % order.size) cyclic++;
    }
    previous = value;
  }
  // With two values every change goes to "the next" one, so a rotation needs three.
  return revisits < MIN_REVISITS || order.size < 3 ? -1 : cyclic / revisits;
}

/** The first `limit` records, whole and in file order: one trace thinned evenly would cut its spans. */
function headOf(ctx: Context): readonly object[] {
  return ctx.logs.length <= ctx.limit ? ctx.logs : ctx.logs.slice(0, ctx.limit);
}

/**
 * Whether one trace over all records forms a tree. It does not when the records hold no parent links:
 * then (nearly) every span is a root, one trace tells nothing, and the field that split the records is better.
 */
export function isOneTree(ctx: Context, config: TransformConfig): boolean {
  const trees = treesOf(headOf(ctx), config);
  // Records of another shape or with a missing caller add roots: a trace with loose ends is still one
  // transaction. Only a trace that is mostly roots has no tree in it.
  return trees.roots <= 1 || trees.roots < NO_TREE_ROOTS * trees.spans;
}

function isComplete(trees: Trees, named: number): boolean {
  const orphans = Math.max(0, trees.roots - (trees.spans - named));
  return orphans < Math.max(1, ORPHAN_SHARE * named) && trees.roots / trees.traces <= MAX_ROOTS_PER_TRACE;
}

/**
 * The result for one trace id that is one opaque value in all records. If the spans of that trace last
 * as long as the trace itself, the file looks like one flow repeated, and a field that splits the
 * repetitions is offered: the one that gives the most traces among those whose trees are complete, that
 * do not rotate through their values in file order and whose own traces are not repetitions again. The trace id stays the
 * constant, with a confidence that marks it as worth checking, the split is the first alternative, and a
 * warning names both. Otherwise (a transaction, or no such field) the result is returned as it is.
 *
 * Trials run on the first `limit` records, whole and in file order, not thinned: a span's length is the
 * time between its records, and thinning a single trace would cut them.
 */
export function offerSplit(ctx: Context, result: MappingResult): MappingResult {
  const config = result.config;
  if (config === null) return result;
  if (treesOf(headOf(ctx), config).wide < WIDE_TRACES) return result;

  // The splits are tried on whole traces spread over the input (as the other trial runs are): the first
  // records of a file in which traces interleave hold a record or two of each.
  let offer: { path: string; traces: number; trees: Trees } | undefined;
  for (const info of traceShortlist(ctx.infos, SPLIT_CANDIDATES, ctx.logs, ctx.sampled)) {
    const { path } = info;
    if (path === config.traceIdField) continue;
    const candidate = traceCandidateOf(info, ctx.logs, ctx.limit);
    const traces = candidate.groups.keys.length;
    if (traces < 2 || (offer && traces <= offer.traces)) continue;
    const picked = candidate.picked.map((i) => ctx.logs[i]);
    const split: TransformConfig = { ...config, traceIdField: path };
    const trees = treesOf(picked, split);
    if (!isComplete(trees, spansNamingParent(picked, split)) || trees.wide >= WIDE_TRACES) continue;
    if (rotationOf(ctx.logs, path) >= ROTATION) continue;
    offer = { path, traces, trees };
  }
  if (offer === undefined) return result;

  const earlier = result.choices.traceIdField;
  const { path, traces, trees } = offer;
  const choice: MappingChoice = {
    ...earlier,
    confidence: Math.min(earlier.confidence, REPEATED_CONFIDENCE),
    reason: `${earlier.reason}; its spans last as long as the trace itself, which looks like one flow repeated`,
    alternatives: [
      {
        path,
        confidence: OFFER_CONFIDENCE,
        reason: `splits the records into ${plural(traces, 'trace')} of complete trees (${round(trees.roots / trees.traces)} root per trace in a trial run)`,
      },
      ...earlier.alternatives.filter((alternative) => alternative.path !== path),
    ].slice(0, 3),
  };
  result.choices.traceIdField = choice;
  result.warnings.push(
    `The records look like ${plural(traces, 'repetition')} of one flow under one '${config.traceIdField}' value, shown as one trace. `
    + `To see each repetition as its own trace, set trace-id-field="${path}".`,
  );
  return result;
}
