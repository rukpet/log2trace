/**
 * Independent tests of automatic mapping inference on data the heuristic was not tuned to.
 *
 * The datasets are the three demo datasets and two synthetic ones, altered in ways that keep a
 * reference mapping valid (see `test/support/mapping-variants.ts`). Each case says in a comment why
 * the expected answer follows from the values alone. Where it does not, the test checks the outcome
 * that matters (the trace and span counts the transform produces, no status trap) instead of a field
 * name and is marked `judgment:`.
 *
 * Statuses, fixed fields and empty input are in `mapping-variants-roles.test.ts`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getField, transformLogs } from '../../src/core/index.ts';
import type { LogEntry } from '../../src/core/index.ts';
import {
  ROLES, fintechDataset, flatDataset, logsJsonDataset, omitFromConfig, outcomeOf, rolesOfConfig,
} from '../support/mapping-reference.ts';
import type { Dataset } from '../support/mapping-reference.ts';
import {
  assertMapping, assertStartsMatch, deepFreeze, errorShare, ambiguousIn, infer,
} from '../support/mapping-assertions.ts';
import {
  decoyVariant, dottedKeysVariant, epochVariant, innerDottedVariant, mixedDottedVariant, renamedVariant,
  singleTraceVariant, traceValues,
} from '../support/mapping-variants.ts';
import type { EpochUnit, Variant } from '../support/mapping-variants.ts';
import { bestellungDataset, ordersDataset, ordersWithRootCaller } from '../support/mapping-synthetic.ts';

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
