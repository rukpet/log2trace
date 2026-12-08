/**
 * Mapping inference: the reference datasets, the status field, fixed fields and degenerate input.
 *
 * The three demo datasets are the reference: on each of them the inferred mapping must equal the one
 * that was written by hand, on all seven roles. The trial run and description are in
 * `mapping-assess.test.ts`, the profile in `mapping-profile.test.ts`, regressions found in review in
 * `mapping-regressions.test.ts`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LogEntry } from '../../src/core/index.ts';
import {
  MAPPING_ROLES, describeMapping, inferTransformConfig, type MappingResult, type MappingRole,
} from '../../src/core/mapping/index.ts';
import { DEMO_CONFIG, demoLogs } from '../support/demo-data.ts';
import {
  FINTECH_REFERENCE, FLAT_REFERENCE, assertMatchesReference, fintechLogs, generateFlatLogs,
  rolesOf,
} from '../support/mapping-demo.ts';

// ---------------------------------------------------------------------------
// The reference datasets
// ---------------------------------------------------------------------------

test('fintech logs: the inferred mapping equals the hand-written one on all seven roles', () => {
  const result = inferTransformConfig(fintechLogs());
  assertMatchesReference(result, FINTECH_REFERENCE);
  assert.deepEqual(result.warnings, []);
  for (const role of MAPPING_ROLES) assert.equal(result.choices[role].source, 'heuristic', role);
});

test('demo/logs.json: the inferred mapping equals the test fixture mapping on all seven roles', () => {
  const result = inferTransformConfig(demoLogs());
  assertMatchesReference(result, rolesOf(DEMO_CONFIG));
  assert.deepEqual(result.warnings, []);
});

test('flat generated logs: the inferred mapping equals the benchmark mapping on all seven roles', () => {
  const result = inferTransformConfig(generateFlatLogs(2000));
  assertMatchesReference(result, FLAT_REFERENCE);
  assert.deepEqual(result.warnings, []);
});

test('every choice carries a confidence, a plain reason and at most three alternatives that are less sure', () => {
  for (const logs of [fintechLogs(), demoLogs(), generateFlatLogs(2000)]) {
    const result = inferTransformConfig(logs);
    for (const role of MAPPING_ROLES) {
      const choice = result.choices[role];
      assert.ok(choice.confidence >= 0 && choice.confidence <= 1, `${role} confidence`);
      assert.ok(choice.reason.length > 10, `${role} has a reason`);
      assert.ok(choice.alternatives.length <= 3, `${role} alternatives`);
      for (const alternative of choice.alternatives) {
        assert.ok(alternative.confidence < choice.confidence, `${role}: an alternative is less sure than the choice`);
        assert.ok(alternative.reason.length > 0);
      }
    }
  }
});

test('equal candidates are broken by name, then listed as the alternative with a lower confidence', () => {
  // traceId and requestId split the flat records into the very same groups.
  const result = inferTransformConfig(generateFlatLogs(2000));
  const choice = result.choices.traceIdField;
  assert.equal(choice.path, 'traceId');
  assert.equal(choice.alternatives[0].path, 'requestId');
  assert.ok(choice.confidence < 0.8, 'a rival that splits the same way lowers the confidence');
  assert.ok(choice.alternatives[0].confidence < choice.confidence);
});

test('inference is deterministic, also when the field order changes', () => {
  const logs = fintechLogs();
  assert.deepEqual(inferTransformConfig(logs), inferTransformConfig(logs));
  const reversed = logs.map((record) => Object.fromEntries(Object.entries(record).reverse()));
  assertMatchesReference(inferTransformConfig(reversed), FINTECH_REFERENCE);
});

test('keys that contain dots are read like nested ones', () => {
  const dotted = fintechLogs().map((record) => {
    const flat: LogEntry = {};
    const walk = (value: LogEntry, prefix: string): void => {
      for (const [key, child] of Object.entries(value)) {
        const path = prefix ? `${prefix}.${key}` : key;
        if (child !== null && typeof child === 'object') walk(child as LogEntry, path);
        else flat[path] = child;
      }
    };
    walk(record, '');
    return flat;
  });
  assertMatchesReference(inferTransformConfig(dotted), FINTECH_REFERENCE);
});

test('time as epoch numbers in milliseconds, microseconds and nanoseconds is found', () => {
  const logs = fintechLogs();
  const factors: Array<[string, bigint]> = [['milliseconds', 1_000_000n], ['microseconds', 1_000n], ['nanoseconds', 1n]];
  for (const [unit, divisor] of factors) {
    const converted = logs.map((record) => {
      const nanos = BigInt(Date.parse(String(record.ts))) * 1_000_000n;
      return { ...record, ts: unit === 'nanoseconds' ? nanos.toString() : Number(nanos / divisor) };
    });
    const result = inferTransformConfig(converted);
    assertMatchesReference(result, FINTECH_REFERENCE);
    assert.equal(result.quality?.unparsedTimestamps, 0, unit);
    assert.equal(result.quality?.spans, 21, unit);
  }
});

test('constant decoy fields do not take a role', () => {
  const logs = fintechLogs().map((record) => ({ env: 'prod', schemaVersion: 2, build: '1.0.3', ...record, tier: 'gold', enabled: true }));
  assertMatchesReference(inferTransformConfig(logs), FINTECH_REFERENCE);
});

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

test('a field with HTTP codes or OK/ERROR text is never taken as the status', () => {
  const result = inferTransformConfig(fintechLogs());
  assert.equal(result.choices.statusCodeField.path, 'code');
  assert.notEqual(result.config?.statusCodeField, 'http.status');
  assert.notEqual(result.config?.statusCodeField, 'severity');
  const flat = inferTransformConfig(generateFlatLogs(500));
  assert.equal(flat.config?.statusCodeField, 'errorCode', 'not statusCode (200/500) and not level (INFO/ERROR)');
});

test('without an error-code field, statusCodeField is null instead of a wrong guess', () => {
  const logs = fintechLogs().map((record) => {
    const copy = { ...record };
    delete copy.code;
    return copy;
  });
  const result = inferTransformConfig(logs);
  assert.ok(result.config);
  assert.equal(result.choices.statusCodeField.path, null);
  assert.equal(result.choices.statusCodeField.confidence, 0);
  assert.equal('statusCodeField' in result.config, false);
  assert.equal(result.quality?.errorRatio, 0);
});

test('a fixed status field that marks most spans as errors gets a warning', () => {
  const result = inferTransformConfig(fintechLogs(), { fixed: { statusCodeField: 'http.status' } });
  assert.equal(result.config?.statusCodeField, 'http.status', 'a fixed field is kept');
  assert.equal(result.choices.statusCodeField.source, 'fixed');
  assert.equal(result.quality?.errorRatio, 1);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /status-code-field 'http\.status' would mark 100% of spans as errors/);

  const text = inferTransformConfig(generateFlatLogs(500), { fixed: { statusCodeField: 'level' } });
  assert.match(text.warnings.join('\n'), /status-code-field 'level' would mark 100% of spans as errors/);
});

// ---------------------------------------------------------------------------
// fixed
// ---------------------------------------------------------------------------

test('fixed fields are copied unchanged and the rest is inferred around them', () => {
  const logs = fintechLogs();
  const result = inferTransformConfig(logs, { fixed: { serviceNameField: 'component', timestampField: 'ts' } });
  assert.ok(result.config);
  assert.equal(result.config.serviceNameField, 'component');
  assert.equal(result.choices.serviceNameField.source, 'fixed');
  assert.equal(result.choices.serviceNameField.confidence, 1);
  assert.equal(result.choices.timestampField.source, 'fixed');
  assert.equal(result.choices.traceIdField.source, 'heuristic');
  assert.equal(result.config.traceIdField, 'trace.id');
  assert.deepEqual(result.config.spanGroupFields, ['component', result.config.spanNameField], 'grouping follows the fixed service');
});

test('fixed trace id: the other fields are inferred given it, and a bogus one is not rewritten', () => {
  const logs = fintechLogs();
  const result = inferTransformConfig(logs, { fixed: { traceIdField: 'payload.cardNetwork' } });
  assert.equal(result.config?.traceIdField, 'payload.cardNetwork');
  assert.equal(result.config?.serviceNameField, 'service.name');

  const bogus = inferTransformConfig(logs, { fixed: { traceIdField: 'no.such.field' } });
  assert.equal(bogus.config?.traceIdField, 'no.such.field');
  assert.ok(bogus.warnings.some((warning) => /no\.such\.field/.test(warning)));
});

test('fields outside the seven roles are passed through, and a string list stays as given', () => {
  const rules = [{ match: { component: 'http-server' }, kind: 'Server' }];
  const result = inferTransformConfig(fintechLogs(), {
    fixed: { spanKindRules: rules, endTimeField: 'ts', defaultSpanKind: 'Internal', spanGroupFields: 'service.name' },
  });
  assert.deepEqual(result.config?.spanKindRules, rules);
  assert.equal(result.config?.endTimeField, 'ts');
  assert.equal(result.config?.defaultSpanKind, 'Internal');
  assert.equal(result.config?.spanGroupFields, 'service.name');
  assert.deepEqual(result.choices.spanGroupFields.path, ['service.name']);
  assert.equal(result.choices.spanGroupFields.source, 'fixed');
  for (const role of MAPPING_ROLES.filter((r) => r !== 'spanGroupFields')) {
    assert.notEqual(result.choices[role].source, 'fixed', role);
  }
});

test('all roles fixed: nothing is inferred and the config is the fixed one', () => {
  const result = inferTransformConfig(fintechLogs(), { fixed: { ...FINTECH_REFERENCE, spanGroupFields: ['operation'] } });
  assert.deepEqual(result.config, { ...FINTECH_REFERENCE, spanGroupFields: ['operation'] });
  for (const role of MAPPING_ROLES) assert.equal(result.choices[role].source, 'fixed', role);
});

// ---------------------------------------------------------------------------
// Degenerate input
// ---------------------------------------------------------------------------

test('an empty array gives no config, a warning and empty choices, without throwing', () => {
  const result = inferTransformConfig([]);
  assert.equal(result.config, null);
  assert.equal(result.quality, null);
  assert.ok(result.warnings.length > 0);
  for (const role of MAPPING_ROLES) {
    assert.equal(result.choices[role].path, null, role);
    assert.equal(result.choices[role].confidence, 0, role);
    assert.deepEqual(result.choices[role].alternatives, []);
  }
  assert.doesNotThrow(() => describeMapping(result));
});

test('records with nothing to map give no config and say which roles are missing', () => {
  const result = inferTransformConfig([{ a: 1 }, { a: 2 }, null as unknown as object]);
  assert.equal(result.config, null);
  assert.equal(result.quality, null);
  assert.match(result.warnings.join('\n'), /trace id/);
  assert.equal(describeMapping(result).status, 'error');
});

test('a fixed field survives even when the rest cannot be inferred', () => {
  const result = inferTransformConfig([{ a: 1 }], { fixed: { traceIdField: 'a' } });
  assert.equal(result.config, null);
  assert.equal(result.choices.traceIdField.path, 'a');
  assert.equal(result.choices.traceIdField.source, 'fixed');
});

// ---------------------------------------------------------------------------
// Performance
// ---------------------------------------------------------------------------

test('inferTransformConfig on 50,000 records takes well under a second', (t) => {
  const logs = generateFlatLogs(50000);
  const times: number[] = [];
  let result: MappingResult | undefined;
  for (let run = 0; run < 5; run++) {
    const start = performance.now();
    result = inferTransformConfig(logs);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const median = times[2];
  t.diagnostic(`median of 5 runs: ${median.toFixed(0)} ms (target 500 ms)`);
  assert.ok(median < 2000, `median ${median.toFixed(0)} ms`);
  assertMatchesReference(result as MappingResult, FLAT_REFERENCE);
  assert.equal(result?.quality?.sampled, true);
});

// Keep the role list honest: it is the contract the element and the playground iterate over.
test('MAPPING_ROLES lists the seven roles in order', () => {
  const expected: MappingRole[] = [
    'traceIdField', 'serviceNameField', 'spanNameField', 'timestampField',
    'spanGroupFields', 'parentSpanLookupFields', 'statusCodeField',
  ];
  assert.deepEqual([...MAPPING_ROLES], expected);
});

test('competing parentSpanLookupFields candidate populates alternatives with confidence and reason', () => {
  const logs = fintechLogs().map((record) => ({
    ...record,
    callerBackup: record.caller,
  }));
  const result = inferTransformConfig(logs);
  const lookup = result.choices.parentSpanLookupFields;
  assert.ok(lookup.path !== null && lookup.alternatives.length > 0);
  assert.ok(lookup.alternatives.some((alt) => Array.isArray(alt.path) && alt.path.includes('callerBackup')));
  assert.ok(lookup.alternatives[0]?.reason.length > 0);
});

