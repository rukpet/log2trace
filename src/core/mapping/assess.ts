/**
 * Trial run: build the trace a mapping would produce and measure how good it looks.
 *
 * Inference uses it to choose between candidate mappings, and it is public so that a
 * mapping that somebody wrote by hand can be checked the same way: how many spans and
 * traces come out, how many of the spans have a parent, how many timestamps do not parse
 * and how many spans would show as errors.
 *
 * Headless: no DOM, no browser globals.
 */

import type { LogEntry, TransformConfig } from '../config.ts';
import { buildSpanIndex } from '../span-index.ts';
import { getField, transformLogs, tryParseTimestampNano } from '../transform.ts';
import { sampleIndices } from './profile.ts';

/** How a mapping performed in a trial run. */
export interface MappingQuality {
  /** Number of records the numbers were computed on. */
  records: number;
  /** `true` when the numbers come from a sample of the records (whole traces) rather than all of them. */
  sampled: boolean;
  /** Spans built. */
  spans: number;
  /** Traces built. */
  traces: number;
  /** Spans without a parent, per trace on average. 1 is a single tree per trace. */
  rootsPerTrace: number;
  /** Records whose timestamp did not parse. */
  unparsedTimestamps: number;
  /** Share of the spans marked as errors, 0..1. */
  errorRatio: number;
}

/** What {@link assessMapping} reports. */
export interface MappingAssessment {
  /** How the mapping performed in the trial run. */
  quality: MappingQuality;
  /** Plain-English warnings about a mapping that probably does not do what was meant. */
  warnings: string[];
}

/** A trial run is done on at most this many records by default; larger inputs are sampled by whole traces. */
export const TRIAL_RECORDS = 2000;

/** At most this many records are taken from one trace when sampling (a log that is one huge trace is thinned). */
const MAX_PER_TRACE = 400;

/** Which records share a value of a field. */
export interface Groups {
  /** The distinct values, in order of first appearance. */
  readonly keys: string[];
  /** Per value, the indices of the records that have it, ascending. */
  readonly members: number[][];
  /** Records that have no value (they are one group in the transform, `unknown-trace`). */
  readonly missing: number;
  /** Per record, the position of its value in `keys`. */
  readonly slotOf: Int32Array;
}

/** Group the records by the value of a field, as the transform groups them into traces. */
export function groupByField(logs: readonly object[], path: string): Groups {
  const slots = new Map<string, number>();
  const keys: string[] = [];
  const members: number[][] = [];
  const slotOf = new Int32Array(logs.length);
  let missing = 0;
  for (let i = 0; i < logs.length; i++) {
    const value = getField(logs[i], path);
    let key: string;
    if (value === undefined) { key = 'unknown-trace'; missing++; } else key = String(value);
    let slot = slots.get(key);
    if (slot === undefined) {
      slot = keys.length;
      slots.set(key, slot);
      keys.push(key);
      members.push([]);
    }
    members[slot].push(i);
    slotOf[i] = slot;
  }
  return { keys, members, missing, slotOf };
}

/**
 * Pick at most `limit` records for a trial so that the picked traces are whole: traces are spread
 * evenly across the input and all their records come along (a trace over `MAX_PER_TRACE` records,
 * or the last one that does not fit, is thinned evenly). Parents live inside a trace, so a sample
 * cut across traces would lose them.
 */
export function pickTraces(groups: Groups, limit: number): number[] {
  const total = groups.members.reduce((sum, m) => sum + m.length, 0);
  if (total <= limit) return Array.from({ length: total }, (_, i) => i);
  const cap = Math.min(MAX_PER_TRACE, limit);
  const average = Math.min(cap, total / groups.keys.length);
  const wanted = Math.max(1, Math.min(groups.keys.length, Math.ceil(limit / average)));
  const picked: number[] = [];
  for (const slot of sampleIndices(groups.keys.length, wanted)) {
    const room = Math.min(cap, limit - picked.length);
    if (room <= 0) break;
    const records = groups.members[slot];
    if (records.length <= room) picked.push(...records);
    else for (const i of sampleIndices(records.length, room)) picked.push(records[i]);
  }
  return picked.sort((a, b) => a - b);
}

/** The records a trial runs on, and whether that is all of them. */
export function trialRecords(logs: readonly object[], traceIdField: string, limit: number = TRIAL_RECORDS): { records: object[]; sampled: boolean } {
  if (logs.length <= limit) return { records: logs as object[], sampled: false };
  const groups = groupByField(logs, traceIdField);
  return { records: pickTraces(groups, limit).map((i) => logs[i]), sampled: true };
}

/** The raw numbers of one trial run. */
export interface Trial {
  spans: number;
  traces: number;
  roots: number;
  errors: number;
  unparsed: number;
}

/** Transform the records with the config, index the result and count what came out. */
export function runTrial(records: readonly object[], config: TransformConfig): Trial {
  const index = buildSpanIndex(transformLogs(records as LogEntry[], config));
  const traceIds = new Set<string>();
  let errors = 0;
  for (const indexed of index.ordered) {
    traceIds.add(indexed.span.traceId);
    if (indexed.span.status?.code === 2) errors++;
  }
  let unparsed = 0;
  for (const record of records) {
    if (tryParseTimestampNano(getField(record, config.timestampField)) === undefined) unparsed++;
  }
  return { spans: index.size, traces: traceIds.size, roots: index.roots.length, errors, unparsed };
}

function percent(share: number): number {
  return Math.round(share * 100);
}

/**
 * Check a mapping by building the trace it produces.
 *
 * Runs `transformLogs` and `buildSpanIndex` on the records (on whole traces picked evenly
 * from the input when there are more than `sampleSize`, 2000 by default) and reports what came out as a
 * {@link MappingQuality}, together with plain-English warnings for the things that usually
 * mean a wrong mapping:
 *
 * - a `statusCodeField` that would mark more than half of the spans as errors (typical for
 *   an HTTP status or an `OK`/`ERROR` text, which are never empty);
 * - timestamps that do not parse;
 * - records without a trace id;
 * - a trace id that differs in nearly every record, so that every record is its own trace.
 *
 * @param logs - The log records.
 * @param config - The mapping to check.
 * @param options - `sampleSize`: how many records to build the trace from at most.
 * @returns The quality numbers and the warnings.
 */
export function assessMapping(
  logs: readonly object[],
  config: TransformConfig,
  options: { sampleSize?: number } = {},
): MappingAssessment {
  if (logs.length === 0) {
    return {
      quality: { records: 0, sampled: false, spans: 0, traces: 0, rootsPerTrace: 0, unparsedTimestamps: 0, errorRatio: 0 },
      warnings: ['There are no log records to build a trace from.'],
    };
  }
  const { records, sampled } = trialRecords(logs, config.traceIdField, Math.max(1, Math.floor(options.sampleSize ?? TRIAL_RECORDS)));
  const trial = runTrial(records, config);
  const quality: MappingQuality = {
    records: records.length,
    sampled,
    spans: trial.spans,
    traces: trial.traces,
    rootsPerTrace: trial.traces === 0 ? 0 : trial.roots / trial.traces,
    unparsedTimestamps: trial.unparsed,
    errorRatio: trial.spans === 0 ? 0 : trial.errors / trial.spans,
  };

  const warnings: string[] = [];
  const of = sampled ? ' in the sample' : '';
  if (config.statusCodeField && quality.errorRatio > 0.5) {
    warnings.push(
      `status-code-field '${config.statusCodeField}' would mark ${percent(quality.errorRatio)}% of spans as errors; `
      + 'it needs a field that is 0, false or empty unless something went wrong.',
    );
  }
  if (trial.unparsed > 0) {
    warnings.push(`timestamp-field '${config.timestampField}' does not parse as a time in ${trial.unparsed} of ${records.length} records${of}.`);
  }
  let missing = 0;
  for (const record of records) if (getField(record, config.traceIdField) === undefined) missing++;
  if (missing > 0) {
    warnings.push(`trace-id-field '${config.traceIdField}' is missing in ${missing} of ${records.length} records${of}; those records are put into one trace.`);
  }
  if (records.length >= 20 && trial.traces > records.length * 0.9) {
    warnings.push(`trace-id-field '${config.traceIdField}' has a different value in almost every record, so each record becomes its own trace.`);
  }
  return { quality, warnings };
}
