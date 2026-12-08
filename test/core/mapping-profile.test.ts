/**
 * Mapping inference: the field profile (`profileLogs`): fill rate, types, time formats, subset
 * relations and the sample.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LogEntry } from '../../src/core/index.ts';
import { profileLogs } from '../../src/core/mapping/index.ts';
import { sampleIndices } from '../../src/core/mapping/profile.ts';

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

