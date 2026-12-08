/**
 * Stages of mapping inference that settle who and when: the timestamp, and the trace id together
 * with the service name.
 *
 * Headless: no DOM, no browser globals.
 */

import { timeCandidates, timeReason } from './candidates-time.ts';
import { lookupCandidatesFor, serviceCandidates, serviceReason, type ServiceCandidate } from './candidates-service.ts';
import { constantIdCandidate, hasOpaqueConstant, serviceSpread, traceCandidateOf, traceReason, traceShortlist, TRUSTED_NAME, type TraceCandidate } from './candidates-trace.ts';
import { emptyChoice, fixedChoice, infoFor, type Context } from './context.ts';
import { alternativesOf, byRank, confidenceOf, DETERMINED, determinedShare, pct } from './scoring.ts';
import type { MappingChoice } from './types.ts';

const SHORTLIST = 4;

/** Confidence of a single opaque value as the trace id when nothing speaks against it. */
const WHOLE_FILE_CONFIDENCE = 0.8;

/** Stage: the timestamp, by how reliably and how finely the values parse. */
export function chooseTime(ctx: Context): string | undefined {
  const { fixed, choices } = ctx;
  if (fixed.timestampField !== undefined) {
    choices.timestampField = fixedChoice(fixed.timestampField);
    return fixed.timestampField;
  }
  // A time field is expected in (nearly) every record; failing that, one in most records is still better than none.
  let candidates = timeCandidates(ctx.infos, 0.9);
  if (candidates.length === 0) candidates = timeCandidates(ctx.infos, 0.5);
  if (candidates.length === 0) {
    choices.timestampField = emptyChoice('no field parses as a time in most records');
    return undefined;
  }
  const [top, ...rest] = candidates;
  if (top.info.p.fillRate < 0.9) {
    ctx.warnings.push(`timestamp-field '${top.path}' is missing in ${pct(1 - top.info.p.fillRate)} of records; those records have no time.`);
  }
  const confidence = confidenceOf(top.score, rest[0]?.score);
  choices.timestampField = {
    path: top.path,
    confidence,
    reason: timeReason(top.info),
    alternatives: alternativesOf(rest, top.score, confidence, (c) => timeReason(c.info)),
    source: 'heuristic',
  };
  if (top.info.p.timeFormat === 'epoch-s') {
    ctx.warnings.push(`timestamp-field '${top.path}' holds epoch seconds, which are read as milliseconds, so the times show as 1970.`);
  }
  return top.path;
}

export interface TraceAndService {
  readonly trace: TraceCandidate | undefined;
  readonly service: ServiceCandidate | undefined;
  /**
   * The trace id is one opaque value in all records (one transaction exported, or a job, or a deployment):
   * the file is shown as one trace, and `inferTransformConfig` checks whether it looks like one flow
   * repeated, in which case it offers a field that splits the repetitions.
   */
  readonly wholeFile: boolean;
  /**
   * When an opaque constant replaced the pick that splits the records: that pick and its choices, used
   * instead if the single trace turns out not to be one tree (the records hold no parent links).
   */
  readonly split?: {
    readonly trace: TraceCandidate;
    readonly service: ServiceCandidate;
    readonly traceChoice: MappingChoice;
    readonly serviceChoice: MappingChoice;
  };
}

/**
 * Stage: trace and service are chosen together, because they constrain each other. A trace id is not a
 * property of the service (if the service fixes its value, it is something else) and it is not one of the
 * values a service name can take (that is a caller).
 */
export function chooseTraceAndService(ctx: Context): TraceAndService {
  const { logs, fixed, infos, byPath, subsetsOf, choices } = ctx;
  const traceFixed = fixed.traceIdField !== undefined;
  const serviceFixed = fixed.serviceNameField !== undefined;

  const serviceList = serviceCandidates(infos, subsetsOf, byPath);
  let services: ServiceCandidate[];
  if (fixed.serviceNameField !== undefined) {
    const path = fixed.serviceNameField;
    const known = serviceList.find((c) => c.path === path);
    const info = infoFor(ctx, path);
    services = [known ?? { path, score: 1, hint: 1, order: info.order, info, lookups: lookupCandidatesFor(info, subsetsOf, byPath) }];
  } else {
    services = serviceList.slice(0, SHORTLIST);
  }
  const traces = (fixed.traceIdField !== undefined ? [infoFor(ctx, fixed.traceIdField)] : traceShortlist(infos, SHORTLIST, logs, ctx.sampled))
    .map((info) => traceCandidateOf(info, logs, ctx.limit));

  // The service that spread is measured against: the best one that is not the trace candidate itself.
  const scoreOf = new Map<string, number>();
  for (const trace of traces) {
    const against = fixed.serviceNameField ?? serviceList.find((s) => s.path !== trace.path)?.path;
    scoreOf.set(trace.path, trace.base + 0.1 * (against === undefined ? 0 : serviceSpread(trace, logs, against)));
  }

  const compatible = (trace: TraceCandidate, service: ServiceCandidate): boolean => {
    if (service.path === trace.path) return false;
    if (traceFixed && serviceFixed) return true;
    if (!traceFixed && subsetsOf.get(service.path)?.includes(trace.path)) return false;
    const traceInfo = byPath.get(trace.path);
    const serviceInfo = byPath.get(service.path);
    return !(traceInfo && serviceInfo && traceInfo.p.distinct >= 2
      && determinedShare(serviceInfo.col.keys, traceInfo.col.keys) >= DETERMINED);
  };

  const pairs: { trace: TraceCandidate; service: ServiceCandidate; total: number }[] = [];
  for (const trace of traces) {
    for (const service of services) {
      if (!compatible(trace, service)) continue;
      pairs.push({
        trace,
        service,
        total: (serviceFixed ? 0 : service.score) + (traceFixed ? 0 : (scoreOf.get(trace.path) ?? 0)),
      });
    }
  }
  pairs.sort((a, b) => {
    const difference = b.total - a.total;
    if (Math.abs(difference) > 1e-9) return difference;
    return byRank(
      { path: a.trace.path, score: 0, hint: a.trace.hint + a.service.hint, order: a.trace.order },
      { path: b.trace.path, score: 0, hint: b.trace.hint + b.service.hint, order: b.trace.order },
    );
  });
  const best = pairs[0];
  const trace = best?.trace ?? (traceFixed ? traces[0] : undefined);
  const service = best?.service ?? (serviceFixed ? services[0] : undefined);

  if (fixed.traceIdField !== undefined) {
    choices.traceIdField = fixedChoice(fixed.traceIdField);
  } else if (best) {
    const rivals = traces
      .filter((t) => t !== best.trace && compatible(t, best.service))
      .map((t) => ({ ...t, score: scoreOf.get(t.path) ?? 0 }))
      .sort(byRank);
    const score = scoreOf.get(best.trace.path) ?? 0;
    const confidence = confidenceOf(score, rivals[0]?.score);
    choices.traceIdField = {
      path: best.trace.path,
      confidence,
      reason: traceReason(best.trace),
      alternatives: alternativesOf(rivals, score, confidence, traceReason),
      source: 'heuristic',
    };
  } else {
    choices.traceIdField = emptyChoice('no field splits the records into traces');
  }

  const serviceChoiceOf = (pair: { trace: TraceCandidate; service: ServiceCandidate }): MappingChoice => {
    if (fixed.serviceNameField !== undefined) return fixedChoice(fixed.serviceNameField);
    const rivals = serviceList.filter((s) => s !== pair.service && (traceFixed || compatible(pair.trace, s)));
    const confidence = confidenceOf(pair.service.score, rivals[0]?.score);
    return {
      path: pair.service.path,
      confidence,
      reason: serviceReason(pair.service),
      alternatives: alternativesOf(rivals, pair.service.score, confidence, serviceReason),
      source: 'heuristic',
    };
  };
  if (fixed.serviceNameField !== undefined) choices.serviceNameField = fixedChoice(fixed.serviceNameField);
  else choices.serviceNameField = best ? serviceChoiceOf(best) : emptyChoice('no field looks like a service name');

  // A name that says "trace id" is believed. Otherwise one opaque id in all records is the trace id: it is
  // one transaction, or a batch of runs under one job id, or requests that all carry a build id, and the
  // values cannot tell these apart. The file is shown as one trace and the split is offered if there is one
  // (see `offerSplit`). A constant that is only a word or a setting (a site, a region, a version) is not an id.
  if (!best || traceFixed || best.trace.hint >= TRUSTED_NAME) return { trace, service, wholeFile: false };
  if (best.trace.groups.keys.length === 1) return { trace, service, wholeFile: hasOpaqueConstant(best.trace.info) };
  const constant = constantIdCandidate(infos, logs, ctx.limit);
  const constantService = constant && services.find((s) => compatible(constant, s));
  if (!constant || !constantService) return { trace, service, wholeFile: false };
  const pair = { trace: constant, service: constantService };
  const split = { ...best, traceChoice: choices.traceIdField, serviceChoice: choices.serviceNameField };
  const earlier = choices.traceIdField;
  const cap = WHOLE_FILE_CONFIDENCE - 0.1;
  choices.traceIdField = {
    path: constant.path,
    confidence: WHOLE_FILE_CONFIDENCE,
    reason: traceReason(constant),
    alternatives: [
      { path: best.trace.path, confidence: Math.min(earlier.confidence, cap), reason: traceReason(best.trace) },
      ...earlier.alternatives
        .filter((a) => a.path !== constant.path)
        .map((a) => ({ ...a, confidence: Math.min(a.confidence, cap) })),
    ].slice(0, 3),
    source: 'heuristic',
  };
  choices.serviceNameField = serviceChoiceOf(pair);
  return { ...pair, wholeFile: true, split };
}
