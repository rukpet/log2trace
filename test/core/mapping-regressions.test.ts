/**
 * Mapping inference: regressions found in review, inputs the demo datasets do not exercise.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LogEntry } from '../../src/core/index.ts';
import { inferTransformConfig, profileLogs } from '../../src/core/mapping/index.ts';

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
