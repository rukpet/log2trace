/**
 * Mapping inference on a file that is one transaction: one opaque id in all records is the trace id, not
 * the caller account that splits the records. Repetitions of one flow under such an id (a batch, requests
 * with a build id) are in `mapping-repetition.test.ts`; the edges are in `mapping-one-transaction-edges.test.ts`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessMapping } from '../../src/core/mapping/index.ts';
import { rolesOfConfig, outcomeOf } from '../support/mapping-reference.ts';
import { infer } from '../support/mapping-assertions.ts';
import { bigTransactionDataset, oneTransactionDataset } from '../support/mapping-one-transaction.ts';

test('one transaction: the constant id is the trace id, not the caller account that splits the records', () => {
  const ds = oneTransactionDataset();
  const accounts = new Set(ds.logs.map((record) => (record.text as Record<string, unknown>).RunAs));
  assert.equal(accounts.size, 15, 'the account does split the records');

  const result = infer(ds.logs);
  assert.ok(result.config, result.warnings.join('; '));
  assert.deepEqual(rolesOfConfig(result.config), rolesOfConfig(ds.config));
  // The reference mapping builds one trace with one root; so must the inferred one.
  assert.equal(result.quality?.traces, 1);
  assert.equal(result.quality?.rootsPerTrace, 1);
  assert.deepEqual(
    { ...outcomeOf(ds.logs, result.config), starts: [] },
    { ...outcomeOf(ds.logs, ds.config), starts: [] },
  );
  assert.deepEqual(result.warnings, [], 'a transaction is not a repetition: no offer');
});

test('one transaction: a normal reason, a confidence that is not "worth checking", and the account as an alternative', () => {
  const choice = infer(oneTransactionDataset().logs).choices.traceIdField;
  assert.equal(choice.source, 'heuristic');
  assert.match(choice.reason, /one value in all of them, so all records form a single trace/);
  assert.doesNotMatch(choice.reason, /repeated/);
  assert.ok(choice.confidence >= 0.6, String(choice.confidence));
  assert.ok(choice.alternatives.every((alternative) => alternative.confidence < choice.confidence));
  assert.ok(choice.alternatives.some((alternative) => alternative.path === 'text.RunAs'));
});

test('one transaction: quality and warnings are those of the mapping that was chosen', () => {
  const ds = oneTransactionDataset();
  const result = infer(ds.logs);
  assert.ok(result.config);
  const assessed = assessMapping(ds.logs, result.config);
  assert.deepEqual(result.quality, assessed.quality);
  assert.deepEqual(result.warnings, assessed.warnings);
});

test('one transaction: a caller account passed as the trace id stays', () => {
  const result = infer(oneTransactionDataset().logs, { fixed: { traceIdField: 'text.RunAs' } });
  assert.equal(result.config?.traceIdField, 'text.RunAs');
  assert.equal(result.choices.traceIdField.source, 'fixed');
});

test('one transaction: a fixed service is kept next to the constant id', () => {
  const result = infer(oneTransactionDataset().logs, { fixed: { serviceNameField: 'text.Service' } });
  assert.equal(result.config?.traceIdField, 'text.GroupKey');
  assert.equal(result.config?.serviceNameField, 'text.Service');
  assert.equal(result.choices.serviceNameField.source, 'fixed');
});

test('one transaction: a constant word (the site name) does not become the trace id', () => {
  const logs = oneTransactionDataset().logs.map((record) => {
    const text = { ...(record.text as Record<string, unknown>) };
    delete text.GroupKey;
    return { ...record, text };
  });
  const result = infer(logs);
  assert.notEqual(result.config?.traceIdField, 'text.SiteName');
  assert.notEqual(result.config?.traceIdField, 'metadata.subsystemName');
});

test('one transaction over 2000 records: the reference mapping, span name included, and no offer', () => {
  // Trials run on the first records whole, not on one trace thinned evenly, so the span name is not
  // judged on spans cut apart.
  for (const records of [2480, 4960]) {
    const ds = bigTransactionDataset(records);
    const result = infer(ds.logs);
    assert.ok(result.config, `${records}: ${result.warnings.join('; ')}`);
    assert.deepEqual(rolesOfConfig(result.config), rolesOfConfig(ds.config), String(records));
    assert.equal(result.quality?.sampled, true);
    assert.ok(!result.warnings.some((text) => text.includes('repetitions')), `${records}: ${result.warnings.join('; ')}`);
  }
});
