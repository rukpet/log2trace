/**
 * Mapping inference: work out a {@link TransformConfig} from the contents of the logs.
 *
 * What a mapping needs to say is which field is the trace id, the service, the span name,
 * the time, and so on. The logs have no span ids, so none of this is written down anywhere;
 * it has to be read from the values:
 *
 * 1. {@link profileLogs} describes every field (fill rate, type, distinct values, parses as
 *    time, which fields are subsets of which).
 * 2. Each field is scored for each role from those facts. Names count only a little, as a
 *    tie-breaker, and only generic vocabulary (trace, service, operation, timestamp, error).
 *    The time field is chosen by how finely and how reliably it parses, never by how nice the
 *    tree looks; the status field only if it looks like an error code (0, false or empty,
 *    otherwise non-zero), never an HTTP status or a text like `OK`.
 * 3. Trace and service are chosen together (a trace id is not a property of a service); the span
 *    name is chosen by a trial run through `transformLogs` and `buildSpanIndex`, preferring the
 *    candidate under which spans link into trees (the fewest roots).
 *
 * Headless: no DOM, no browser globals.
 */

import type { FieldValue, SpanKindRule, TransformConfig } from '../config.ts';
import { getField } from '../transform.ts';
import { assessMapping, groupByField, pickTraces, runTrial, type Groups, type MappingQuality, type Trial } from './assess.ts';
import { DEFAULT_SAMPLE_SIZE, profileData, type Column, type FieldProfile, type TimeFormat } from './profile.ts';

/** The parts of a mapping that inference decides, one per field of a {@link TransformConfig} that has a meaning to infer. */
export type MappingRole =
  | 'traceIdField' | 'serviceNameField' | 'spanNameField' | 'timestampField'
  | 'spanGroupFields' | 'parentSpanLookupFields' | 'statusCodeField';

/** All roles, in the order the mapping is usually written. */
export const MAPPING_ROLES: readonly MappingRole[] = [
  'traceIdField', 'serviceNameField', 'spanNameField', 'timestampField',
  'spanGroupFields', 'parentSpanLookupFields', 'statusCodeField',
];

/** Where a choice came from: set by the caller, worked out by the heuristics, or suggested by a model. */
export type MappingSource = 'fixed' | 'heuristic' | 'model';

/** A field that was considered for a role and not chosen. */
export interface MappingAlternative {
  /** The field (a list for `spanGroupFields` and `parentSpanLookupFields`). */
  path: string | string[];
  /** How sure the inference would have been about it, 0..1; below the chosen field's. */
  confidence: number;
  /** Why it fits, in one sentence. */
  reason: string;
}

/** The decision for one role. */
export interface MappingChoice {
  /** The field; a list for `spanGroupFields` and `parentSpanLookupFields`; `null` when an optional role has no fit. */
  path: string | string[] | null;
  /** How sure the inference is, 0..1. Close competitors lower it. */
  confidence: number;
  /** Why this field, in one plain sentence. */
  reason: string;
  /** The runners-up, best first, at most three. */
  alternatives: MappingAlternative[];
  /** Who made the decision. */
  source: MappingSource;
}

/** The outcome of {@link inferTransformConfig}. */
export interface MappingResult {
  /** The mapping, ready for `transformLogs`; `null` when trace, service, span name or timestamp could not be inferred. */
  config: TransformConfig | null;
  /** The decision, confidence and reason for each of the {@link MAPPING_ROLES}. */
  choices: Record<MappingRole, MappingChoice>;
  /** How the mapping performed in a trial run; `null` when there is no config. */
  quality: MappingQuality | null;
  /** Things worth a second look, in plain English (a status field that marks every span as an error, unparsed times). */
  warnings: string[];
  /**
   * Span kind rules a language model suggested and validation accepted (see `inferWithAdvisor`); they are
   * also in `config.spanKindRules`. Heuristic inference never sets this.
   */
  spanKinds?: {
    /** The rules, one field and value each. */
    rules: SpanKindRule[];
    /** Why, in the model's words. */
    reason: string;
    /** Always `model` today. */
    source: MappingSource;
  };
}

/** Options of {@link inferTransformConfig}. */
export interface InferOptions {
  /** Fields that are already decided. They are copied into the config unchanged and the rest is inferred around them. */
  fixed?: Partial<TransformConfig>;
  /**
   * How many records inference looks at (default 2000): the field profile reads that many records spread
   * over the input, and trial runs use whole traces up to that many records. When the input is larger,
   * `quality.sampled` is `true`.
   */
  sampleSize?: number;
}

// ---------------------------------------------------------------------------
// Vocabulary: generic words only, used as a weak prior and a tie-breaker.
// ---------------------------------------------------------------------------

type HintRole = 'trace' | 'service' | 'name' | 'time' | 'status' | 'lookup';

const HINTS: Record<HintRole, Record<string, number>> = {
  trace: { trace: 1, correlation: 1, corr: 0.8, request: 0.6, req: 0.6, tid: 0.6, session: 0.5, transaction: 0.5, txn: 0.5, activity: 0.4, flow: 0.3 },
  service: { service: 1, microservice: 1, svc: 0.9, application: 0.8, app: 0.7, component: 0.6, program: 0.4, daemon: 0.4, system: 0.4, module: 0.3, logger: 0.3, source: 0.25, process: 0.2 },
  name: { operation: 1, action: 0.9, op: 0.8, method: 0.8, endpoint: 0.7, route: 0.6, span: 0.6, function: 0.6, func: 0.6, event: 0.5, handler: 0.5, command: 0.5, step: 0.4, task: 0.4, activity: 0.4, name: 0.25 },
  time: { time: 1, timestamp: 1, ts: 1, datetime: 1, date: 0.8, occurred: 0.7, created: 0.6, when: 0.6, instant: 0.6, epoch: 0.6, logged: 0.5, at: 0.35 },
  status: { error: 1, errno: 1, err: 0.9, fail: 0.8, failed: 0.8, failure: 0.8, exception: 0.8, fault: 0.7, code: 0.5, status: 0.4, result: 0.3 },
  lookup: { parent: 1, caller: 1, calling: 1, initiating: 1, initiator: 1, invoker: 1, upstream: 0.8, origin: 0.6, from: 0.5, requester: 0.5, source: 0.4, client: 0.3 },
};

/** Words that say a field is something else than the role it resembles (`service.region` is not the service). */
const ANTI: Record<HintRole, readonly string[]> = {
  trace: ['span', 'parent', 'message', 'msg', 'user', 'customer'],
  service: ['region', 'zone', 'version', 'level', 'severity', 'host', 'machine', 'ip', 'port'],
  name: ['id', 'version', 'level', 'severity'],
  time: [],
  status: [],
  lookup: [],
};

/** Values that make a field a log level, which is neither a service nor a span name. */
const LEVEL_WORDS = new Set([
  'trace', 'debug', 'info', 'information', 'notice', 'warn', 'warning', 'error', 'err', 'fatal',
  'critical', 'crit', 'severe', 'verbose', 'emerg', 'emergency', 'alert', 'panic',
  't', 'd', 'i', 'w', 'e', 'f', 'v', 'c', 'n',
]);

const WORD_BOUNDARY = /[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/;

function tokensOf(path: string): string[] {
  return path.split(WORD_BOUNDARY).filter(Boolean).map((token) => token.toLowerCase());
}

function hintOf(tokens: readonly string[], role: HintRole): number {
  const table = HINTS[role];
  let best = 0;
  for (const token of tokens) {
    const weight = table[token];
    if (weight !== undefined && weight > best) best = weight;
  }
  if (best === 0) return 0;
  if (role === 'trace' && tokens.includes('id')) best = Math.min(1, best + 0.15);
  if (ANTI[role].some((word) => tokens.includes(word))) best *= 0.3;
  return best;
}

// ---------------------------------------------------------------------------
// Field facts
// ---------------------------------------------------------------------------

/** A field with everything the role scorers want to know about it. */
interface Info {
  readonly path: string;
  readonly col: Column;
  readonly p: FieldProfile;
  /** Position among the fields, to break ties towards the earlier one. */
  readonly order: number;
  readonly tokens: readonly string[];
  /** The values are log levels (`INFO`, `E`, ...). */
  readonly levelLike: boolean;
  /** The values are IP addresses. */
  readonly ipLike: boolean;
  /** The values are numbers written as text. */
  readonly numericText: boolean;
  /** The values are sentences: long, with spaces, mostly different in every record. */
  readonly freeText: boolean;
  /** 0..1: how much the values look like identifiers (uuid, hex, long number, code with digits). */
  readonly idShape: number;
  /** Distinct values over filled values: 1 means a different value in every record. */
  readonly uniqueRatio: number;
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/;
const IPV6 = /^[0-9a-f:]{6,39}$/i;
const NUMERIC = /^-?\d+(?:\.\d+)?$/;
const HEX = /^[0-9a-f-]+$/i;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_:.-]*$/;

function idShapeOfValue(value: string): number {
  if (value.length < 6 || value.length > 64 || /\s/.test(value) || IPV4.test(value)) return 0;
  if (/^\d+$/.test(value)) return value.length >= 7 ? 0.8 : 0;
  if (value.length >= 8 && HEX.test(value) && /\d/.test(value) && /[a-f-]/i.test(value)) return 1;
  if (TOKEN.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value)) return 0.35;
  return 0;
}

/** A few distinct values spread across the set, to judge a field by without reading all of them. */
function probeValues(values: ReadonlySet<string>, count: number): string[] {
  const all = [...values];
  if (all.length <= count) return all;
  const picked: string[] = [];
  for (let i = 0; i < count; i++) picked.push(all[Math.floor((i * all.length) / count)]);
  return picked;
}

function infoOf(col: Column, order: number): Info {
  const p = col.profile;
  const probe = probeValues(col.values, 40);
  let levels = 0;
  let ips = 0;
  let numeric = 0;
  let spaces = 0;
  let length = 0;
  let shape = 0;
  for (const value of probe) {
    if (LEVEL_WORDS.has(value.toLowerCase())) levels++;
    if (IPV4.test(value) || (value.includes(':') && IPV6.test(value))) ips++;
    if (NUMERIC.test(value)) numeric++;
    if (/\s/.test(value)) spaces++;
    length += value.length;
    shape += idShapeOfValue(value);
  }
  const size = Math.max(1, probe.length);
  const uniqueRatio = p.filled === 0 ? 0 : p.distinct / p.filled;
  const averageLength = length / size;
  const idShape = shape / size;
  // Long values that differ in nearly every record are text, unless they look like identifiers (a trace id
  // is unique in a sample of a large input with short traces).
  const freeText = p.type === 'string' && averageLength > 20
    && ((spaces / size >= 0.5 && uniqueRatio > 0.3) || (uniqueRatio > 0.9 && p.filled >= 20 && idShape < 0.5));
  return {
    path: p.path,
    col,
    p,
    order,
    tokens: tokensOf(p.path),
    levelLike: p.type === 'string' && probe.length > 0 && levels / size >= 0.8,
    ipLike: probe.length > 0 && ips / size >= 0.8,
    numericText: p.type === 'string' && probe.length > 0 && numeric / size >= 0.9,
    freeText,
    idShape,
    uniqueRatio,
  };
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

interface Ranked {
  readonly path: string;
  readonly score: number;
  readonly hint: number;
  readonly order: number;
}

/** Best first: higher score, then the name hint, then the shorter path, then the earlier field. */
function byRank(a: Ranked, b: Ranked): number {
  const difference = b.score - a.score;
  if (Math.abs(difference) > 1e-9) return difference;
  if (a.hint !== b.hint) return b.hint - a.hint;
  if (a.path.length !== b.path.length) return a.path.length - b.path.length;
  return a.order - b.order;
}

function clamp(value: number, low = 0, high = 1): number {
  return Math.max(low, Math.min(high, value));
}

/** How sure to be about the top of a ranking: its own score, and how far it is ahead of the runner-up. */
function confidenceOf(score: number, runnerUp: number | undefined): number {
  const margin = runnerUp === undefined ? Math.min(score, 0.3) : score - runnerUp;
  let confidence = 0.3 + 0.4 * score + 0.8 * margin;
  if (runnerUp !== undefined && margin < 0.02) confidence = Math.min(confidence, 0.6);
  return round(clamp(confidence, 0.05, 0.98));
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function pct(share: number): string {
  return `${Math.round(share * 100)}%`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

// ---------------------------------------------------------------------------
// Functional dependency: does the value of one field fix the value of another?
// ---------------------------------------------------------------------------

/** Share of rows whose second value is the most common one for their first value (1 = the first determines the second). */
function determinedShare(first: ArrayLike<string | undefined>, second: ArrayLike<string | undefined>): number {
  const counts = new Map<string, Map<string, number>>();
  let rows = 0;
  for (let i = 0; i < first.length; i++) {
    const a = first[i];
    if (a === undefined) continue;
    rows++;
    const b = second[i] ?? '';
    let inner = counts.get(a);
    if (inner === undefined) { inner = new Map(); counts.set(a, inner); }
    inner.set(b, (inner.get(b) ?? 0) + 1);
  }
  if (rows === 0) return 0;
  let agreeing = 0;
  for (const inner of counts.values()) {
    let top = 0;
    for (const count of inner.values()) if (count > top) top = count;
    agreeing += top;
  }
  return agreeing / rows;
}

const DETERMINED = 0.98;

function keysOf(records: readonly object[], path: string): (string | undefined)[] {
  return records.map((record) => {
    const value = getField(record, path);
    return value === undefined || value === '' ? undefined : String(value);
  });
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

const TIME_LABELS: Record<TimeFormat, string> = {
  iso: 'ISO 8601 time',
  dmy: 'day/month/year time',
  rfc: 'RFC 2822 time',
  'epoch-s': 'epoch seconds',
  'epoch-ms': 'epoch milliseconds',
  'epoch-us': 'epoch microseconds',
  'epoch-ns': 'epoch nanoseconds',
};

interface TimeCandidate extends Ranked {
  readonly info: Info;
}

function timeCandidates(infos: readonly Info[], minFill: number): TimeCandidate[] {
  const found: TimeCandidate[] = [];
  for (const info of infos) {
    const { p } = info;
    if (p.timeShare < 0.9 || p.fillRate < minFill || p.type === 'boolean' || p.type === 'array') continue;
    const hint = hintOf(info.tokens, 'time');
    // Seconds cannot be told from other 10-digit numbers by value; only a time-like name vouches for them.
    if (p.timeFormat === 'epoch-s' && hint < 0.5) continue;
    const resolution = Math.min(1, p.distinct / Math.max(1, p.filled));
    const score = p.timeShare * (0.55 + 0.45 * resolution) * (p.timeFormat === 'epoch-s' ? 0.7 : 1);
    found.push({ path: p.path, score, hint, order: info.order, info });
  }
  return found.sort(byRank);
}

function timeReason(info: Info): string {
  const { p } = info;
  const format = p.timeFormat ? TIME_LABELS[p.timeFormat] : 'time';
  return `${pct(p.timeShare)} of records parse as ${format}, ${plural(p.distinct, 'distinct value')}`
    + (p.timeResolution ? ` (down to the ${p.timeResolution})` : '');
}

// ---------------------------------------------------------------------------
// Service, lookups
// ---------------------------------------------------------------------------

interface LookupCandidate extends Ranked {
  readonly info: Info;
}

interface ServiceCandidate extends Ranked {
  readonly info: Info;
  /** Fields whose values all occur among this field's values, best parent-lookup first. */
  readonly lookups: LookupCandidate[];
}

/** Fields that only take values the given field also takes: likely names of a parent span's service. */
function lookupCandidatesFor(
  parent: Info,
  subsetsOf: ReadonlyMap<string, readonly string[]>,
  byPath: ReadonlyMap<string, Info>,
): LookupCandidate[] {
  const found: LookupCandidate[] = [];
  for (const path of subsetsOf.get(parent.path) ?? []) {
    const info = byPath.get(path);
    if (!info || info === parent) continue;
    const { p } = info;
    if (p.type !== 'string' || p.timeShare >= 0.5 || info.levelLike || info.numericText || info.ipLike || info.freeText) continue;
    if (info.idShape >= 0.8 || p.distinct < 2) continue;
    // A copy of the service itself says nothing about a parent.
    const mirrors = info.col.keys.every((key, i) => key === undefined || key === parent.col.keys[i]);
    if (mirrors && p.fillRate >= parent.p.fillRate) continue;
    const hint = hintOf(info.tokens, 'lookup');
    const coverage = clamp(p.distinct / Math.max(1, parent.p.distinct));
    // Roots have no caller, so a real lookup field is empty on at least some records.
    const score = 0.45 * hint + 0.35 * (1 - p.fillRate) + 0.2 * coverage;
    found.push({ path, score, hint, order: info.order, info });
  }
  return found.sort(byRank);
}

function serviceEligible(info: Info): boolean {
  const { p } = info;
  if (p.type !== 'string' || p.fillRate < 0.9 || p.distinct < 1) return false;
  if (p.timeShare >= 0.5 || info.levelLike || info.ipLike || info.numericText || info.freeText) return false;
  // One service in all the records is possible, but a constant is only believed if its name says service.
  if (p.distinct === 1) return hintOf(info.tokens, 'service') >= 0.5;
  return p.distinct <= 300 && (p.distinct <= p.filled * 0.5 || p.filled < 20);
}

function serviceCandidates(
  infos: readonly Info[],
  subsetsOf: ReadonlyMap<string, readonly string[]>,
  byPath: ReadonlyMap<string, Info>,
): ServiceCandidate[] {
  const found: ServiceCandidate[] = [];
  for (const info of infos) {
    if (!serviceEligible(info)) continue;
    const lookups = lookupCandidatesFor(info, subsetsOf, byPath);
    const hint = hintOf(info.tokens, 'service');
    // Few distinct values is typical for a service; a subset-of relation is the strongest evidence.
    const cardinality = info.p.distinct === 1 ? 0.3 : clamp(1 - Math.log10(info.p.distinct) / 2.5, 0.1, 1);
    const score = 0.35 * cardinality + 0.3 * (lookups.length > 0 ? 1 : 0) + 0.2 * hint + 0.15 * (1 - info.idShape);
    found.push({ path: info.path, score, hint, order: info.order, info, lookups });
  }
  return found.sort(byRank);
}

function serviceReason(candidate: ServiceCandidate): string {
  const { p } = candidate.info;
  let reason = `filled in ${pct(p.fillRate)} of records, ${plural(p.distinct, 'distinct value')}`;
  const lookup = candidate.lookups[0];
  if (lookup) reason += `; every value of '${lookup.path}' also occurs here, so it can name the parent service`;
  return reason;
}

// ---------------------------------------------------------------------------
// Trace
// ---------------------------------------------------------------------------

interface TraceCandidate extends Ranked {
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
function traceShortlist(infos: readonly Info[], count: number, logs: readonly object[], sampled: number): Info[] {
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

function traceCandidateOf(info: Info, logs: readonly object[], limit: number): TraceCandidate {
  const groups = groupByField(logs, info.path);
  const hint = hintOf(info.tokens, 'trace');
  // A single value is a believable "one trace per file" only when the name says it is a trace id.
  const grouping = groups.keys.length === 1 && hint >= 0.85 ? 0.9 : groupSizeScore(groups, logs.length);
  const base = 0.3 * grouping + 0.3 * info.idShape + 0.3 * hint;
  return { path: info.path, score: base, hint, order: info.order, info, groups, picked: pickTraces(groups, limit), base };
}

/** Average number of distinct services per trace over the picked records, 0..1 (1 = three or more). */
function serviceSpread(trace: TraceCandidate, logs: readonly object[], servicePath: string): number {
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

function traceReason(trace: TraceCandidate): string {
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

// ---------------------------------------------------------------------------
// Span name
// ---------------------------------------------------------------------------

interface NameCandidate extends Ranked {
  readonly info: Info;
}

function nameCandidates(infos: readonly Info[], taken: ReadonlySet<string>, serviceDistinct: number): NameCandidate[] {
  const found: NameCandidate[] = [];
  for (const info of infos) {
    const { p } = info;
    if (taken.has(info.path) || p.type !== 'string' || p.fillRate < 0.9 || p.distinct < 2) continue;
    if (p.timeShare >= 0.5 || info.levelLike || info.ipLike || info.numericText || info.freeText) continue;
    if (!(p.distinct <= p.filled * 0.6 || p.filled < 20)) continue;
    const hint = hintOf(info.tokens, 'name');
    const score = 0.35 * (p.distinct >= serviceDistinct ? 1 : 0.3) + 0.3 * hint + 0.2 * (1 - info.idShape) + 0.15 * (p.distinct <= 200 ? 1 : 0.3);
    found.push({ path: p.path, score, hint, order: info.order, info });
  }
  return found.sort(byRank);
}

/** A trial's weakness: the share of spans that have no parent. Lower is better. */
function rootShare(spans: number, roots: number): number {
  return spans === 0 ? 1 : roots / spans;
}

/**
 * What the span-name trial minimises: the share of spans without a parent times the roots per trace.
 * The share alone rewards a field that splits spans (a random field adds spans faster than roots); roots
 * per trace alone rewards a coarse field that merges them (a field fixed by the service gives one span
 * per service). The product penalises both.
 */
function linkWeakness(trial: Trial): number {
  if (trial.spans === 0 || trial.traces === 0) return Infinity;
  return (trial.roots / trial.spans) * (trial.roots / trial.traces);
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

interface StatusCandidate extends Ranked {
  readonly info: Info;
  /** Share of sampled records that carry an error value. */
  readonly errorShare: number;
  readonly errorValues: number;
}

/** Same test as the transform's: a value other than 0, '0', '' and false is an error. */
function isErrorValue(value: string | number | boolean | undefined): boolean {
  return value !== undefined && value !== null && value !== 0 && value !== '0' && value !== '' && value !== false;
}

function statusCandidates(infos: readonly Info[], records: number, taken: ReadonlySet<string>): StatusCandidate[] {
  const found: StatusCandidate[] = [];
  for (const info of infos) {
    const { p, col } = info;
    if (taken.has(p.path) || p.type === 'array' || p.timeShare >= 0.5) continue;
    let errors = 0;
    let zeros = 0;
    const values = new Set<string>();
    for (let i = 0; i < col.raw.length; i++) {
      const value = col.raw[i];
      if (isErrorValue(value)) { errors++; values.add(col.keys[i] ?? ''); }
      else if (value !== undefined) zeros++; // an explicit 0, '0', false or '': "no error" written down
    }
    if (errors === 0 || records === 0) continue;
    const errorShare = errors / records;
    // The trap: a field that is non-zero on most records marks most spans as errors. Text that is
    // there on most records (OK, INFO, a message) is never a code.
    if (errorShare > 0.5 || info.levelLike || (p.type === 'string' && p.fillRate > 0.5)) continue;
    const hint = hintOf(info.tokens, 'status');
    // Without a name that says error or code, being mostly zero is not enough: flags (`cache_hit`),
    // counters (`retries`) and sparse ids are too. Then only a field that says "no error" explicitly
    // (0, false or "") on most records, is rarely set, and holds short codes counts as an error code.
    const shortCodes = p.examples.every((example) => example.length <= 12);
    if (hint < 0.3 && (zeros / records < 0.5 || errorShare > 0.2 || (p.type === 'string' && (!shortCodes || info.freeText)))) continue;
    const typeScore = p.type === 'string' ? (shortCodes ? 0.6 : 0.25) : 1;
    const plausible = errorShare <= 0.3 ? 1 : (0.5 - errorShare) / 0.2;
    // A code field says "no error" with an explicit 0 or false; other sparse fields are simply absent.
    const score = 0.25 * typeScore + 0.2 * plausible + 0.25 * hint + 0.15 * p.fillRate + 0.15 * (zeros / records);
    found.push({ path: p.path, score, hint, order: info.order, info, errorShare, errorValues: values.size });
  }
  return found.sort(byRank);
}

function statusReason(candidate: StatusCandidate, errorRatio?: number): string {
  const rest = candidate.info.p.type === 'boolean' ? 'true' : 'non-zero';
  let reason = `zero, false or empty in ${pct(1 - candidate.errorShare)} of records and ${rest} in the rest (${plural(candidate.errorValues, 'distinct value')})`;
  if (errorRatio !== undefined) reason += `; marks ${pct(errorRatio)} of spans as errors`;
  return reason;
}

// ---------------------------------------------------------------------------
// The inference
// ---------------------------------------------------------------------------

function asList(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return typeof value === 'string' ? [value] : [...value];
}

function emptyChoice(reason: string): MappingChoice {
  return { path: null, confidence: 0, reason, alternatives: [], source: 'heuristic' };
}

function emptyChoices(reason: string): Record<MappingRole, MappingChoice> {
  const choices = {} as Record<MappingRole, MappingChoice>;
  for (const role of MAPPING_ROLES) choices[role] = emptyChoice(reason);
  return choices;
}

function fixedChoice(path: string | string[]): MappingChoice {
  return { path: Array.isArray(path) ? [...path] : path, confidence: 1, reason: 'set explicitly', alternatives: [], source: 'fixed' };
}

/** An empty column, for a field that the caller named but that does not occur in the sample. */
function emptyColumn(path: string): Column {
  const profile: FieldProfile = { path, type: 'string', filled: 0, fillRate: 0, distinct: 0, timeShare: 0, examples: [] };
  return { path, raw: [], keys: [], profile, values: new Set() };
}

/** Everything the stages of the inference share. */
interface Context {
  readonly logs: readonly object[];
  readonly fixed: Partial<TransformConfig>;
  readonly infos: readonly Info[];
  readonly byPath: ReadonlyMap<string, Info>;
  readonly subsetsOf: ReadonlyMap<string, readonly string[]>;
  /** Records in the profile sample. */
  readonly sampled: number;
  /** How many records a trial run uses at most. */
  readonly limit: number;
  readonly choices: Record<MappingRole, MappingChoice>;
  readonly warnings: string[];
}

function infoFor(ctx: Context, path: string): Info {
  return ctx.byPath.get(path) ?? infoOf(emptyColumn(path), ctx.infos.length);
}

const SHORTLIST = 4;
const MAX_NAME_TRIALS = 6;

/** The runners-up of a ranking as alternatives: at most three, each below the winner's confidence. */
function alternativesOf<T extends Ranked>(
  ranked: readonly T[],
  winnerScore: number,
  winnerConfidence: number,
  reason: (candidate: T) => string,
  path: (candidate: T) => string | string[] = (candidate) => candidate.path,
): MappingAlternative[] {
  const result: MappingAlternative[] = [];
  for (const candidate of ranked) {
    if (result.length === 3) break;
    const share = clamp(candidate.score / Math.max(winnerScore, 1e-9));
    if (share < 0.5) continue; // not a real contender
    const confidence = round(Math.min(winnerConfidence - 0.01, winnerConfidence * share * 0.95));
    result.push({ path: path(candidate), confidence: Math.max(0, confidence), reason: reason(candidate) });
  }
  return result;
}

/** Stage: the timestamp, by how reliably and how finely the values parse. */
function chooseTime(ctx: Context): string | undefined {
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

interface TraceAndService {
  readonly trace: TraceCandidate | undefined;
  readonly service: ServiceCandidate | undefined;
}

/**
 * Stage: trace and service are chosen together, because they constrain each other. A trace id is not a
 * property of the service (if the service fixes its value, it is something else) and it is not one of the
 * values a service name can take (that is a caller).
 */
function chooseTraceAndService(ctx: Context): TraceAndService {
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

/** Runs trial transforms on a fixed set of records with the fields decided so far. */
interface Trialer {
  readonly records: readonly object[];
  run(spanNameField: string, groupFields: string[] | undefined, lookups: readonly string[] | undefined): Trial;
  runConfig(config: TransformConfig): Trial;
}

/**
 * Trials run on the records cut down to the fields the config reads: the transform copies every field
 * of a record into the span, which on wide records (hundreds of fields) costs far more than the trial
 * itself. Each field is read once per trialer and reused by every trial.
 */
function trialerOf(records: readonly object[], base: Pick<TransformConfig, 'traceIdField' | 'serviceNameField' | 'timestampField'>): Trialer {
  const columns = new Map<string, FieldValue[]>();
  const column = (path: string): FieldValue[] => {
    let values = columns.get(path);
    if (values === undefined) {
      values = records.map((record) => getField(record, path));
      columns.set(path, values);
    }
    return values;
  };
  const runConfig = (config: TransformConfig): Trial => {
    const paths = new Set<string>([
      config.traceIdField, config.serviceNameField, config.spanNameField, config.timestampField,
      ...asList(config.spanGroupFields), ...asList(config.parentSpanLookupFields),
    ]);
    for (const extra of [config.statusCodeField, config.endTimeField, config.spanIdField, config.parentSpanIdField]) {
      if (extra) paths.add(extra);
    }
    const read = [...paths].map((path) => [path, column(path)] as const);
    // A path is stored as one (possibly dotted) key; `getField` finds it through its dotted-key fallback.
    const projected = records.map((_, i) => {
      const record: Record<string, FieldValue> = {};
      for (const [path, values] of read) if (values[i] !== undefined) record[path] = values[i];
      return record;
    });
    return runTrial(projected, config);
  };
  return {
    records,
    runConfig,
    run: (spanNameField, groupFields, lookups) => runConfig({
      ...base,
      spanNameField,
      ...(groupFields ? { spanGroupFields: groupFields } : {}),
      ...(lookups && lookups.length > 0 ? { parentSpanLookupFields: [...lookups] } : {}),
    }),
  };
}

interface Trialled {
  readonly candidate: NameCandidate;
  readonly trial: Trial;
  /** What to minimise: {@link linkWeakness} of the trial. */
  readonly objective: number;
}

/** Stage: the span name, by trial run, among the fields that could be one. */
function chooseSpanName(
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

/** Stage: spans are made of the records of one service and name, or of one service alone if that links better. */
function chooseGrouping(ctx: Context, trialer: Trialer, serviceField: string, spanNameField: string, lookupFields: readonly string[] | undefined): string[] | undefined {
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
function chooseLookups(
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
function chooseStatus(ctx: Context, trialer: Trialer, config: TransformConfig): string | undefined {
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

/** No config: report what was decided and why the rest could not be. */
function giveUp(ctx: Context): MappingResult {
  const { fixed, choices, warnings } = ctx;
  for (const role of MAPPING_ROLES) {
    const value = fixed[role];
    if (value === undefined || choices[role].path !== null) continue;
    choices[role] = fixedChoice(typeof value === 'string' && role !== 'spanGroupFields' && role !== 'parentSpanLookupFields' ? value : asList(value));
  }
  // The span name is only tried once trace, service and timestamp are settled, so name it only then.
  const labels: Partial<Record<MappingRole, string>> = { traceIdField: 'trace id', serviceNameField: 'service', timestampField: 'timestamp' };
  let missing = MAPPING_ROLES.filter((role) => labels[role] !== undefined && choices[role].path === null).map((role) => labels[role]);
  if (missing.length === 0) missing = ['span name'];
  warnings.push(`No mapping could be inferred: no field fits as ${missing.join(', ')}.`);
  return { config: null, choices, quality: null, warnings };
}

/**
 * Work out how to turn these logs into traces.
 *
 * Reads the values of the fields (a deterministic sample of up to `sampleSize` records), scores
 * every field for every role, and settles the choices that depend on each other with a trial run
 * through `transformLogs` and `buildSpanIndex`. A field passed in `options.fixed` is never
 * changed: the others are inferred around it (a fixed trace field narrows what the service can
 * be, and so on), and fields of the config that are not mapping roles (`spanKindRules`,
 * `endTimeField`, ...) are passed through untouched.
 *
 * The result says, for each role, what was chosen, how sure the inference is, one plain
 * sentence of why, the runners-up and whether the choice was fixed or inferred. It is
 * deterministic: the same records and options always give the same result, and ties are broken
 * towards a name hint, then the shorter and earlier path.
 *
 * When trace id, service, span name or timestamp cannot be inferred the config is `null` and
 * there is a warning. The status field is optional: it is chosen only if a field looks like an
 * error code (zero, false or empty on most records), so a field with HTTP codes or a text such as
 * `OK` is never taken.
 *
 * @param logs - The log records, as parsed JSON.
 * @param options - Fields to keep fixed and the profile sample size.
 * @returns The config (or `null`), the per-role choices, the quality of a trial run and warnings.
 *
 * @example
 * ```ts
 * const result = inferTransformConfig(logs, { fixed: { traceIdField: 'trace.id' } });
 * if (result.config) showTrace(transformLogs(logs, result.config));
 * ```
 */
export function inferTransformConfig(logs: readonly object[], options: InferOptions = {}): MappingResult {
  if (logs.length === 0) {
    return {
      config: null,
      choices: emptyChoices('there are no log records'),
      quality: null,
      warnings: ['There are no log records to infer a mapping from.'],
    };
  }

  const sampleSize = Math.max(1, Math.floor(options.sampleSize ?? DEFAULT_SAMPLE_SIZE));
  const data = profileData(logs, sampleSize);
  const infos: Info[] = [];
  const byPath = new Map<string, Info>();
  for (const column of data.columns.values()) {
    const info = infoOf(column, infos.length);
    infos.push(info);
    byPath.set(info.path, info);
  }
  const subsetsOf = new Map<string, string[]>();
  for (const { sub, of } of data.profile.subsets) {
    const list = subsetsOf.get(of);
    if (list) list.push(sub);
    else subsetsOf.set(of, [sub]);
  }
  const ctx: Context = {
    logs, fixed: options.fixed ?? {}, infos, byPath, subsetsOf, sampled: data.profile.sampled, limit: sampleSize,
    choices: emptyChoices('no field fits'), warnings: [],
  };
  const { fixed, choices, warnings } = ctx;

  const timestampField = chooseTime(ctx);
  const { trace, service } = chooseTraceAndService(ctx);
  if (!trace || !service || timestampField === undefined) return giveUp(ctx);
  const traceField = trace.path;
  const serviceField = service.path;

  // Trial runs use whole traces spread over the input, so parents stay together with their children.
  const trialer = trialerOf(trace.picked.map((i) => logs[i]), { traceIdField: traceField, serviceNameField: serviceField, timestampField });

  // Parent lookups refer to the first group field, which is the service unless the caller says otherwise.
  const parentField = fixed.spanGroupFields === undefined ? serviceField : (asList(fixed.spanGroupFields)[0] ?? serviceField);
  const lookupCandidates = parentField === serviceField ? service.lookups : lookupCandidatesFor(infoFor(ctx, parentField), subsetsOf, byPath);
  const lookupGuess = fixed.parentSpanLookupFields === undefined
    ? (lookupCandidates[0] ? [lookupCandidates[0].path] : undefined)
    : asList(fixed.parentSpanLookupFields);

  const taken = new Set<string>([traceField, serviceField, ...(lookupGuess ?? [])]);
  const spanNameField = chooseSpanName(ctx, trialer, trace, serviceField, lookupGuess, taken);
  if (spanNameField === undefined) return giveUp(ctx);

  const groupFields = chooseGrouping(ctx, trialer, serviceField, spanNameField, lookupGuess);
  const lookups = chooseLookups(ctx, trialer, lookupCandidates, parentField, spanNameField, groupFields, lookupGuess);

  const config: TransformConfig = {
    ...fixed,
    traceIdField: traceField,
    spanNameField,
    serviceNameField: serviceField,
    timestampField,
  };
  if (groupFields) config.spanGroupFields = fixed.spanGroupFields ?? groupFields;
  if (lookups && lookups.length > 0) config.parentSpanLookupFields = fixed.parentSpanLookupFields ?? lookups;
  const statusField = chooseStatus(ctx, trialer, config);
  if (statusField !== undefined) config.statusCodeField = statusField;

  const assessed = assessMapping(logs, config, { sampleSize });
  warnings.push(...assessed.warnings);
  return { config, choices, quality: assessed.quality, warnings };
}
