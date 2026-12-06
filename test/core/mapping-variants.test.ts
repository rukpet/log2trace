/**
 * Independent tests of automatic mapping inference on data the heuristic was not tuned to.
 *
 * The datasets are the three demo datasets and two synthetic ones, altered in ways that keep a
 * reference mapping valid (see `test/support/mapping-variants.ts`). Each case says in a comment why
 * the expected answer follows from the values alone. Where it does not, the test checks the outcome
 * that matters (the trace and span counts the transform produces, no status trap) instead of a field
 * name and is marked `judgment:`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getField, transformLogs } from '../../src/core/index.ts';
import type { LogEntry, TransformConfig } from '../../src/core/index.ts';
import { inferTransformConfig } from '../../src/core/mapping/index.ts';
import type { MappingResult } from '../../src/core/mapping/index.ts';
import {
  ROLES, bestellungDataset, decoyVariant, dottedKeysVariant, epochVariant, fintechDataset, fintechHttpOnly,
  fintechOkErrorText, flatDataset, flatHttpOnly, innerDottedVariant, logsHttpOnly, logsJsonDataset, mixedDottedVariant,
  normalizePaths, omitFromConfig, ordersDataset, ordersWithRootCaller, outcomeOf, renamedVariant, rolesOfConfig,
  singleTraceVariant, traceValues, withHttpStatus,
} from '../support/mapping-variants.ts';
import type { Dataset, EpochUnit, Outcome, Role, Variant } from '../support/mapping-variants.ts';

// ---------------------------------------------------------------------------
// Assertions
// ---------------------------------------------------------------------------

interface Check {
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
function assertMapping(result: MappingResult, logs: LogEntry[], reference: TransformConfig, check: Check = {}): void {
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
function assertStartsMatch(actual: string[], expected: string[], toleranceNs = 0n): void {
  assert.equal(actual.length, expected.length, 'number of spans');
  for (let i = 0; i < actual.length; i++) {
    const diff = BigInt(actual[i]) - BigInt(expected[i]);
    assert.ok((diff < 0n ? -diff : diff) <= toleranceNs, `start time ${i}: ${actual[i]} vs ${expected[i]}`);
  }
}

/** Share of spans the transform marks as errors under `config`. */
function errorShare(logs: LogEntry[], config: TransformConfig): number {
  const outcome = outcomeOf(logs, config);
  return outcome.errors / outcome.spans;
}

function deepFreeze<T>(value: T): T {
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
function ambiguousIn(ds: Dataset): readonly Role[] {
  return AMBIGUOUS[ds.name] ?? [];
}

function infer(logs: LogEntry[], options?: Parameters<typeof inferTransformConfig>[1]): MappingResult {
  return inferTransformConfig(logs, options);
}

// ---------------------------------------------------------------------------
// 1. Renamed keys and a different key order
// ---------------------------------------------------------------------------

test('1. renamed keys and shuffled key order give the reference mapping with the renames applied', async (t) => {
  // Determinable from values: ids repeat within a group of records, the service is the field the
  // parent lookup values are drawn from, the error field is mostly zero, the time parses as time.
  // No name is left to hint at anything (`correlation.ref`, `origin.unit`, `activity`, `fault`, ...).
  for (const ds of [fintechDataset(), logsJsonDataset(), flatDataset()]) {
    for (const dropNulls of [false, true]) {
      await t.test(`${ds.name}${dropNulls ? ', null keys dropped' : ''}`, () => {
        const variant = renamedVariant(ds, 3, { dropNulls });
        // The old names must be gone and the order must differ, or the test proves nothing.
        for (const paths of Object.values(rolesOfConfig(ds.config))) {
          for (const path of paths ?? []) assert.equal(getField(variant.logs[0], path), undefined, `old path ${path} still present`);
        }
        assert.notDeepEqual(Object.keys(variant.logs[0]), Object.keys(variant.logs[1]), 'key order differs between records');
        assertMapping(infer(variant.logs), variant.logs, variant.config, { outcomeOnly: ambiguousIn(ds) });
      });
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Decoy fields with constants
// ---------------------------------------------------------------------------

test('2. constant decoy fields (env, version, deploy time, exit code, requestId) do not change the mapping', async (t) => {
  // A field with one value cannot split records into traces or services, cannot be a time (all records
  // would start together) and a constant zero is no error code (it never marks a span). The decoys are
  // added next to the real fields. In logs.json, which has one trace, the trace field stays ambiguous
  // among the constants (judgment: outcome only).
  for (const ds of [fintechDataset(), logsJsonDataset(), flatDataset(), ordersDataset()]) {
    await t.test(ds.name, () => {
      const variant = decoyVariant(ds);
      // For flat, the added constant `requestId` replaces the per-trace one, which removes the traceId/requestId tie.
      const ambiguous = ds.name === 'flat' ? ['spanGroupFields' as const] : ambiguousIn(ds);
      assertMapping(infer(variant.logs), variant.logs, variant.config, { outcomeOnly: ambiguous });
    });
  }
});

// ---------------------------------------------------------------------------
// 3. Time as epoch numbers
// ---------------------------------------------------------------------------

test('3. time as epoch numbers or numeric strings keeps the timestamp field and the span start times', async (t) => {
  // Determinable: values near 1.7e12 / 1.7e15 / 1.7e18 are epoch ms / us / ns, so the field parses as time
  // in every record and is the only time-like field with that many distinct values. Start times are
  // checked against the ISO original. Number nanoseconds are doubles (about 256 ns apart): 1 us tolerance.
  const cases: { unit: EpochUnit; as: 'number' | 'string'; toleranceNs: bigint }[] = [
    { unit: 'ms', as: 'number', toleranceNs: 0n },
    { unit: 'ms', as: 'string', toleranceNs: 0n },
    { unit: 'us', as: 'number', toleranceNs: 0n },
    { unit: 'ns', as: 'string', toleranceNs: 0n },
    { unit: 'ns', as: 'number', toleranceNs: 1000n },
  ];
  for (const ds of [fintechDataset(), logsJsonDataset(), flatDataset(), ordersDataset()]) {
    for (const { unit, as, toleranceNs } of cases) {
      await t.test(`${ds.name}, epoch ${unit} as ${as}`, () => {
        const variant = epochVariant(ds, unit, as);
        const result = infer(variant.logs);
        assertMapping(result, variant.logs, variant.config, { outcomeOnly: ambiguousIn(ds) });
        assert.ok(result.config);
        assert.equal(result.quality?.unparsedTimestamps, 0);
        // The start times are those of the ISO original.
        assertStartsMatch(outcomeOf(variant.logs, result.config).starts, outcomeOf(ds.logs, ds.config).starts, toleranceNs);
      });
    }
  }
});

// ---------------------------------------------------------------------------
// 4. One trace per file
// ---------------------------------------------------------------------------

test('4. a file with one trace still gives a config that yields one trace and the reference spans', async (t) => {
  // With one trace, the trace id, the region, the card network and similar fields all have a single value, so
  // the trace field is genuinely ambiguous (spec 5.1). What is determinable: a config is produced, every
  // constant field puts all records into one trace, the span grouping does not depend on the trace
  // field (same span count as the reference config on this subset), and time is still picked by resolution.
  const subsets: { label: string; ds: Dataset; variant: Variant }[] = [];
  const fintech = fintechDataset();
  for (const id of traceValues(fintech)) subsets.push({ label: `fintech ${id}`, ds: fintech, variant: singleTraceVariant(fintech, id) });
  const flat = flatDataset();
  subsets.push({ label: 'flat trace-0', ds: flat, variant: singleTraceVariant(flat, traceValues(flat)[0]) });
  const orders = ordersDataset();
  subsets.push({ label: 'orders first trace', ds: orders, variant: singleTraceVariant(orders, traceValues(orders)[0]) });

  for (const { label, ds, variant } of subsets) {
    await t.test(label, () => {
      const result = infer(variant.logs);
      assert.ok(result.config, `no config; warnings: ${result.warnings.join(' | ')}`);
      const reference = outcomeOf(variant.logs, ds.config);
      const got = outcomeOf(variant.logs, result.config);
      assert.equal(reference.traces, 1);
      assert.equal(got.traces, 1, 'exactly one trace');
      assert.equal(got.spans, reference.spans, 'same span count as the reference config');
      assert.equal(result.quality?.traces, 1);
      assert.deepEqual(rolesOfConfig(result.config).timestampField, rolesOfConfig(ds.config).timestampField);
      assert.ok(errorShare(variant.logs, result.config) <= 0.5, 'no status trap');
    });
  }
});

// ---------------------------------------------------------------------------
// 5. Keys with a dot in the name
// ---------------------------------------------------------------------------

test('5. keys with a dot in the name give the dotted paths', async (t) => {
  // The values are unchanged; only `{"trace": {"id": x}}` became `{"trace.id": x}`. The expected paths are
  // therefore the same strings as in the reference (`trace.id`), which the transform resolves for either shape.
  // Variants: everything flattened, every other object flattened, and (logs.json) dotted keys inside `text`.
  const named: { label: string; ds: Dataset; variant: Variant }[] = [];
  for (const ds of [fintechDataset(), logsJsonDataset()]) {
    named.push({ label: `${ds.name}, all keys dotted`, ds, variant: dottedKeysVariant(ds) });
    named.push({ label: `${ds.name}, even objects dotted`, ds, variant: mixedDottedVariant(ds, 0) });
    named.push({ label: `${ds.name}, odd objects dotted`, ds, variant: mixedDottedVariant(ds, 1) });
  }
  const logs = logsJsonDataset();
  named.push({ label: 'logs.json, dotted keys inside text', ds: logs, variant: innerDottedVariant(logs) });
  // orders has a single nested object (`ctx`, the first key), so only the even variant changes it.
  const orders = ordersDataset();
  named.push({ label: 'orders, all keys dotted', ds: orders, variant: dottedKeysVariant(orders) });
  named.push({ label: 'orders, even objects dotted', ds: orders, variant: mixedDottedVariant(orders, 0) });

  const hasDottedKey = (rec: LogEntry): boolean =>
    Object.entries(rec).some(([key, value]) => key.includes('.') ||
      (value !== null && typeof value === 'object' && Object.keys(value).some(inner => inner.includes('.'))));
  for (const { label, ds, variant } of named) {
    await t.test(label, () => {
      assert.ok(variant.logs.every(hasDottedKey), 'the variant has keys with a dot');
      assertMapping(infer(variant.logs), variant.logs, variant.config, { outcomeOnly: ambiguousIn(ds) });
    });
  }
});

// ---------------------------------------------------------------------------
// 6. Status fields that are not error codes
// ---------------------------------------------------------------------------

test('6a. without an error-code field, statusCodeField is null (HTTP codes and OK/ERROR text are not taken)', async (t) => {
  // An HTTP status is non-zero on every record and OK/ERROR is non-empty on every record, so the transform would
  // mark every span as an error. The remaining fields (severity, level, caller, step numbers) are not
  // mostly-zero-or-empty either. The expected status field is therefore null and no span is an error.
  const fintech = fintechDataset();
  const flat = flatDataset();
  const cases: { label: string; ds: Dataset; variant: Variant }[] = [
    { label: 'fintech with only http.status (200/5xx)', ds: fintech, variant: fintechHttpOnly(fintech) },
    { label: 'fintech with only outcome OK/ERROR', ds: fintech, variant: fintechOkErrorText(fintech) },
    { label: 'flat with statusCode 200/500 and level INFO/ERROR', ds: flat, variant: flatHttpOnly(flat) },
  ];
  for (const { label, ds, variant } of cases) {
    await t.test(label, () => {
      const result = infer(variant.logs);
      assert.ok(result.config);
      assert.equal(result.config.statusCodeField, undefined, `status field "${result.config.statusCodeField}" would mark spans as errors`);
      assert.equal(result.choices.statusCodeField.path, null);
      assertMapping(result, variant.logs, variant.config, { outcomeOnly: ambiguousIn(ds) });
    });
  }
});

test('6b. logs.json without its exception and error fields, with an HTTP status added: no trap', () => {
  // judgment: logs.json has many mostly-empty fields (RequestID is filled in 8 of 432 records, account ids,
  // request types), any of which could pass for an error indicator once `Code` and the exception fields are
  // gone. What matters is that the HTTP status is not taken and the result is not a status trap.
  const ds = logsJsonDataset();
  const variant = logsHttpOnly(ds);
  const result = infer(variant.logs);
  assert.ok(result.config);
  assert.notEqual(result.config.statusCodeField, 'http_status');
  assert.ok(errorShare(variant.logs, result.config) <= 0.5);
  assertMapping(result, variant.logs, variant.config, { outcomeOnly: ['traceIdField', 'statusCodeField'], skipOutcome: ['errors'] });
});

test('6c. with both an HTTP status and an error-code field, the error-code field is chosen', async (t) => {
  // The error-code field is 0 on most records and non-zero on a few; the HTTP status is non-zero on all of them.
  const fintech = fintechDataset();
  const logs = logsJsonDataset();
  const flat = flatDataset();
  const orders = ordersDataset();
  const cases: { label: string; ds: Dataset; variant: Variant; expected: string }[] = [
    { label: 'fintech: http.status and code', ds: fintech, variant: fintech, expected: 'code' },
    { label: 'logs.json plus http_status: text.Code', ds: logs, variant: withHttpStatus(logs), expected: 'text.Code' },
    { label: 'flat: statusCode and errorCode', ds: flat, variant: flat, expected: 'errorCode' },
    { label: 'orders: reply, result and err', ds: orders, variant: orders, expected: 'err' },
    { label: 'fintech renamed: reply.figure and fault', ds: fintech, variant: renamedVariant(fintech, 5), expected: 'fault' },
  ];
  for (const { label, ds, variant, expected } of cases) {
    await t.test(label, () => {
      const result = infer(variant.logs);
      assert.equal(result.config?.statusCodeField, expected);
      assertMapping(result, variant.logs, variant.config, { outcomeOnly: ambiguousIn(ds) });
    });
  }
});

test('6d. fixing the HTTP status field as statusCodeField returns it unchanged and warns', async (t) => {
  // Precondition checked in the test: under the fixed mapping more than 50% of the spans are errors.
  const cases: { variant: Variant; field: string }[] = [
    { variant: fintechDataset(), field: 'http.status' },
    { variant: flatDataset(), field: 'statusCode' },
    { variant: withHttpStatus(logsJsonDataset()), field: 'http_status' },
  ];
  for (const { variant, field } of cases) {
    const { logs, config } = variant;
    await t.test(field, () => {
      assert.ok(errorShare(logs, { ...config, statusCodeField: field }) > 0.5, 'precondition: the field marks most spans as errors');
      const result = infer(logs, { fixed: { statusCodeField: field } });
      assert.equal(result.config?.statusCodeField, field, 'a fixed field is never overwritten');
      assert.equal(result.choices.statusCodeField.source, 'fixed');
      assert.equal(result.choices.statusCodeField.path, field);
      assert.ok(result.warnings.some(w => /status/i.test(w)), `no warning about the status field: ${result.warnings.join(' | ') || '(none)'}`);
      // The message names the field or says how many spans it marks (the spec's example gives the percentage).
      assert.ok(result.warnings.some(w => /status/i.test(w) && (w.includes(field) || /\d+\s*%|error/i.test(w))));
      assert.ok((result.quality?.errorRatio ?? 0) > 0.5);
    });
  }
});

test('6e. fixing the real error-code field gives no status warning', () => {
  // judgment: the spec only requires a warning above 50% of spans marked as errors; it does not say there is
  // none below, but a warning naming the status field here would be a false alarm (2 of 21 spans are errors).
  const ds = fintechDataset();
  const result = infer(ds.logs, { fixed: { statusCodeField: 'code' } });
  assert.equal(result.config?.statusCodeField, 'code');
  assert.deepEqual(result.warnings.filter(w => /status/i.test(w)), []);
});

// ---------------------------------------------------------------------------
// 7. Partially fixed mapping
// ---------------------------------------------------------------------------

test('7a. fixing the trace and the time field: they come back unchanged, the rest is inferred as usual', () => {
  const ds = fintechDataset();
  const fixed = Object.freeze({ traceIdField: 'trace.id', timestampField: 'ts' });
  const result = infer(ds.logs, { fixed });
  assertMapping(result, ds.logs, ds.config, { fixed: ['traceIdField', 'timestampField'] });
});

test('7b. the four required fields fixed: the optional ones (group, parent lookup, status) are inferred around them', async (t) => {
  // This is the incomplete mapping of spec 4.1. With the required fields given, the optional ones follow from the
  // values as before. For logs.json, fixing BTMID also removes the trace ambiguity.
  for (const ds of [fintechDataset(), logsJsonDataset(), ordersDataset(), bestellungDataset()]) {
    await t.test(ds.name, () => {
      const { traceIdField, spanNameField, serviceNameField, timestampField } = ds.config;
      const result = infer(ds.logs, { fixed: { traceIdField, spanNameField, serviceNameField, timestampField } });
      assertMapping(result, ds.logs, ds.config, { fixed: ['traceIdField', 'spanNameField', 'serviceNameField', 'timestampField'] });
    });
  }
});

test('7c. a valid but different span name field is respected and the other roles do not move', () => {
  // judgment: with spanNameField fixed to `component` (a categorical field with 8 values), the group fields
  // may legitimately follow it, so only the fixed field, the trace, service, time and status fields are
  // compared, and the trace count. The span, root and error counts depend on how the groups are chosen.
  const ds = fintechDataset();
  const reference: TransformConfig = { ...ds.config, spanNameField: 'component' };
  const result = infer(ds.logs, { fixed: { spanNameField: 'component' } });
  assert.equal(result.config?.spanNameField, 'component');
  assertMapping(result, ds.logs, reference, {
    fixed: ['spanNameField'],
    outcomeOnly: ['spanGroupFields', 'parentSpanLookupFields'],
    skipOutcome: ['spans', 'roots', 'errors', 'starts'],
  });
  assert.ok(result.config);
  assert.ok(errorShare(ds.logs, result.config) <= 0.5);
});

test('7d. a valid but different timestamp field (logs.json @timestamp) is kept; trace, group, service and status still match', () => {
  // `text.@timestamp` parses as time in every record, so it is a valid choice (it is coarser than CreateDate,
  // which the heuristic would pick, see spec 5.3). Everything else is still inferred from the values.
  const ds = logsJsonDataset();
  const reference: TransformConfig = { ...ds.config, timestampField: 'text.@timestamp' };
  const result = infer(ds.logs, { fixed: { timestampField: 'text.@timestamp' } });
  assert.equal(result.config?.timestampField, 'text.@timestamp');
  assertMapping(result, ds.logs, reference, { fixed: ['timestampField'], outcomeOnly: ['traceIdField'] });
});

test('7e. fixed group and lookup fields keep their form and order (string or array, frozen input)', () => {
  const ds = fintechDataset();
  const spanGroupFields = Object.freeze(['operation', 'service.name']) as unknown as string[];
  const reference: TransformConfig = { ...ds.config, spanGroupFields: [...spanGroupFields], parentSpanLookupFields: 'caller' };
  const result = infer(ds.logs, { fixed: Object.freeze({ spanGroupFields, parentSpanLookupFields: 'caller' }) });
  assert.ok(result.config);
  assert.deepEqual(result.config.spanGroupFields, ['operation', 'service.name']);
  assert.equal(result.config.parentSpanLookupFields, 'caller');
  assert.deepEqual(result.choices.spanGroupFields.path, ['operation', 'service.name']);
  // `config` keeps the fixed form; `choices[].path` is always an array for list roles (API contract).
  assert.deepEqual(result.choices.parentSpanLookupFields.path, ['caller']);
  assertMapping(result, ds.logs, reference, { fixed: ['spanGroupFields', 'parentSpanLookupFields'] });
});

test('7f. a fixed field that does not exist in the data is returned as given', () => {
  // judgment: the spec says explicit fields are never overwritten; it does not say what else happens. It must not throw,
  // and the field must come back as given with source "fixed" (a warning is welcome but not required).
  const ds = fintechDataset();
  const result = infer(ds.logs, { fixed: { traceIdField: 'no.such.field' } });
  assert.equal(result.choices.traceIdField.path, 'no.such.field');
  assert.equal(result.choices.traceIdField.source, 'fixed');
  if (result.config) assert.equal(result.config.traceIdField, 'no.such.field');
});

// ---------------------------------------------------------------------------
// 8. Empty input
// ---------------------------------------------------------------------------

test('8. an empty array does not throw: no config, no quality, a warning', () => {
  const result = infer([]);
  assert.equal(result.config, null);
  assert.equal(result.quality, null);
  assert.ok(result.warnings.length >= 1);
  assert.deepEqual(Object.keys(result.choices).sort(), [...ROLES].sort(), 'every role has a choice');
  for (const role of ROLES) assert.equal(result.choices[role].path, null, role);

  // With fixed fields the result is not specified beyond: no throw, no quality, a warning.
  const fixed = infer([], { fixed: { traceIdField: 'a' } });
  assert.equal(fixed.quality, null);
  assert.ok(fixed.warnings.length >= 1);

  // Records without any field give nothing to infer from.
  const blank = infer([{}, {}, {}]);
  assert.equal(blank.config, null);
  assert.ok(blank.warnings.length >= 1);
});

// ---------------------------------------------------------------------------
// 9. Synthetic datasets with another vocabulary
// ---------------------------------------------------------------------------

test('9a. orders: ctx.correlationId, app, step, at, err, from (absent on roots)', () => {
  // Determinable: `ctx.correlationId` has 40 values with about 25 records each; `from` is missing on the 120 root
  // records and its values are a subset of the `app` values (that makes `app`, not `ctx.host`, the service);
  // `step` is the name that gives one root per trace (`validate` is shared by two apps, so `app` is needed in
  // the group); `err` is 0 except on the last record of a failing span, while `reply` is never 0 and `result`
  // is never empty; `at` is the only time; `ctx.tenant` has 4 values, too few for traces.
  const ds = ordersDataset();
  const apps = new Set(ds.logs.map(rec => String(rec.app)));
  const callers = ds.logs.flatMap(rec => ('from' in rec ? [String(rec.from)] : []));
  assert.ok(callers.every(caller => apps.has(caller)), 'precondition: from is a subset of app');
  assert.ok(ds.logs.some(rec => !('from' in rec)), 'precondition: from is absent on roots');
  assert.deepEqual([outcomeOf(ds.logs, ds.config).spans, outcomeOf(ds.logs, ds.config).roots], [354, 40]);
  assertMapping(infer(ds.logs), ds.logs, ds.config);
});

test('9b. orders: roots with from: null or from: "" give the same mapping', async (t) => {
  // The parent lookup field is the same; an empty value means "no parent" to the transform just like a missing key.
  for (const value of [null, '']) {
    await t.test(`from: ${JSON.stringify(value)}`, () => {
      const variant = ordersWithRootCaller(ordersDataset(), value);
      assertMapping(infer(variant.logs), variant.logs, variant.config);
    });
  }
});

test('9c. bestellung: German names, dotted key, epoch ms numbers, text error codes, "" on roots', () => {
  // Same values-based reasoning as 9a, in other words and shape: `aufrufer` is "" on roots and its other values
  // are a subset of `dienst`; `fehler` is "" or "E-<code>"; `zeit` holds epoch ms (about 1.77e12).
  // judgment: `lfdnr` is a record counter 1..N, which the transform would also read as (tiny) epoch milliseconds.
  // Which of `zeit` and `lfdnr` is the time is clear to a person, not from the parse alone, so the time role is
  // compared by outcome: the start times of the spans must be the real ones.
  const ds = bestellungDataset();
  const result = infer(ds.logs);
  assertMapping(result, ds.logs, ds.config, { outcomeOnly: ['timestampField'] });
  assert.ok(result.config);
  assert.equal(result.quality?.unparsedTimestamps, 0);
});

// ---------------------------------------------------------------------------
// Extra: properties that hold for any input
// ---------------------------------------------------------------------------

test('inference is deterministic, does not mutate its input and accepts frozen records', () => {
  const ds = fintechDataset();
  const before = JSON.stringify(ds.logs);
  const first = infer(ds.logs);
  const second = infer(deepFreeze(structuredClone(ds.logs)));
  assert.equal(JSON.stringify(ds.logs), before, 'input unchanged');
  assert.deepEqual(second, first, 'same result for equal input');
  assert.deepEqual(infer(ds.logs), first, 'same result on a second call');
});

test('every choice has a path (or null), a confidence, a reason, alternatives and a known source', () => {
  // judgment: the range of `confidence` is not fixed by the spec (a share of 0..1 is assumed only to the extent that it is finite and not negative).
  const ds = fintechDataset();
  const result = infer(ds.logs);
  for (const role of ROLES) {
    const choice = result.choices[role];
    assert.ok(choice.path === null || typeof choice.path === 'string' || Array.isArray(choice.path), role);
    assert.ok(Number.isFinite(choice.confidence) && choice.confidence >= 0, `${role} confidence ${choice.confidence}`);
    assert.equal(typeof choice.reason, 'string', role);
    assert.ok(Array.isArray(choice.alternatives), role);
    assert.ok(['fixed', 'heuristic', 'model'].includes(choice.source), role);
  }
  for (const role of ['traceIdField', 'serviceNameField', 'spanNameField', 'timestampField'] as const) {
    assert.ok(result.choices[role].reason.length > 0, `${role} has a reason`);
  }
});

test('quality describes the trial run: records, spans, traces, unparsed times, error share', () => {
  // judgment: errorRatio is assumed to be a fraction (2 errors in 21 spans in fintech), as its name says.
  const fintech = fintechDataset();
  const quality = infer(fintech.logs).quality;
  assert.ok(quality);
  assert.equal(quality.records, 61);
  assert.equal(quality.sampled, false);
  assert.equal(quality.spans, 21);
  assert.equal(quality.traces, 3);
  assert.equal(quality.unparsedTimestamps, 0);
  assert.ok(Math.abs(quality.errorRatio - 2 / 21) < 1e-9, `errorRatio ${quality.errorRatio}`);

  const logs = logsJsonDataset();
  const logsQuality = infer(logs.logs).quality;
  assert.ok(logsQuality);
  assert.equal(logsQuality.spans, 94);
  assert.equal(logsQuality.traces, 1);
  assert.equal(logsQuality.unparsedTimestamps, 0);
});

test('a smaller sampleSize marks the result as sampled and still finds the fields', () => {
  // judgment: how the trial run is scaled for a sample is not specified, so only the flag and the fields are checked.
  const ds = flatDataset();
  const result = infer(ds.logs, { sampleSize: 300 });
  assert.equal(result.quality?.sampled, true);
  assert.ok(result.config);
  assert.deepEqual(
    rolesOfConfig(omitFromConfig(result.config, 'traceIdField', 'spanGroupFields')),
    rolesOfConfig(omitFromConfig(ds.config, 'traceIdField', 'spanGroupFields')),
  );
  assert.equal(infer(ds.logs, { sampleSize: ds.logs.length }).quality?.sampled, false);
  // The result of a sampled run is still a config the transform accepts.
  assert.ok(transformLogs(ds.logs, result.config).resourceSpans.length > 0);
});
