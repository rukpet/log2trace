/**
 * Mapping inference: the trial run (`assessMapping`) and the description of a mapping
 * (`describeMapping`, `mappingToAttributes`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSpanIndex, transformLogs, type TransformConfig } from '../../src/core/index.ts';
import {
  MAPPING_ROLES, assessMapping, describeMapping, inferTransformConfig, mappingToAttributes,
} from '../../src/core/mapping/index.ts';
import { readConfig, type AttributeSource } from '../../src/element/config.ts';
import { DEMO_CONFIG, demoLogs } from '../support/demo-data.ts';
import {
  FINTECH_REFERENCE, FLAT_REFERENCE, assertMatchesReference, fintechLogs, generateFlatLogs, rolesOf,
} from '../support/mapping-demo.ts';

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

