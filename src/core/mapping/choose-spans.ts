/**
 * Stages of mapping inference that settle how records become spans: the span name (by trial run), the
 * grouping of records into spans, the parent lookups and the status code field.
 *
 * Headless: no DOM, no browser globals.
 */

import type { TransformConfig } from '../config.ts';
import type { Trial } from './assess.ts';
import { nameCandidates, type NameCandidate } from './candidates-name.ts';
import type { LookupCandidate } from './candidates-service.ts';
import { statusCandidates, statusReason } from './candidates-status.ts';
import type { TraceCandidate } from './candidates-trace.ts';
import { asList, emptyChoice, fixedChoice, infoFor, type Context } from './context.ts';
import { alternativesOf, byRank, clamp, confidenceOf, DETERMINED, determinedShare, keysOf, pct, plural } from './scoring.ts';
import { linkWeakness, rootShare, type Trialer } from './trials.ts';

const MAX_NAME_TRIALS = 6;

/**
 * A name the service determines (a host per service, a near-constant) gives one span per service, and a
 * coarser grouping always links at least as well in a trial. A name that splits services is preferred
 * unless it links this many times worse.
 */
const COARSE_ADVANTAGE = 2;

/** Share of records whose service the preferred name tells (the most common service for that name). */
const NAME_TELLS_SERVICE = 0.6;

interface Trialled {
  readonly candidate: NameCandidate;
  readonly trial: Trial;
  /** What to minimise: {@link linkWeakness} of the trial. */
  readonly objective: number;
}

/** Stage: the span name, by trial run, among the fields that could be one. */
export function chooseSpanName(
  ctx: Context,
  trialer: Trialer,
  trace: TraceCandidate | undefined,
  serviceField: string,
  lookupFields: readonly string[] | undefined,
  taken: ReadonlySet<string>,
): string | undefined {
  const { fixed, choices } = ctx;
  if (fixed.spanNameField !== undefined) {
    choices.spanNameField = fixedChoice(fixed.spanNameField);
    return fixed.spanNameField;
  }
  const all = nameCandidates(ctx.infos, taken, infoFor(ctx, serviceField).p.distinct);
  // A field that never changes within a trace cannot split the trace into spans (typically a copy of the trace id).
  let traceKeys: string[] | undefined;
  if (trace && trace.groups.keys.length >= 3) {
    const slots = trace.groups.slotOf;
    traceKeys = trace.picked.map((i) => String(slots[i]));
  }
  const varying = traceKeys === undefined
    ? all
    : all.filter((c) => determinedShare(traceKeys, keysOf(trialer.records, c.path)) < DETERMINED);
  const candidates = varying.length > 0 ? varying : all;

  const groupFields = fixed.spanGroupFields === undefined ? undefined : asList(fixed.spanGroupFields);
  const trialled: Trialled[] = candidates.slice(0, MAX_NAME_TRIALS).map((candidate) => {
    const trial = trialer.run(candidate.path, groupFields ?? [serviceField, candidate.path], lookupFields);
    return { candidate, trial, objective: linkWeakness(trial) };
  });
  // Trials within 2% of each other link equally well; then what the values say decides.
  trialled.sort((a, b) => {
    const low = Math.min(a.objective, b.objective);
    if (Math.abs(a.objective - b.objective) > Math.max(1e-9, 0.02 * low)) return a.objective - b.objective;
    return byRank(a.candidate, b.candidate);
  });
  preferSplittingName(trialled, keysOf(trialer.records, serviceField), trialer.records);
  if (trialled.length === 0) {
    choices.spanNameField = emptyChoice('no field looks like a span name');
    return undefined;
  }

  // How good a candidate looks: half what its values say, half how well spans link up in the trial.
  const quality = (t: Trialled): number => 0.5 * clamp(t.candidate.score) + 0.5 * (1 - rootShare(t.trial.spans, t.trial.roots));
  const reasonOf = (t: Trialled): string => {
    const { p } = t.candidate.info;
    const roots = t.trial.traces === 0 ? 0 : t.trial.roots / t.trial.traces;
    const rootText = roots === 1 ? '1 root' : `${roots.toFixed(roots < 10 ? 1 : 0)} roots`;
    return `filled in ${pct(p.fillRate)} of records, ${plural(p.distinct, 'distinct value')}, gives ${plural(t.trial.spans, 'span')} with ${rootText} per trace in a trial run`;
  };
  const [top, ...rest] = trialled;
  const topQuality = quality(top);
  const confidence = confidenceOf(topQuality, rest[0] ? quality(rest[0]) : undefined);
  choices.spanNameField = {
    path: top.candidate.path,
    confidence,
    reason: reasonOf(top),
    alternatives: alternativesOf(
      rest.map((t) => ({ path: t.candidate.path, score: quality(t), hint: t.candidate.hint, order: t.candidate.order, t })),
      topQuality,
      confidence,
      (c) => reasonOf(c.t),
    ),
    source: 'heuristic',
  };
  return top.candidate.path;
}

/**
 * When the best trial is a name the service determines, move the best name that splits services in front
 * of it if it links at most `COARSE_ADVANTAGE` times worse (see there). Sorts `trialled` in place.
 */
function preferSplittingName(trialled: Trialled[], serviceKeys: readonly (string | undefined)[], records: readonly object[]): void {
  const top = trialled[0];
  const splits = (t: Trialled): boolean => determinedShare(serviceKeys, keysOf(records, t.candidate.path)) < DETERMINED;
  if (top === undefined || splits(top)) return;
  // An operation belongs to a service, so its name mostly tells the service; a random pod or worker does not.
  const names = (t: Trialled): boolean => splits(t) && determinedShare(keysOf(records, t.candidate.path), serviceKeys) >= NAME_TELLS_SERVICE;
  const index = trialled.findIndex(names);
  if (index < 0 || trialled[index].objective > COARSE_ADVANTAGE * top.objective) return;
  trialled.unshift(...trialled.splice(index, 1));
}

/** Stage: spans are made of the records of one service and name, or of one service alone if that links better. */
export function chooseGrouping(ctx: Context, trialer: Trialer, serviceField: string, spanNameField: string, lookupFields: readonly string[] | undefined): string[] | undefined {
  const { fixed, choices } = ctx;
  if (fixed.spanGroupFields !== undefined) {
    choices.spanGroupFields = fixedChoice(asList(fixed.spanGroupFields));
    return asList(fixed.spanGroupFields);
  }
  const both = trialer.run(spanNameField, [serviceField, spanNameField], lookupFields);
  const same = serviceField === spanNameField;
  const serviceOnly = same ? both : trialer.run(spanNameField, [serviceField], lookupFields);
  const useBoth = same || rootShare(serviceOnly.spans, serviceOnly.roots) + 0.1 >= rootShare(both.spans, both.roots);
  const groupFields = useBoth ? [serviceField, spanNameField] : [serviceField];
  const chosen = useBoth ? both : serviceOnly;
  choices.spanGroupFields = {
    path: groupFields,
    confidence: useBoth ? 0.8 : 0.6,
    reason: useBoth
      ? `records of one service and span name within a trace are merged into one span: ${plural(chosen.spans, 'span')} from ${plural(trialer.records.length, 'record')}`
      : `records of one service within a trace are merged into one span, because adding the span name left too many spans without a parent: ${plural(chosen.spans, 'span')}`,
    alternatives: [{
      path: useBoth ? [serviceField] : [serviceField, spanNameField],
      confidence: useBoth ? 0.4 : 0.5,
      reason: useBoth ? 'one span per service, however many different operations it logged' : 'one span per service and span name',
    }],
    source: 'heuristic',
  };
  return groupFields;
}

/** Stage: a field whose values are service names links a span to its parent, if it does link spans in a trial run. */
export function chooseLookups(
  ctx: Context,
  trialer: Trialer,
  candidates: readonly LookupCandidate[],
  parentField: string,
  spanNameField: string,
  groupFields: string[] | undefined,
  lookupFields: readonly string[] | undefined,
): string[] | undefined {
  const { fixed, choices } = ctx;
  if (fixed.parentSpanLookupFields !== undefined) {
    choices.parentSpanLookupFields = fixedChoice(asList(fixed.parentSpanLookupFields));
    return asList(fixed.parentSpanLookupFields);
  }
  if (!lookupFields || candidates.length === 0) {
    choices.parentSpanLookupFields = emptyChoice('no field has only values that are service names');
    return undefined;
  }
  const withLookup = trialer.run(spanNameField, groupFields, lookupFields);
  const without = trialer.run(spanNameField, groupFields, undefined);
  if (withLookup.roots >= without.roots) {
    choices.parentSpanLookupFields = emptyChoice('no field links spans to their parents');
    return undefined;
  }
  const [top, ...rest] = candidates;
  const confidence = confidenceOf(clamp(top.score + 0.3), rest[0] ? clamp(rest[0].score + 0.3) : undefined);
  const empty = top.info.p.fillRate < 1 ? ` and it is empty in ${pct(1 - top.info.p.fillRate)} of records` : '';
  choices.parentSpanLookupFields = {
    path: [...lookupFields],
    confidence,
    reason: `every value of '${top.path}' also occurs in '${parentField}'${empty}, so it names the parent service; it links ${plural(withLookup.spans - withLookup.roots, 'span')} to a parent in a trial run`,
    alternatives: alternativesOf(rest, clamp(top.score + 0.3), confidence, (c) => `every value of '${c.path}' also occurs in '${parentField}'`, (c) => [c.path]),
    source: 'heuristic',
  };
  return [...lookupFields];
}

/** Stage: the error code, only a field that looks like one and does not mark most spans as errors. */
export function chooseStatus(ctx: Context, trialer: Trialer, config: TransformConfig): string | undefined {
  const { fixed, choices } = ctx;
  if (fixed.statusCodeField !== undefined) {
    choices.statusCodeField = fixedChoice(fixed.statusCodeField);
    return fixed.statusCodeField;
  }
  // A field that already has another role (trace, service, span name, time, grouping, lookup) is not the status.
  const taken = new Set<string>([
    config.traceIdField, config.serviceNameField, config.spanNameField, config.timestampField,
    ...asList(config.spanGroupFields), ...asList(config.parentSpanLookupFields),
  ]);
  const candidates = statusCandidates(ctx.infos, ctx.sampled, taken);
  for (let i = 0; i < Math.min(candidates.length, 3); i++) {
    const candidate = candidates[i];
    const result = trialer.runConfig({ ...config, statusCodeField: candidate.path });
    const errorRatio = result.spans === 0 ? 0 : result.errors / result.spans;
    // The span-level check: a field that is rare on records can still mark most spans.
    if (errorRatio > 0.5) continue;
    const rest = candidates.slice(i + 1);
    const confidence = confidenceOf(candidate.score, rest[0]?.score);
    choices.statusCodeField = {
      path: candidate.path,
      confidence,
      reason: statusReason(candidate, errorRatio),
      alternatives: alternativesOf(rest, candidate.score, confidence, (c) => statusReason(c)),
      source: 'heuristic',
    };
    return candidate.path;
  }
  choices.statusCodeField = emptyChoice('no field looks like an error code (zero, false or empty unless something failed)');
  return undefined;
}
