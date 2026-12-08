/**
 * One opaque id in all records as the trace id: the edges. Small files, constants that only look like ids,
 * a named trace id next to a build id, and the reference dataset whose id has no name hint.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOpaqueId } from '../../src/core/mapping/columns.ts';
import { infer } from '../support/mapping-assertions.ts';
import { logsJsonDataset } from '../support/mapping-reference.ts';
import { hostPerServiceLogs, oneTransactionDataset } from '../support/mapping-one-transaction.ts';
import { ordersDataset } from '../support/mapping-synthetic.ts';
import { orders } from '../support/mapping-repetition.ts';

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

test('small files of one transaction: from 15 records on, the constant id is the trace id for every seed, with no offer', () => {
  for (const records of [15, 20, 30, 50, 100, 200]) {
    for (const seed of SEEDS) {
      const result = infer(oneTransactionDataset(seed).logs.slice(0, records));
      assert.equal(result.config?.traceIdField, 'text.GroupKey', `seed ${seed}, ${records} records`);
      assert.ok(!result.warnings.some((text) => text.includes('repetitions')), `seed ${seed}, ${records} records`);
    }
  }
});

/** The one-transaction file with extra constant fields next to the id. */
function withConstants(extra: Record<string, unknown>, keepKey: boolean): never {
  return oneTransactionDataset().logs.map((record) => {
    const text = { ...(record.text as Record<string, unknown>), ...extra };
    if (!keepKey) delete text.GroupKey;
    return { ...record, text };
  }) as never;
}

test('constants that are only a word with a digit (region, version, host) are never the trace id', () => {
  const settings = { Region: 'eu-west-1', Version: 'v1.2.3', Host: 'host-01' };
  assert.equal(infer(withConstants(settings, true)).config?.traceIdField, 'text.GroupKey');
  const without = infer(withConstants(settings, false)).config?.traceIdField;
  assert.ok(without !== undefined && !['text.Region', 'text.Version', 'text.Host', 'text.SiteName'].includes(without), String(without));
  // The same on independent requests: a build id that is a word with a digit is no reason to show one trace.
  for (const build of ['eu-west-1', 'v1.2.3', 'host-01', 'node-3']) {
    const scenario = orders('D', 1, 'web', false);
    const logs = scenario.logs.map((record) => ({ ...record, text: { ...(record.text as Record<string, unknown>), Build: build } }));
    assert.notEqual(infer(logs).config?.traceIdField, 'text.Build', build);
  }
});

test('an opaque id is a uuid, hex, a long number or a base64-like token; a word with a digit is not', () => {
  for (const value of ['3f2b8c1e-9d4a-4b7e-8f21-6c5d0e9a1b23', 'a41f9c07d2e85b36', '1000001', 'Xk3Tq9LmZp2VbN7rWc4HdA']) assert.ok(isOpaqueId(value), value);
  for (const value of ['eu-west-1', 'v1.2.3', 'host-01', 'node-3', 'TEST-SITE', 'checkout', '12345']) assert.ok(!isOpaqueId(value), value);
});

test('a trace id with a name (correlation id) wins over a build id that is the same in every record', () => {
  const logs = ordersDataset(40).logs.map((record) => ({ ...record, build: 'a41f9c07d2e85b36' }));
  const result = infer(logs);
  assert.equal(result.config?.traceIdField, 'ctx.correlationId');
  assert.equal(result.quality?.traces, 40);
  assert.ok(!result.warnings.some((text) => text.includes('repetitions')));
});

test('logs.json, whose single id has no name hint, keeps its trace id and its runners-up', () => {
  const choice = infer(logsJsonDataset().logs).choices.traceIdField;
  assert.equal(choice.path, 'text.BTMID');
  const paths = choice.alternatives.map((alternative) => alternative.path);
  assert.ok(paths.includes('text.MachineName') && paths.includes('text.RequesterID'), paths.join(', '));
});

/** A slice of the one-transaction file with one stray record of another shape (it adds a root). */
function withStray(records: number, seed: number): never {
  const logs = oneTransactionDataset(seed).logs.slice(0, records);
  const stray = { ...logs[0], text: { GroupKey: (logs[0].text as Record<string, unknown>).GroupKey, Kind: 'audit' } };
  return [...logs.slice(0, 10), stray, ...logs.slice(10)] as never;
}

test('a stray record of another shape adds a root, and the constant id stays the trace id', () => {
  for (const seed of SEEDS) {
    const result = infer(withStray(48, seed));
    assert.equal(result.config?.traceIdField, 'text.GroupKey', `seed ${seed}`);
    assert.equal(result.quality?.traces, 1, `seed ${seed}`);
  }
});

test('span name: a host the service determines does not win over the action, although it gives fewer roots', () => {
  // The root service logs two actions, so naming spans by action leaves two roots and by host one.
  const result = infer(hostPerServiceLogs() as never);
  assert.equal(result.config?.traceIdField, 'text.Key');
  assert.equal(result.config?.spanNameField, 'text.Action');
  // The same with action names that every service shares.
  const shared = hostPerServiceLogs({ actions: (service) => (service === 'Gateway' ? ['Receive', 'Respond'] : ['Start', 'Done']) });
  assert.equal(infer(shared as never).config?.spanNameField, 'text.Action');
});

test('span name: one operation per service stays the name next to a load-balanced host', () => {
  // The host splits every service in two and adds roots; it has no name hint, so the operation stays.
  const logs = hostPerServiceLogs({ actions: (service) => [`${service}Op`], perAction: 3, host: (service, k) => `srv-${service.toLowerCase()}-0${1 + (k % 2)}` });
  assert.equal(infer(logs as never).config?.spanNameField, 'text.Action');
});
