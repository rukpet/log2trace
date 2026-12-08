/**
 * Trace candidates for mapping inference: fields that split the records into traces, scored by the
 * size of the groups they make, the shape of their values and how many services each trace spans.
 *
 * Headless: no DOM, no browser globals.
 */

import { getField } from '../transform.ts';
import { groupByField, pickTraces, type Groups } from './assess.ts';
import { isOpaqueId, type Info } from './columns.ts';
import { hintOf } from './hints.ts';
import { byRank, clamp, pct, plural, type Ranked } from './scoring.ts';

export interface TraceCandidate extends Ranked {
  readonly info: Info;
  readonly groups: Groups;
  /** Records for trial runs: whole traces spread over the input. */
  readonly picked: number[];
  /** Score without the part that depends on the service. */
  readonly base: number;
}

function traceEligible(info: Info): boolean {
  const { p } = info;
  if ((p.type !== 'string' && p.type !== 'integer') || p.fillRate < 0.9) return false;
  return !(p.timeShare >= 0.5 || info.levelLike || info.ipLike || info.freeText);
}

/** A trace id with this name hint or more is believed without a trial run (`trace_id`, `correlationId`). */
export const TRUSTED_NAME = 0.85;

/** A different value in (nearly) every record: an event id, not a trace id. */
const UNIQUE = 0.95;

/** How many sample-unique fields are re-checked over all records, at most. */
const MAX_UNIQUE_CHECKS = 8;

/** Distinct values over filled values, counted over all records. */
function fullUniqueRatio(logs: readonly object[], path: string): number {
  const values = new Set<string>();
  let filled = 0;
  for (const record of logs) {
    const value = getField(record, path);
    if (value === undefined || value === '') continue;
    filled++;
    values.add(String(value));
  }
  return filled === 0 ? 0 : values.size / filled;
}

/**
 * Guess before looking at the groups, to decide which few fields are worth grouping the whole input by.
 * A field that is unique in the profile sample is only dropped when it is unique in all records too:
 * on a large input with short traces the sample holds one record per trace, so every sampled trace id
 * differs although each trace has many records.
 */
export function traceShortlist(infos: readonly Info[], count: number, logs: readonly object[], sampled: number): Info[] {
  const ranked = infos
    .filter(traceEligible)
    .map((info) => {
      const hint = hintOf(info.tokens, 'trace');
      const score = 0.4 * info.idShape + 0.3 * hint + (info.p.distinct >= 2 ? 0.3 : 0.15);
      return { path: info.path, score, hint, order: info.order, info };
    })
    .sort(byRank);
  const shortlist: Info[] = [];
  let checks = 0;
  for (const { info } of ranked) {
    if (shortlist.length === count) break;
    if (info.uniqueRatio > UNIQUE && info.p.filled >= 20) {
      if (sampled >= logs.length || checks >= MAX_UNIQUE_CHECKS) continue;
      checks++;
      if (fullUniqueRatio(logs, info.path) > UNIQUE) continue;
    }
    shortlist.push(info);
  }
  return shortlist;
}

function groupSizeScore(groups: Groups, records: number): number {
  const count = groups.keys.length;
  if (count === 1) return 0.6;
  const average = records / count;
  if (average < 1.5) return 0.1;
  const size = average <= 60 ? 1 : clamp(1 - 0.55 * Math.log10(average / 60), 0.2, 1);
  return (count === 2 ? 0.75 : 1) * size;
}

export function traceCandidateOf(info: Info, logs: readonly object[], limit: number): TraceCandidate {
  const groups = groupByField(logs, info.path);
  const hint = hintOf(info.tokens, 'trace');
  // A single value is a believable "one trace per file" only when the name says it is a trace id.
  const grouping = groups.keys.length === 1 && hint >= TRUSTED_NAME ? 0.9 : groupSizeScore(groups, logs.length);
  const base = 0.3 * grouping + 0.3 * info.idShape + 0.3 * hint;
  return { path: info.path, score: base, hint, order: info.order, info, groups, picked: pickTraces(groups, limit), base };
}

/** One value in all records, and it is an opaque identifier (see `isOpaqueId`). */
export function hasOpaqueConstant(info: Info): boolean {
  return info.p.distinct === 1 && isOpaqueId([...info.col.values][0] ?? '');
}

/**
 * The field that is the trace id if the whole file is one trace: one value in all records that is an opaque
 * identifier (`isOpaqueId`: a uuid, hex, a long number, a base64-like token). A constant that is only a
 * word with a digit (a region, a version, a host) is not taken: it is far more likely a setting than the
 * id of a transaction or a job.
 */
export function constantIdCandidate(infos: readonly Info[], logs: readonly object[], limit: number): TraceCandidate | undefined {
  const ranked = infos
    .filter((info) => traceEligible(info) && hasOpaqueConstant(info))
    .map((info) => {
      const hint = hintOf(info.tokens, 'trace');
      return { path: info.path, score: 0.4 * info.idShape + 0.3 * hint, hint, order: info.order, info };
    })
    .sort(byRank);
  for (const { info } of ranked.slice(0, 3)) {
    const candidate = traceCandidateOf(info, logs, limit);
    // The profile sample saw one value; every record has to agree.
    // Trials then run on the first `limit` records, whole and in file order: thinning one trace evenly
    // would cut its spans apart and mislead the span-name trial.
    if (candidate.groups.keys.length === 1) {
      return { ...candidate, picked: Array.from({ length: Math.min(limit, logs.length) }, (_, i) => i) };
    }
  }
  return undefined;
}

/** Average number of distinct services per trace over the picked records, 0..1 (1 = three or more). */
export function serviceSpread(trace: TraceCandidate, logs: readonly object[], servicePath: string): number {
  const perTrace = new Map<number, Set<string>>();
  for (const i of trace.picked) {
    const slot = trace.groups.slotOf[i];
    let services = perTrace.get(slot);
    if (services === undefined) { services = new Set(); perTrace.set(slot, services); }
    services.add(String(getField(logs[i], servicePath) ?? ''));
  }
  if (perTrace.size === 0) return 0;
  let total = 0;
  for (const services of perTrace.values()) total += services.size;
  return clamp((total / perTrace.size - 1) / 2);
}

export function traceReason(trace: TraceCandidate): string {
  const { p } = trace.info;
  const { members, keys } = trace.groups;
  if (keys.length === 1) return `filled in ${pct(p.fillRate)} of records, one value in all of them, so all records form a single trace`;
  let low = Infinity;
  let high = 0;
  for (const m of members) {
    if (m.length < low) low = m.length;
    if (m.length > high) high = m.length;
  }
  return `filled in ${pct(p.fillRate)} of records, ${plural(keys.length, 'distinct value')}, splits records into groups of ${low === high ? low : `${low}-${high}`}`;
}
