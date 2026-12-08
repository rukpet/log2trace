/**
 * Assertions shared by the tests of automatic mapping inference on altered datasets: a mapping is
 * compared with the reference on the seven roles and on what the transform makes of it.
 *
 * Not a test itself (the runner only picks up `*.test.ts`).
 */

import assert from 'node:assert/strict';
import type { LogEntry, TransformConfig } from '../../src/core/index.ts';
import { inferTransformConfig } from '../../src/core/mapping/index.ts';
import type { MappingResult } from '../../src/core/mapping/index.ts';
import { ROLES, normalizePaths, outcomeOf, rolesOfConfig } from './mapping-reference.ts';
import type { Dataset, Outcome, Role } from './mapping-reference.ts';

export interface Check {
  /** Roles whose field is genuinely ambiguous in the data: compared only through the transform outcome. */
  outcomeOnly?: readonly Role[];
  /** Roles passed as `fixed`: they must come back with source "fixed". */
  fixed?: readonly Role[];
  /** Parts of the transform outcome that are not compared. */
  skipOutcome?: readonly (keyof Outcome)[];
  /** The mapping to compare the outcome with, when it is not `reference`. */
  outcomeReference?: TransformConfig;
}

/**
 * The inferred config has the reference's fields (group and lookup fields as sets), `choices` agree with the
 * config, and the transform gives the same trace, span, root and error counts and start times as the reference.
 */
export function assertMapping(result: MappingResult, logs: LogEntry[], reference: TransformConfig, check: Check = {}): void {
  assert.ok(result.config, `no config was inferred; warnings: ${result.warnings.join(' | ') || '(none)'}`);
  const problems: string[] = [];
  const want = rolesOfConfig(reference);
  const got = rolesOfConfig(result.config);
  const show = (paths: string[] | null) => JSON.stringify(paths);

  for (const role of ROLES) {
    if (!check.outcomeOnly?.includes(role) && show(got[role]) !== show(want[role])) {
      problems.push(`${role}: expected ${show(want[role])}, got ${show(got[role])}`);
    }
    const choice = result.choices[role];
    if (!choice) {
      problems.push(`choices.${role} is missing`);
      continue;
    }
    if (show(normalizePaths(choice.path)) !== show(got[role])) {
      problems.push(`choices.${role}.path ${show(normalizePaths(choice.path))} disagrees with config ${show(got[role])}`);
    }
    if ((choice.source === 'fixed') !== (check.fixed?.includes(role) ?? false)) {
      problems.push(`choices.${role}.source is "${choice.source}"`);
    }
  }

  const got2 = outcomeOf(logs, result.config);
  const want2 = outcomeOf(logs, check.outcomeReference ?? reference);
  const skip = check.skipOutcome ?? [];
  for (const key of ['spans', 'traces', 'roots', 'errors'] as const) {
    if (!skip.includes(key) && got2[key] !== want2[key]) problems.push(`transform ${key}: expected ${want2[key]}, got ${got2[key]}`);
  }
  if (!skip.includes('starts') && got2.starts.join() !== want2.starts.join()) problems.push('transform start times differ');
  if (result.quality && !result.quality.sampled) {
    if (result.quality.spans !== got2.spans) problems.push(`quality.spans ${result.quality.spans} but the transform gives ${got2.spans}`);
    if (result.quality.traces !== got2.traces) problems.push(`quality.traces ${result.quality.traces} but the transform gives ${got2.traces}`);
  }
  assert.deepEqual(problems, []);
}

/** Sorted start times (ns strings) equal, each within `toleranceNs`. */
export function assertStartsMatch(actual: string[], expected: string[], toleranceNs = 0n): void {
  assert.equal(actual.length, expected.length, 'number of spans');
  for (let i = 0; i < actual.length; i++) {
    const diff = BigInt(actual[i]) - BigInt(expected[i]);
    assert.ok((diff < 0n ? -diff : diff) <= toleranceNs, `start time ${i}: ${actual[i]} vs ${expected[i]}`);
  }
}

/** Share of spans the transform marks as errors under `config`. */
export function errorShare(logs: LogEntry[], config: TransformConfig): number {
  const outcome = outcomeOf(logs, config);
  return outcome.errors / outcome.spans;
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

// Roles whose field cannot be told from the values (see the comments where they are used).
//  - logs.json holds a single trace, so every field with one value (BTMID, SiteName, applicationName, ...)
//    splits the records into the same single trace.
//  - in the flat data `traceId` and `requestId` are 1:1 (`requestId` is `req-<trace>-<trace % 5>`) and the
//    service is constant within a trace, so grouping by [service, action] or by [action] alone is the same.
const AMBIGUOUS: Record<string, readonly Role[]> = {
  'logs.json': ['traceIdField'],
  'flat': ['traceIdField', 'spanGroupFields'],
};
export function ambiguousIn(ds: Dataset): readonly Role[] {
  return AMBIGUOUS[ds.name] ?? [];
}

export function infer(logs: LogEntry[], options?: Parameters<typeof inferTransformConfig>[1]): MappingResult {
  return inferTransformConfig(logs, options);
}
