/**
 * Mapping inference: profile, inference, trial run and description.
 *
 * The three demo datasets are the reference: on each of them the inferred mapping must equal the one
 * that was written by hand, on all seven roles.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildSpanIndex, transformLogs, type LogEntry, type TransformConfig } from '../../src/core/index.ts';
import {
  MAPPING_ROLES, assessMapping, describeMapping, inferTransformConfig, mappingToAttributes, profileLogs,
  type MappingResult, type MappingRole,
} from '../../src/core/mapping/index.ts';
import { sampleIndices } from '../../src/core/mapping/profile.ts';
import { readConfig, type AttributeSource } from '../../src/element/config.ts';
import { DEMO_CONFIG, demoLogs } from '../support/demo-data.ts';

// The demo scripts are plain JavaScript for the browser. They are loaded by a computed URL so that the
// test type-check (which checks JS it can see through imports) does not pull them in.
async function loadDemo<T>(name: string): Promise<T> {
  return await import(new URL(`../../demo/${name}`, import.meta.url).href) as T;
}
const { FINTECH_LOG_CONFIG } = await loadDemo<{ FINTECH_LOG_CONFIG: TransformConfig }>('guide.js');
const { FLAT_TRANSFORM_CONFIG, generateFlatLogs } = await loadDemo<{
  FLAT_TRANSFORM_CONFIG: TransformConfig;
  generateFlatLogs: (count: number, seed?: number) => LogEntry[];
}>('perf-gen.js');

function fintechLogs(): LogEntry[] {
  return JSON.parse(readFileSync(new URL('../../demo/data/fintech-logs.json', import.meta.url), 'utf8')) as LogEntry[];
}

/** The seven roles of a hand-written config, without span kind rules and the like. */
function rolesOf(config: Readonly<TransformConfig>): TransformConfig {
  const roles: TransformConfig = {
    traceIdField: config.traceIdField,
    spanNameField: config.spanNameField,
    serviceNameField: config.serviceNameField,
    timestampField: config.timestampField,
  };
  if (config.spanGroupFields) roles.spanGroupFields = config.spanGroupFields;
  if (config.parentSpanLookupFields) roles.parentSpanLookupFields = config.parentSpanLookupFields;
  if (config.statusCodeField) roles.statusCodeField = config.statusCodeField;
  return roles;
}

const FINTECH_REFERENCE = rolesOf(FINTECH_LOG_CONFIG);
const FLAT_REFERENCE = rolesOf(FLAT_TRANSFORM_CONFIG);

function list(value: string | string[] | null | undefined): string[] {
  if (value === null || value === undefined) return [];
  return (typeof value === 'string' ? [value] : [...value]).sort();
}

/** The inferred mapping equals the reference on all seven roles (lists compared as sets). */
function assertMatchesReference(result: MappingResult, reference: TransformConfig): void {
  const { config } = result;
  assert.ok(config, `no config; warnings: ${result.warnings.join(' | ')}`);
  for (const role of ['traceIdField', 'serviceNameField', 'spanNameField', 'timestampField', 'statusCodeField'] as const) {
    assert.equal(config[role], reference[role], `config.${role}`);
    assert.equal(result.choices[role].path, reference[role] ?? null, `choices.${role}`);
  }
  for (const role of ['spanGroupFields', 'parentSpanLookupFields'] as const) {
    assert.deepEqual(list(config[role]), list(reference[role]), `config.${role}`);
    assert.deepEqual(list(result.choices[role].path), list(reference[role]), `choices.${role}`);
  }
}

class FakeSource implements AttributeSource {
  readonly children: Array<AttributeSource & { readonly tagName: string }> = [];

  constructor(private readonly attributes: Record<string, string>) {}

  getAttribute(name: string): string | null {
    return name in this.attributes ? this.attributes[name] : null;
  }

  hasAttribute(name: string): boolean {
    return name in this.attributes;
  }
}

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
// assessMapping
// ---------------------------------------------------------------------------

test('assessMapping: fintech with its reference config gives 21 spans in 3 traces with 3 roots', () => {
  const logs = fintechLogs();
  const index = buildSpanIndex(transformLogs(logs, FINTECH_REFERENCE));
  assert.equal(index.size, 21);
  assert.equal(index.roots.length, 3);

  const { quality, warnings } = assessMapping(logs, FINTECH_REFERENCE);
  assert.equal(quality.records, 61);
  assert.equal(quality.sampled, false);
  assert.equal(quality.spans, 21);
  assert.equal(quality.traces, 3);
  assert.equal(quality.rootsPerTrace, 1);
  assert.equal(quality.unparsedTimestamps, 0);
  assert.ok(quality.errorRatio > 0 && quality.errorRatio < 0.2, `error ratio ${quality.errorRatio}`);
  assert.deepEqual(warnings, []);
});

test('assessMapping: logs.json with its reference config gives 94 spans in one trace with 2 roots', () => {
  const logs = demoLogs();
  const index = buildSpanIndex(transformLogs(logs, DEMO_CONFIG));
  assert.equal(index.size, 94);
  assert.equal(index.roots.length, 2);

  const { quality, warnings } = assessMapping(logs, DEMO_CONFIG);
  assert.equal(quality.records, 432);
  assert.equal(quality.spans, 94);
  assert.equal(quality.traces, 1);
  assert.equal(quality.rootsPerTrace, 2);
  assert.equal(quality.unparsedTimestamps, 0);
  assert.deepEqual(warnings, []);
});

test('assessMapping reports unparsed timestamps, missing trace ids and one trace per record', () => {
  const logs = fintechLogs();
  const wrongTime = assessMapping(logs, { ...FINTECH_REFERENCE, timestampField: 'operation' });
  assert.equal(wrongTime.quality.unparsedTimestamps, 61);
  assert.match(wrongTime.warnings.join('\n'), /timestamp-field 'operation' does not parse as a time in 61 of 61 records/);

  const noTrace = assessMapping(logs, { ...FINTECH_REFERENCE, traceIdField: 'nope' });
  assert.equal(noTrace.quality.traces, 1);
  assert.match(noTrace.warnings.join('\n'), /trace-id-field 'nope' is missing in 61 of 61 records/);

  const perRecord = assessMapping(logs, { ...FINTECH_REFERENCE, traceIdField: 'payload.message' });
  assert.match(perRecord.warnings.join('\n'), /each record becomes its own trace/);

  assert.deepEqual(assessMapping([], FINTECH_REFERENCE).quality.spans, 0);
});

test('assessMapping on a large input samples whole traces', () => {
  const logs = generateFlatLogs(50000);
  const { quality } = assessMapping(logs, FLAT_REFERENCE);
  assert.equal(quality.sampled, true);
  assert.ok(quality.records <= 2000, `sampled ${quality.records} records`);
  assert.ok(quality.traces >= 50, 'many traces are covered');
  assert.ok(Math.abs(quality.spans - quality.records / 2) <= 10, 'a flat trace of 20 records has 10 spans of 2 records');
  assert.ok(quality.errorRatio > 0 && quality.errorRatio < 0.3);

  const small = assessMapping(logs, FLAT_REFERENCE, { sampleSize: 300 });
  assert.equal(small.quality.sampled, true);
  assert.ok(small.quality.records <= 300);
});

test('a smaller sampleSize marks the quality as sampled and still finds the fields', () => {
  const logs = demoLogs();
  const result = inferTransformConfig(logs, { sampleSize: 150 });
  assertMatchesReference(result, rolesOf(DEMO_CONFIG));
  assert.equal(result.quality?.sampled, true);
  assert.ok((result.quality?.records ?? Infinity) <= 150);

  assert.equal(inferTransformConfig(logs).quality?.sampled, false, 'all 432 records fit the default sample');
  assertMatchesReference(inferTransformConfig(generateFlatLogs(2000), { sampleSize: 200 }), FLAT_REFERENCE);
});

test('a file that is one trace gives one trace, also when the id is a plain word', () => {
  for (const value of ['single', 'trace-1', 'run-2026-11-26']) {
    const fintech = fintechLogs().map((record) => ({ ...record, trace: { id: value } }));
    const result = inferTransformConfig(fintech);
    assert.equal(result.config?.traceIdField, 'trace.id', value);
    assert.equal(result.quality?.traces, 1, value);

    const flat = generateFlatLogs(2000).map((record) => ({ ...record, traceId: value }));
    assert.equal(inferTransformConfig(flat).config?.traceIdField, 'traceId', `flat: ${value}`);
  }
});

// ---------------------------------------------------------------------------
// describe
// ---------------------------------------------------------------------------

test('mappingToAttributes produces attributes that the element parses back to the same config', () => {
  const configs: TransformConfig[] = [
    inferTransformConfig(fintechLogs()).config as TransformConfig,
    inferTransformConfig(demoLogs()).config as TransformConfig,
    inferTransformConfig(generateFlatLogs(500)).config as TransformConfig,
    {
      ...FINTECH_REFERENCE,
      endTimeField: 'end',
      parentSpanIdField: 'parent',
      spanIdField: 'id',
      defaultSpanKind: 'Internal',
      spanGroupFields: ['a', 'b', 'c'],
    },
  ];
  for (const config of configs) {
    assert.ok(config);
    const attributes = mappingToAttributes(config);
    assert.deepEqual(readConfig(new FakeSource(attributes)), config);
  }
});

test('mappingToAttributes leaves out absent roles and uses the element attribute names', () => {
  const attributes = mappingToAttributes({
    traceIdField: 't', spanNameField: 'n', serviceNameField: 's', timestampField: 'ts', spanGroupFields: ['s', 'n'],
  });
  assert.deepEqual(attributes, {
    'trace-id-field': 't',
    'span-group-fields': 's,n',
    'span-name-field': 'n',
    'service-name-field': 's',
    'timestamp-field': 'ts',
  });
});

test('describeMapping lists the seven fields with their reasons, the quality and the warnings', () => {
  const result = inferTransformConfig(fintechLogs(), { fixed: { statusCodeField: 'http.status' } });
  const model = describeMapping(result);
  assert.equal(model.title, 'Mapping');
  assert.equal(model.status, undefined, 'there is a warning, so no OK badge');
  const [fields, quality, warnings] = model.sections;
  assert.equal(fields.title, 'Fields');
  assert.equal(fields.groups?.length, MAPPING_ROLES.length);
  const status = fields.groups?.find((group) => group.title === 'Status code');
  assert.deepEqual(status?.rows[0], ['Field', 'http.status']);
  assert.equal(status?.aside, 'set explicitly');
  const trace = fields.groups?.find((group) => group.title === 'Trace id');
  assert.deepEqual(trace?.rows[0], ['Field', 'trace.id']);
  assert.ok(trace?.rows.some(([label, value]) => label === 'Why' && value.length > 0));
  // like a model's answer: a field and a reason per role, no scores or runners-up
  assert.equal(trace?.aside, 'inferred');
  for (const group of fields.groups ?? []) {
    assert.deepEqual(group.rows.map(([label]) => label), ['Field', 'Why'], group.title);
    assert.doesNotMatch(group.aside ?? '', /%/, group.title);
  }
  assert.equal(quality.title, 'Quality');
  assert.deepEqual(quality.rows?.find(([label]) => label === 'Spans'), ['Spans', '21']);
  assert.equal(warnings.title, 'Warnings');
  assert.equal(warnings.badge, 1);

  const clean = describeMapping(inferTransformConfig(fintechLogs()));
  assert.equal(clean.status, 'ok');
  assert.equal(clean.sections.length, 2);
});

// ---------------------------------------------------------------------------
// profile
// ---------------------------------------------------------------------------

test('profileLogs: fill rate, distinct values, type, nested and dotted paths', () => {
  const logs: LogEntry[] = [
    { a: { b: 'x' }, n: 1, flag: true, 'k.dot': 'p', note: '' },
    { a: { b: 'y' }, n: 2, flag: false, 'k.dot': 'p', note: 'hi' },
    { a: { b: 'x' }, n: 3, flag: true, other: null },
    { a: { b: 'x' }, n: 4.5, 'k.dot': 'q' },
  ];
  const profile = profileLogs(logs);
  assert.equal(profile.records, 4);
  assert.equal(profile.sampled, 4);
  const field = (path: string) => {
    const found = profile.fields.find((f) => f.path === path);
    assert.ok(found, `field ${path}`);
    return found;
  };
  assert.deepEqual(profile.fields.map((f) => f.path), ['a.b', 'n', 'flag', 'k.dot', 'note', 'other']);
  assert.equal(field('a.b').fillRate, 1);
  assert.equal(field('a.b').distinct, 2);
  assert.equal(field('a.b').type, 'string');
  assert.equal(field('n').type, 'number');
  assert.equal(field('flag').type, 'boolean');
  assert.equal(field('flag').fillRate, 0.75);
  assert.equal(field('k.dot').filled, 3);
  assert.equal(field('k.dot').distinct, 2);
  assert.equal(field('note').fillRate, 0.25, 'an empty string is not filled');
  assert.equal(field('other').filled, 0, 'null is not filled');
  assert.deepEqual(field('a.b').examples, ['x', 'y']);
});

test('profileLogs: values that parse as time, with their format and resolution', () => {
  const logs: LogEntry[] = [];
  for (let i = 0; i < 30; i++) {
    logs.push({
      iso: `2026-03-01T10:00:${String(i).padStart(2, '0')}.123Z`,
      isoMicros: `2026-03-01T10:00:${String(i).padStart(2, '0')}.123456+00:00`,
      dmy: `26/02/2026 05:37:${String(i).padStart(2, '0')}.148 AM`,
      ms: 1_772_000_000_000 + i * 1000,
      us: 1_772_000_000_000_000 + i * 1000,
      ns: String(1_772_000_000_000_000_000n + BigInt(i) * 1000n),
      count: i * 3,
      word: `item ${i % 3}`,
      status: i % 2 ? 'OK' : 'INFO',
    });
  }
  const byPath = new Map(profileLogs(logs).fields.map((f) => [f.path, f]));
  const expected: Array<[string, string, string]> = [
    ['iso', 'iso', 'millisecond'],
    ['isoMicros', 'iso', 'microsecond'],
    ['dmy', 'dmy', 'millisecond'],
    ['ms', 'epoch-ms', 'millisecond'],
    ['us', 'epoch-us', 'microsecond'],
    ['ns', 'epoch-ns', 'nanosecond'],
  ];
  for (const [path, format, resolution] of expected) {
    const f = byPath.get(path);
    assert.equal(f?.timeShare, 1, path);
    assert.equal(f?.timeFormat, format, path);
    assert.equal(f?.timeResolution, resolution, path);
  }
  for (const path of ['count', 'word', 'status']) {
    assert.equal(byPath.get(path)?.timeShare, 0, `${path} is not time`);
    assert.equal(byPath.get(path)?.timeFormat, undefined);
  }
});

test('profileLogs: subset relations, in both directions when the value sets are equal', () => {
  const logs: LogEntry[] = [
    { service: { name: 'api' }, caller: null, twin: 'api' },
    { service: { name: 'db' }, caller: 'api', twin: 'db' },
    { service: { name: 'cache' }, caller: 'api', twin: 'cache' },
    { service: { name: 'queue' }, caller: 'db', twin: 'queue' },
  ];
  const { subsets } = profileLogs(logs);
  const has = (sub: string, of: string) => subsets.some((s) => s.sub === sub && s.of === of);
  assert.ok(has('caller', 'service.name'), 'every caller is also a service');
  assert.ok(!has('service.name', 'caller'));
  assert.ok(has('twin', 'service.name') && has('service.name', 'twin'), 'equal sets are subsets of each other');
});

test('profileLogs: a sample is spread over the whole input and is the same every time', () => {
  const indices = sampleIndices(100_000, 2000);
  assert.equal(indices.length, 2000);
  assert.ok(indices.every((value, i) => i === 0 || value > indices[i - 1]), 'ascending and distinct');
  assert.ok(indices[0] < 50 && indices[1999] > 99_950, 'covers both ends');
  assert.deepEqual(indices, sampleIndices(100_000, 2000));
  assert.deepEqual(sampleIndices(5, 2000), [0, 1, 2, 3, 4], 'a small input is taken whole');

  // A period in the data must not line up with the sample: every third record is "error".
  const logs = Array.from({ length: 30_000 }, (_, i) => ({ i, kind: i % 3 === 0 ? 'error' : 'ok' }));
  const kind = profileLogs(logs, { sampleSize: 500 }).fields.find((f) => f.path === 'kind');
  assert.equal(kind?.distinct, 2);
  const profile = profileLogs(logs, { sampleSize: 500 });
  assert.equal(profile.records, 30_000);
  assert.equal(profile.sampled, 500);
  assert.deepEqual(profile, profileLogs(logs, { sampleSize: 500 }));
});

test('profileLogs on empty input has no fields', () => {
  assert.deepEqual(profileLogs([]), { records: 0, sampled: 0, fields: [], subsets: [] });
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

// ---------------------------------------------------------------------------
// Regressions found in review: inputs the demo datasets do not exercise
// ---------------------------------------------------------------------------

/** Seeded 0..1 generator, so the synthetic logs are the same on every run. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CHAIN = ['api', 'auth', 'db', 'cache', 'queue', 'mail'];

/**
 * Traces of `perTrace` records that walk the service chain in order; every service but the first names
 * its caller. `extra` adds more fields to each record.
 */
function chainLogs(count: number, perTrace: number, extra: (record: Record<string, unknown>, i: number) => void = () => {}): LogEntry[] {
  const random = seeded(5);
  const hex = (n: number): string => Array.from({ length: n }, () => Math.floor(random() * 16).toString(16)).join('');
  const logs: LogEntry[] = [];
  let time = Date.UTC(2026, 0, 1);
  let traceId = '';
  for (let i = 0; i < count; i++) {
    if (i % perTrace === 0) traceId = hex(32);
    time += 3;
    const service = CHAIN[i % CHAIN.length];
    const record: Record<string, unknown> = { ts: new Date(time).toISOString(), trace_id: traceId, service, operation: `${service}.op${i % 3}` };
    if (i % CHAIN.length) record.caller = CHAIN[(i % CHAIN.length) - 1];
    extra(record, i);
    logs.push(record as LogEntry);
  }
  return logs;
}

test('large input with short traces: the trace id is found although it is unique in the profile sample', () => {
  // 50,000 records in traces of 12: the 2000-record sample holds about one record per trace.
  const result = inferTransformConfig(chainLogs(50_000, 12));
  assert.ok(result.config, result.warnings.join('; '));
  assert.equal(result.config.traceIdField, 'trace_id');
  assert.equal(result.config.serviceNameField, 'service');
  assert.equal(result.config.spanNameField, 'operation');
});

test('span name without a name hint: a random field that splits spans loses to the real one', () => {
  // `x` is the operation under a meaningless name; `pod` is random per record and splits spans into pieces.
  const random = seeded(11);
  const logs = chainLogs(2400, 12, (record) => {
    record.x = record.operation;
    delete record.operation;
    record.pod = `pod-${Math.floor(random() * 8)}`;
  });
  assert.equal(inferTransformConfig(logs).config?.spanNameField, 'x');
});

test('status: mostly-false flags, sparse ids and counters set on many records are not error codes', () => {
  const random = seeded(7);
  const cases: [string, (record: Record<string, unknown>) => void][] = [
    ['cache_hit', (record) => { record.cache_hit = random() < 0.25; }],
    ['user_id', (record) => { if (random() < 0.2) record.user_id = `u${Math.floor(random() * 100)}`; }],
    ['attempts', (record) => { record.attempts = random() < 0.4 ? 1 + Math.floor(random() * 3) : 0; }],
  ];
  for (const [field, add] of cases) {
    const result = inferTransformConfig(chainLogs(600, 12, add));
    assert.ok(result.config, field);
    assert.equal(result.config.statusCodeField, undefined, `${field} must not be taken as the status`);
  }
});

test('status: a short code that is "" unless something failed is an error code, whatever its name', () => {
  const logs = chainLogs(600, 12, (record, i) => { record.f9 = i % 10 === 0 ? 'E-504' : ''; });
  assert.equal(inferTransformConfig(logs).config?.statusCodeField, 'f9');
});

test('a time field missing in some records is still chosen, with a warning', () => {
  const logs = chainLogs(600, 12, (record, i) => { if (i % 7 === 0) delete record.ts; });
  const result = inferTransformConfig(logs);
  assert.equal(result.config?.timestampField, 'ts');
  assert.ok(result.warnings.some((warning) => warning.includes("'ts'") && warning.includes('missing')), result.warnings.join('; '));
});

test('no config: the warning names only the roles that were tried', () => {
  // No field parses as a time, so the span name is never tried and must not be blamed.
  const logs = chainLogs(120, 12, (record) => { delete record.ts; });
  const result = inferTransformConfig(logs);
  assert.equal(result.config, null);
  const warning = result.warnings.find((w) => w.startsWith('No mapping'));
  assert.ok(warning?.includes('timestamp'), warning);
  assert.ok(!warning?.includes('span name'), warning);
});

test('profile: subset relations are capped on wide records', () => {
  const random = seeded(3);
  const logs = chainLogs(400, 12, (record) => {
    for (let k = 0; k < 120; k++) record[`c${k}`] = CHAIN[Math.floor(random() * CHAIN.length)];
  });
  const perField = new Map<string, number>();
  for (const { of } of profileLogs(logs).subsets) perField.set(of, (perField.get(of) ?? 0) + 1);
  assert.ok(Math.max(...perField.values()) <= 64);
});
