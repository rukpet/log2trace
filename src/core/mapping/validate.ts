/**
 * Checking the advisor's answer, one role at a time: the path must be a field of the logs, the time
 * field must parse, the status field must not mark most spans as errors, and a trial run must be no
 * worse than the heuristic's. A suggestion that fails keeps the heuristic's choice and leaves a note.
 *
 * Headless: no DOM, no browser globals.
 */

import type { SpanKindRule, TransformConfig } from '../config.ts';
import { getField, tryParseTimestampNano } from '../transform.ts';
import { runTrial, trialRecords, type Trial } from './assess.ts';
import { proposalFor, reasonFor } from './answer.ts';
import { dataLikePath } from './privacy.ts';
import { sampleIndices, type Column, type ProfileData } from './profile.ts';
import { MAPPING_ROLES, type MappingResult, type MappingRole } from './types.ts';
import {
  ATTRIBUTE, CHECK_ORDER, describeValue, KINDS, MAX_KIND_RULES, pathsOf, REQUIRED_ROLES, sameValue,
  type RoleValue,
} from './vocabulary.ts';

/** Share of the sampled records a suggested time field must parse in. */
const MIN_TIME_PARSE = 0.95;
/** A suggested status field must not mark more spans than this share as errors. */
const MAX_ERROR_RATIO = 0.5;

function perTrace(trial: Trial): number {
  return trial.traces === 0 ? 0 : trial.roots / trial.traces;
}

/**
 * Whether a trial run is worse than the baseline: more spans without a parent per trace, fewer spans
 * that have a parent (spans minus roots), or traces split apart. Both are measured on the same records.
 *
 * Splitting counts as worse because it fakes the first test: a trace id that differs in every record
 * makes each record its own trace with one root, so roots per trace drop to 1. A candidate that makes
 * more than twice as many traces as the baseline, or leaves fewer than 1.5 spans per trace where the
 * baseline had more, is rejected.
 */
export function isWorseTrial(candidate: Trial, baseline: Trial): boolean {
  if (candidate.traces > Math.max(1, baseline.traces) * 2) return true;
  const spansPerTrace = (trial: Trial): number => (trial.traces === 0 ? 0 : trial.spans / trial.traces);
  if (spansPerTrace(candidate) < 1.5 && spansPerTrace(baseline) >= 1.5) return true;
  return perTrace(candidate) > perTrace(baseline) + 1e-9
    || candidate.spans - candidate.roots < baseline.spans - baseline.roots;
}

function withRole(config: TransformConfig, role: MappingRole, value: RoleValue): TransformConfig {
  const next: TransformConfig = { ...config };
  if (value === null || (Array.isArray(value) && value.length === 0)) delete next[role as 'spanGroupFields'];
  else (next as unknown as Record<string, unknown>)[role] = value;
  return next;
}

/** The grouping after a change of service or span name: the old path in the list is replaced by the new one; `undefined` if nothing changes. */
function followGroups(from: TransformConfig, to: TransformConfig): string[] | undefined {
  const groups = from.spanGroupFields === undefined ? [] : typeof from.spanGroupFields === 'string' ? [from.spanGroupFields] : from.spanGroupFields;
  let moved = false;
  const next = groups.map((path) => {
    for (const key of ['serviceNameField', 'spanNameField'] as const) {
      if (path === from[key] && to[key] !== from[key]) { moved = true; return to[key]; }
    }
    return path;
  });
  return moved ? [...new Set(next)] : undefined;
}

/** Share of a sample of the records in which the field parses as a time. */
function timeParseShare(logs: readonly object[], path: string, sampleSize: number): number {
  const picked = sampleIndices(logs.length, sampleSize);
  if (picked.length === 0) return 0;
  let parsed = 0;
  for (const i of picked) if (tryParseTimestampNano(getField(logs[i], path)) !== undefined) parsed++;
  return parsed / picked.length;
}

function percent(share: number): string {
  return `${Math.round(share * 100)}%`;
}

/** A role the model gave a valid value for. */
export interface Accepted {
  readonly value: RoleValue;
  readonly reason: string | undefined;
}

export interface Verdict {
  readonly accepted: Map<MappingRole, Accepted>;
  readonly notes: string[];
  readonly rules: SpanKindRule[];
  readonly rulesReason: string | undefined;
  readonly config: TransformConfig | null;
}

function note(role: MappingRole, suggested: RoleValue, why: string, kept: RoleValue): string {
  const keep = kept === null ? 'left the role empty' : `kept ${describeValue(kept)}`;
  return `Model suggested ${describeValue(suggested)} for ${ATTRIBUTE[role]}, rejected because ${why}; ${keep}.`;
}

export function validate(
  logs: readonly object[],
  data: ProfileData,
  heuristic: MappingResult,
  answer: Record<string, unknown>,
  options: { fixed: Partial<TransformConfig>; sampleSize: number },
): Verdict {
  const notes: string[] = [];
  const accepted = new Map<MappingRole, Accepted>();
  const base = heuristic.config;
  const heuristicValue = (role: MappingRole): RoleValue => {
    const path = heuristic.choices[role].path;
    return typeof path === 'string' || path === null ? path : [...path];
  };

  // 1. Per role, what can be checked without building a trace.
  const proposals = new Map<MappingRole, RoleValue>();
  for (const role of CHECK_ORDER) {
    const choice = heuristic.choices[role];
    if (choice.source === 'fixed' || options.fixed[role] !== undefined) continue; // a fixed role is never changed
    const proposal = proposalFor(answer, role);
    if (proposal === undefined) continue;
    const kept = heuristicValue(role);
    if ('invalid' in proposal) {
      notes.push(`Model suggested a value for ${ATTRIBUTE[role]} that was rejected because ${proposal.invalid}; ${kept === null ? 'the role stays empty' : `kept ${describeValue(kept)}`}.`);
      continue;
    }
    const { value } = proposal;
    // The draft showed this role as null because its field holds data and is not shared (`request.ts` hides
    // a role on the same test). A null answer only echoes that: it is not a decision to drop the field.
    if (value === null && pathsOf(kept).some(dataLikePath)) continue;
    const reason = reasonFor(answer, role);
    if (sameValue(kept, value)) {
      accepted.set(role, { value, reason });
      continue;
    }
    let problem: string | undefined;
    if (value === null && REQUIRED_ROLES.has(role)) problem = 'this role needs a field';
    for (const path of value === null ? [] : pathsOf(value)) {
      const column = data.columns.get(path);
      if (column === undefined) problem = `'${path}' is not a field of these logs`;
      else if (column.profile.type === 'array') problem = `'${path}' holds lists`;
      if (problem) break;
    }
    if (!problem && role === 'timestampField' && typeof value === 'string') {
      const share = timeParseShare(logs, value, options.sampleSize);
      if (share < MIN_TIME_PARSE) problem = `'${value}' parses as a time in only ${percent(share)} of the records (at least ${percent(MIN_TIME_PARSE)} are needed)`;
      // Epoch seconds parse, but the transform reads them as milliseconds, so the times would show as 1970.
      else if (data.columns.get(value)?.profile.timeFormat === 'epoch-s') problem = `'${value}' holds epoch seconds, which the transform reads as milliseconds`;
    }
    if (problem) {
      notes.push(note(role, value, problem, kept));
      continue;
    }
    proposals.set(role, value);
  }

  // 2. Build the traces. Everything the model changed is tried together first (roles can depend on each
  //    other: a new trace id may need a new service); if that is worse, one role at a time, in order.
  //    A new service or span name takes the place of the old one in the grouping, unless the model
  //    suggested a grouping itself (then the two are judged together).
  const sampleOf = (traceIdField: string): object[] => trialRecords(logs, traceIdField, options.sampleSize).records;
  let config: TransformConfig | null = base;
  const changed = [...proposals.entries()];

  const judge = (trial: Trial, against: Trial | null, statusChanged: boolean): string | undefined => {
    if (statusChanged && trial.spans > 0 && trial.errors / trial.spans > MAX_ERROR_RATIO) {
      return `it would mark ${percent(trial.errors / trial.spans)} of the spans as errors (at most ${percent(MAX_ERROR_RATIO)} are allowed)`;
    }
    if (against !== null && isWorseTrial(trial, against)) {
      return `a trial run is worse than the heuristic's: ${trial.spans} spans with ${perTrace(trial).toFixed(1)} roots per trace, against ${against.spans} spans with ${perTrace(against).toFixed(1)}`;
    }
    if (against === null && trial.spans === 0) return 'a trial run gives no spans';
    return undefined;
  };

  /** The config with the changes applied; the grouping follows a new service or span name unless it is part of the changes. */
  const apply = (from: TransformConfig, entries: readonly (readonly [MappingRole, RoleValue])[]): { config: TransformConfig; followed: string[] | undefined } => {
    let next = from;
    for (const [role, value] of entries) next = withRole(next, role, value);
    if (entries.some(([role]) => role === 'spanGroupFields')) return { config: next, followed: undefined };
    const followed = followGroups(from, next);
    return { config: followed === undefined ? next : withRole(next, 'spanGroupFields', followed), followed };
  };
  const FOLLOWS = 'follows the service or span name the model chose';

  if (base === null) {
    // Nothing to compare with: the answer must make a complete mapping that builds spans.
    let candidate: TransformConfig = { ...options.fixed } as TransformConfig;
    for (const role of MAPPING_ROLES) {
      // A field the model could not see (it holds data) stays as the heuristic chose it: the model cannot name it.
      const hidden = pathsOf(heuristicValue(role)).some(dataLikePath) ? heuristicValue(role) : undefined;
      const value = proposals.has(role) ? proposals.get(role) : accepted.get(role)?.value ?? hidden;
      if (value !== undefined && options.fixed[role] === undefined) candidate = withRole(candidate, role, value);
    }
    const complete = [...REQUIRED_ROLES].every((role) => typeof candidate[role as 'traceIdField'] === 'string');
    const problem = !complete
      ? 'together they do not name a trace id, a service, a span name and a timestamp'
      : judge(runTrial(sampleOf(candidate.traceIdField), candidate), null, proposals.has('statusCodeField'));
    if (problem === undefined) {
      config = candidate;
      for (const [role, value] of proposals) accepted.set(role, { value, reason: reasonFor(answer, role) });
    } else {
      for (const [role, value] of proposals) notes.push(note(role, value, problem, heuristicValue(role)));
    }
  } else if (changed.length > 0) {
    const records = sampleOf(base.traceIdField);
    const baseline = runTrial(records, base);
    const everything = apply(base, changed);
    if (judge(runTrial(records, everything.config), baseline, proposals.has('statusCodeField')) === undefined) {
      config = everything.config;
      for (const [role, value] of changed) accepted.set(role, { value, reason: reasonFor(answer, role) });
      if (everything.followed) accepted.set('spanGroupFields', { value: everything.followed, reason: FOLLOWS });
    } else {
      let current = base;
      let currentTrial = baseline;
      const taken = new Set<MappingRole>();
      for (const [role, value] of changed) {
        if (taken.has(role)) continue;
        const entries: [MappingRole, RoleValue][] = [[role, value]];
        const grouping = proposals.get('spanGroupFields');
        if ((role === 'serviceNameField' || role === 'spanNameField') && grouping !== undefined && !taken.has('spanGroupFields')) {
          entries.push(['spanGroupFields', grouping]);
          taken.add('spanGroupFields');
        }
        const step = apply(current, entries);
        const trial = runTrial(records, step.config);
        const problem = judge(trial, currentTrial, role === 'statusCodeField');
        if (problem === undefined) {
          current = step.config;
          currentTrial = trial;
          for (const [r, v] of entries) accepted.set(r, { value: v, reason: reasonFor(answer, r) });
          if (step.followed) accepted.set('spanGroupFields', { value: step.followed, reason: FOLLOWS });
        } else {
          for (const [r, v] of entries) notes.push(note(r, v, problem, heuristicValue(r)));
        }
      }
      config = current;
    }
  }

  // 3. Span kind rules: no trial needed, but every rule must name a real value of a real field.
  const rules: SpanKindRule[] = [];
  const rawRules = answer.spanKindRules;
  if (options.fixed.spanKindRules === undefined && Array.isArray(rawRules)) {
    const seen = new Set<string>();
    let rejected = 0;
    for (const raw of rawRules as unknown[]) {
      const item = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {};
      const { field, value, kind } = item;
      let problem: string | undefined;
      const canonical = typeof kind === 'string' ? KINDS.find((k) => k.toLowerCase() === kind.toLowerCase()) : undefined;
      if (typeof field !== 'string' || typeof value !== 'string') problem = 'it needs a field and a value';
      else if (canonical === undefined) problem = `'${String(kind)}' is not a span kind (${KINDS.join(', ')})`;
      else if (!data.columns.has(field)) problem = `'${field}' is not a field of these logs`;
      else if (!(data.columns.get(field) as Column).values.has(value)) problem = `'${value}' is not a value of '${field}'`;
      else if (rules.length >= MAX_KIND_RULES) problem = `there are more than ${MAX_KIND_RULES} rules`;
      if (problem === undefined && typeof field === 'string' && typeof value === 'string') {
        const key = JSON.stringify([field, value]);
        if (seen.has(key)) {
          // The same value named twice: keep it only if both rules agree on the kind.
          const index = rules.findIndex((rule) => rule.match[field] === value);
          if (index !== -1 && rules[index].kind !== canonical) {
            notes.push(`Model gave '${value}' of '${field}' two span kinds (${rules[index].kind}, ${String(canonical)}); neither rule is applied.`);
            rules.splice(index, 1);
          }
          continue;
        }
        seen.add(key);
        rules.push({ match: { [field]: value }, kind: canonical as string });
      } else {
        rejected++;
        if (rejected <= 3) notes.push(`Model suggested the span kind rule ${typeof field === 'string' ? field : '?'} = ${typeof value === 'string' ? `'${value}'` : '?'} -> ${typeof kind === 'string' ? kind : '?'}, rejected because ${problem}.`);
      }
    }
    if (rejected > 3) notes.push(`${rejected - 3} more suggested span kind rules were rejected.`);
  }
  return { accepted, notes, rules, rulesReason: reasonFor(answer, 'spanKindRules'), config };
}
