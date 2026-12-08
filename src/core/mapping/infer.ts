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
 * 4. One opaque value in all records is the trace id (one transaction, a job, or a build id on
 *    independent requests: the values cannot tell). When the spans of that one trace look like a flow
 *    repeated, a field that splits the repetitions into complete trees is offered (see `offerSplit`).
 *    When that one trace is no tree at all (the records hold no parent links), the split is kept instead.
 *
 * Headless: no DOM, no browser globals.
 */

import type { TransformConfig } from '../config.ts';
import { assessMapping } from './assess.ts';
import { lookupCandidatesFor, type ServiceCandidate } from './candidates-service.ts';
import type { TraceCandidate } from './candidates-trace.ts';
import { chooseTime, chooseTraceAndService } from './choose-identity.ts';
import { chooseGrouping, chooseLookups, chooseSpanName, chooseStatus } from './choose-spans.ts';
import { infoOf, type Info } from './columns.ts';
import { asList, emptyChoices, fixedChoice, infoFor, type Context } from './context.ts';
import { DEFAULT_SAMPLE_SIZE, profileData } from './profile.ts';
import { isOneTree, offerSplit } from './repetition.ts';
import { trialerOf } from './trials.ts';
import { MAPPING_ROLES, type InferOptions, type MappingResult, type MappingRole } from './types.ts';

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

  const timestampField = chooseTime(ctx);
  const { trace, service, wholeFile, split } = chooseTraceAndService(ctx);
  if (!trace || !service || timestampField === undefined) return giveUp(ctx);
  const before = { choices: { ...ctx.choices }, warnings: ctx.warnings.length };
  const result = inferFrom(ctx, trace, service, timestampField);
  if (!wholeFile) return result;
  // One trace with no tree in it (no parent links) says less than the field that split the records.
  if (split && result.config && !isOneTree(ctx, result.config)) {
    Object.assign(ctx.choices, before.choices, { traceIdField: split.traceChoice, serviceNameField: split.serviceChoice });
    ctx.warnings.length = before.warnings;
    return inferFrom(ctx, split.trace, split.service, timestampField);
  }
  return offerSplit(ctx, result);
}

/** Everything after trace, service and time: span name, grouping, parent lookups and status, and the trial run. */
function inferFrom(ctx: Context, trace: TraceCandidate, service: ServiceCandidate, timestampField: string): MappingResult {
  const { logs, fixed, byPath, subsetsOf, choices, warnings } = ctx;
  const sampleSize = ctx.limit;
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
