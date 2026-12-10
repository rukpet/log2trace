/**
 * Small, hand-made cases for the data layer: field access, SpanKind, log
 * grouping in `transformLogs`, and parent/child resolution in `buildSpanIndex`.
 * Expectations record the behaviour of the pre-rework implementation (1.0.0-RC2).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getField, transformLogs, tryParseTimestampNano } from '../../src/core/transform.ts';
import { buildSpanIndex } from '../../src/core/span-index.ts';
import {
  SpanKind,
  spanKindName,
  type ResourceSpans,
  type Span,
  type TraceData,
} from '../../src/core/otel/trace.ts';
import type { KeyValue } from '../../src/core/otel/common.ts';

function allSpans(traceData: TraceData): Span[] {
  return traceData.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans));
}

function durationNs(span: Span): bigint {
  return BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano);
}

function kv(key: string, stringValue: string): KeyValue {
  return { key, value: { stringValue } };
}

function makeSpan(spanId: string, parentSpanId: string | undefined, startMs: number, endMs: number): Span {
  return {
    traceId: 't1',
    spanId,
    parentSpanId,
    name: spanId,
    kind: SpanKind.Internal,
    startTimeUnixNano: String(BigInt(startMs) * 1_000_000n),
    endTimeUnixNano: String(BigInt(endMs) * 1_000_000n),
    attributes: [],
  };
}

function makeResource(service: string, spans: Span[]): ResourceSpans {
  return {
    resource: { attributes: [kv('service.name', service)] },
    scopeSpans: [{ scope: { name: 'test' }, spans }],
  };
}

test('getField walks dot paths and stringifies object leaves', () => {
  const log = { text: { Action: 'Login', Code: 0, nested: { ok: true } }, list: [1, 2] };

  assert.equal(getField(log, 'text.Action'), 'Login');
  assert.equal(getField(log, 'text.Code'), 0);
  assert.equal(getField(log, 'text.nested.ok'), true);
  assert.equal(getField(log, 'text.missing.deeper'), undefined);
  assert.equal(getField(log, 'text.nested'), '[object Object]');
  assert.equal(getField(log, 'list'), '1,2');
});

test('getField reads keys that contain dots, at the root and at a nested level', () => {
  assert.equal(getField({ 'service.name': 'api' }, 'service.name'), 'api');
  assert.equal(getField({ resource: { 'service.name': 'api' } }, 'resource.service.name'), 'api');
  assert.equal(getField({ 'resource.service.name': 'api' }, 'resource.service.name'), 'api');
  assert.equal(getField({ 'a.b': { 'c.d': 7 } }, 'a.b.c.d'), 7);
  assert.equal(getField({ 'service.name': { id: 1 } }, 'service.name'), '[object Object]');
});

test('getField prefers the nested path over a key with dots', () => {
  const log = { 'service.name': 'flat', service: { name: 'nested' } };
  assert.equal(getField(log, 'service.name'), 'nested');
  assert.equal(getField({ 'a.b': 'flat', a: { c: 1 } }, 'a.b'), 'flat', 'the nested path misses, so the dotted key is used');
});

test('getField returns undefined when neither the nested path nor a dotted key exists', () => {
  assert.equal(getField({ service: { id: 1 } }, 'service.name'), undefined);
  assert.equal(getField({ 'service.id': 1 }, 'service.name'), undefined);
  assert.equal(getField({ resource: { 'service.id': 1 } }, 'resource.service.name'), undefined);
  assert.equal(getField({}, 'name'), undefined);
  assert.equal(getField({ name: null } as object, 'name'), undefined);
});

test('transformLogs accepts keys with dots as mapped fields', () => {
  const logs = [
    { 'trace.id': 't1', 'service.name': 'api', op: 'a', ts: '2026-01-01T00:00:00.000Z' },
    { 'trace.id': 't1', 'service.name': 'db', op: 'b', ts: '2026-01-01T00:00:00.010Z' },
  ];
  const traceData = transformLogs(logs, {
    traceIdField: 'trace.id', serviceNameField: 'service.name', spanNameField: 'op', timestampField: 'ts',
  });
  assert.deepEqual(allSpans(traceData).map((s) => s.name).sort(), ['a', 'b']);
  assert.deepEqual(traceData.resourceSpans.map((rs) => rs.resource.attributes[0].value.stringValue).sort(), ['api', 'db']);
});

test('tryParseTimestampNano agrees with the transform on parsable values and gives undefined on the rest', () => {
  const parsable: Array<[string | number, bigint]> = [
    [1_500, 1_500_000_000n],                                  // small numbers stay relative milliseconds
    [1_700_000_000_123, 1_700_000_000_123_000_000n],          // epoch millis (below 1e14)
    [99_999_999_999_999, 99_999_999_999_999_000_000n],        // still millis
    [1_700_000_000_123_456, 1_700_000_000_123_456_000n],      // epoch micros (from 1e14)
    [1_700_000_000_123_456_789, 1_700_000_000_123_456_768n],  // epoch nanos as a double (from 1e17)
    ['1700000000123', 1_700_000_000_123_000_000n],
    ['1700000000123456', 1_700_000_000_123_456_000n],
    ['1700000000123456789', 1_700_000_000_123_456_789n],
    ['2026-01-15T10:00:00.025Z', 1_768_471_200_025_000_000n],
    ['2026-01-15T10:00:00.025', 1_768_471_200_025_000_000n],
    ['26/02/2026 05:37:21.148 AM', 1_772_084_241_148_000_000n],
  ];
  for (const [value, nanos] of parsable) assert.equal(tryParseTimestampNano(value), nanos, String(value));

  for (const value of ['', 'not a time', 'OK', undefined, true, null as never, Number.NaN]) {
    assert.equal(tryParseTimestampNano(value), undefined, String(value));
  }
});

test('tryParseTimestampNano reads slash dates day-first in UTC whatever the day and local zone', () => {
  const nanos = (y: number, mo: number, d: number, h: number, mi: number, s: number, ms: number): bigint =>
    BigInt(Date.UTC(y, mo - 1, d, h, mi, s, ms)) * 1_000_000n;
  const cases: Array<[string, bigint]> = [
    ['10/12/2026 23:00:01.250', nanos(2026, 12, 10, 23, 0, 1, 250)],     // day <= 12: 10 December, not 12 October
    ['01/02/2026 04:30:29.531', nanos(2026, 2, 1, 4, 30, 29, 531)],
    ['1/2/2026 04:30:29', nanos(2026, 2, 1, 4, 30, 29, 0)],
    ['10/12/2026 11:15:00.5 PM', nanos(2026, 12, 10, 23, 15, 0, 500)],   // day <= 12 with AM/PM
    ['05/06/2026 12:00:00.000 AM', nanos(2026, 6, 5, 0, 0, 0, 0)],
    ['26/02/2026 05:37:21.148 AM', nanos(2026, 2, 26, 5, 37, 21, 148)],  // day > 12 with AM/PM
    ['26/02/2026 05:37:21.148', nanos(2026, 2, 26, 5, 37, 21, 148)],     // day > 12 without
    ['31/12/2026 12:30:00 PM', nanos(2026, 12, 31, 12, 30, 0, 0)],
  ];
  const zone = process.env.TZ;
  try {
    for (const tz of ['UTC', 'America/New_York', 'Asia/Tokyo']) {
      process.env.TZ = tz;
      for (const [value, expected] of cases) assert.equal(tryParseTimestampNano(value), expected, `${value} in ${tz}`);
      // A day-first shape with an impossible month is not re-read month-first.
      assert.equal(tryParseTimestampNano('05/13/2026 10:00:00'), undefined, tz);
      // ISO and epoch inputs are unchanged.
      assert.equal(tryParseTimestampNano('2026-01-15T10:00:00.025'), 1_768_471_200_025_000_000n, tz);
      assert.equal(tryParseTimestampNano('2026-01-15T10:00:00.025Z'), 1_768_471_200_025_000_000n, tz);
      assert.equal(tryParseTimestampNano('2026-01-15T12:00:00.025+02:00'), 1_768_471_200_025_000_000n, tz);
      assert.equal(tryParseTimestampNano('1700000000123'), 1_700_000_000_123_000_000n, tz);
      assert.equal(tryParseTimestampNano(1_700_000_000_123_456), 1_700_000_000_123_456_000n, tz);
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test('transformLogs keeps reading an unparsable timestamp as 0', () => {
  const traceData = transformLogs([{ id: 't1', svc: 's', op: 'a', ts: 'not a time' }], {
    traceIdField: 'id', serviceNameField: 'svc', spanNameField: 'op', timestampField: 'ts',
  });
  assert.equal(allSpans(traceData)[0].startTimeUnixNano, '0');
});

test('SpanKind is an enum with a reverse lookup', () => {
  assert.deepEqual(
    [SpanKind.Unspecified, SpanKind.Internal, SpanKind.Server, SpanKind.Client, SpanKind.Producer, SpanKind.Consumer],
    [0, 1, 2, 3, 4, 5],
  );
  assert.equal(spanKindName(SpanKind.Server), 'Server');
  assert.equal(spanKindName(SpanKind.Consumer), 'Consumer');
  assert.equal(spanKindName(99), undefined);
});

const LOGS = [
  { id: 'a1', trace: 'T1', svc: 'api', action: 'Login', at: '2026-01-01T00:00:00.000Z', code: 0 },
  { id: 'a2', trace: 'T1', svc: 'api', action: 'Login', at: '2026-01-01T00:00:00.250Z', code: 5 },
  { id: 'b1', trace: 'T1', svc: 'db', action: 'Query', at: '2026-01-01T00:00:00.100Z', code: 0 },
  { id: 'c1', trace: 'T2', svc: 'api', action: 'Login', at: '2026-01-01T00:01:00.000Z', code: 0 },
];

const GROUPED_CONFIG = {
  traceIdField: 'trace',
  spanGroupFields: ['svc', 'action'],
  spanNameField: 'action',
  serviceNameField: 'svc',
  timestampField: 'at',
  statusCodeField: 'code',
};

test('transformLogs groups logs into spans per trace and service', () => {
  const traceData = transformLogs(LOGS, GROUPED_CONFIG);
  const spans = allSpans(traceData);

  assert.equal(traceData.resourceSpans.length, 2, 'one ResourceSpans per service (api, db)');
  assert.equal(spans.length, 3);
  assert.equal(spans.reduce((n, s) => n + (s.events?.length ?? 0), 0), LOGS.length);

  const [login1, login2, query] = spans;
  assert.equal(login1.events?.length, 2, 'same trace + service + action share one span');
  assert.equal(login1.status?.code, 2, 'a truthy status code marks the span as an error');
  assert.equal(durationNs(login1), 250_000_000n);
  assert.equal(login2.status?.code, 1);
  assert.equal(durationNs(login2), 1_000_000n, 'a single-log span lasts at least 1 ms');
  assert.equal(query.name, 'Query');

  assert.equal(login1.traceId, '0059754a0059798b00597dcc0059820d', 'trace ids are deterministic djb2 hashes');
  assert.equal(query.traceId, login1.traceId, 'same trace value gives the same trace id');
  assert.notEqual(login2.traceId, login1.traceId);
  for (const span of spans) {
    assert.match(span.traceId, /^[0-9a-f]{32}$/);
    assert.match(span.spanId, /^[0-9a-f]{16}$/);
  }
});

test('transformLogs is deterministic', () => {
  assert.deepEqual(transformLogs(LOGS, GROUPED_CONFIG), transformLogs(LOGS, GROUPED_CONFIG));
});

test('transformLogs without spanGroupFields makes one span per log and links parents by id', () => {
  const traceData = transformLogs(
    [
      { id: 'p', parent: '', trace: 'T1', svc: 'api', action: 'Root', at: '2026-01-01T00:00:00.000Z' },
      { id: 'c', parent: 'p', trace: 'T1', svc: 'db', action: 'Child', at: '2026-01-01T00:00:00.050Z' },
    ],
    {
      traceIdField: 'trace',
      spanNameField: 'action',
      serviceNameField: 'svc',
      timestampField: 'at',
      spanIdField: 'id',
      parentSpanIdField: 'parent',
    },
  );
  const [root, child] = allSpans(traceData);

  assert.equal(root.name, 'Root');
  assert.equal(root.parentSpanId, undefined);
  assert.equal(child.parentSpanId, root.spanId);
});

test('buildSpanIndex resolves parents, sorts siblings by start and treats orphans as roots', () => {
  const index = buildSpanIndex({
    resourceSpans: [
      makeResource('a', [
        makeSpan('root', undefined, 1000, 2000),
        makeSpan('late', 'root', 1500, 1600),
        makeSpan('early', 'root', 1100, 1200),
      ]),
      makeResource('b', [makeSpan('orphan', 'missing', 500, 600)]),
    ],
  });

  assert.equal(index.size, 4);
  assert.deepEqual(index.roots, ['orphan', 'root'], 'roots are sorted by start time');
  assert.deepEqual(index.childrenOf.get('root'), ['early', 'late'], 'children are sorted by start time');
  assert.deepEqual(index.timeRange, { min: 500, max: 2000 });
  assert.equal(index.traceId, 't1');
  assert.equal(index.spans.get('late')?.serviceName, 'a');
  assert.equal(index.spans.get('orphan')?.serviceName, 'b');
  assert.equal(index.spans.get('early')?.durationMs, 100);
});

test('buildSpanIndex handles an empty trace', () => {
  const index = buildSpanIndex({ resourceSpans: [] });

  assert.equal(index.size, 0);
  assert.deepEqual(index.roots, []);
  assert.deepEqual(index.timeRange, { min: 0, max: 0 });
  assert.equal(index.traceId, '');
});
