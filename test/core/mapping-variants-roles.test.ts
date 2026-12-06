/**
 * Independent tests of automatic mapping inference on altered datasets, continued: status fields
 * that are not error codes, partially fixed mappings and empty input (see `mapping-variants.test.ts`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TransformConfig } from '../../src/core/index.ts';
import { ROLES, fintechDataset, flatDataset, logsJsonDataset } from '../support/mapping-reference.ts';
import type { Dataset } from '../support/mapping-reference.ts';
import { assertMapping, errorShare, ambiguousIn, infer } from '../support/mapping-assertions.ts';
import {
  fintechHttpOnly, fintechOkErrorText, flatHttpOnly, logsHttpOnly, renamedVariant, withHttpStatus,
} from '../support/mapping-variants.ts';
import type { Variant } from '../support/mapping-variants.ts';
import { bestellungDataset, ordersDataset } from '../support/mapping-synthetic.ts';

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

