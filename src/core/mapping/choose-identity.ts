/**
 * Stages of mapping inference that settle who and when: the timestamp, and the trace id together
 * with the service name.
 *
 * Headless: no DOM, no browser globals.
 */

import { timeCandidates, timeReason } from './candidates-time.ts';
import { lookupCandidatesFor, serviceCandidates, serviceReason, type ServiceCandidate } from './candidates-service.ts';
import { serviceSpread, traceCandidateOf, traceReason, traceShortlist, type TraceCandidate } from './candidates-trace.ts';
import { emptyChoice, fixedChoice, infoFor, type Context } from './context.ts';
import { alternativesOf, byRank, confidenceOf, DETERMINED, determinedShare, pct } from './scoring.ts';

const SHORTLIST = 4;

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

  if (fixed.serviceNameField !== undefined) {
    choices.serviceNameField = fixedChoice(fixed.serviceNameField);
  } else if (best) {
    const rivals = serviceList.filter((s) => s !== best.service && (traceFixed || compatible(best.trace, s)));
    const confidence = confidenceOf(best.service.score, rivals[0]?.score);
    choices.serviceNameField = {
      path: best.service.path,
      confidence,
      reason: serviceReason(best.service),
      alternatives: alternativesOf(rivals, best.service.score, confidence, serviceReason),
      source: 'heuristic',
    };
  } else {
    choices.serviceNameField = emptyChoice('no field looks like a service name');
  }
  return { trace, service };
}
