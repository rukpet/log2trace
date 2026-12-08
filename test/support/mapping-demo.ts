/**
 * The demo datasets as the reference of the mapping inference tests: the hand-written mapping of
 * each, reduced to the seven roles, and a check that an inferred mapping equals it.
 *
 * Not a test itself (the runner only picks up `*.test.ts`).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { LogEntry, TransformConfig } from '../../src/core/index.ts';
import type { MappingResult } from '../../src/core/mapping/index.ts';
import { FINTECH_LOG_CONFIG, FLAT_TRANSFORM_CONFIG, generateFlatLogs as generateFlat } from './mapping-reference.ts';

/** `generateFlatLogs(count)` of the perf harness, typed as log records. */
export function generateFlatLogs(count: number, seed?: number): LogEntry[] {
  return generateFlat(count, seed) as LogEntry[];
}

export function fintechLogs(): LogEntry[] {
  return JSON.parse(readFileSync(new URL('../../demo/site/data/fintech-logs.json', import.meta.url), 'utf8')) as LogEntry[];
}

/** The seven roles of a hand-written config, without span kind rules and the like. */
export function rolesOf(config: Readonly<TransformConfig>): TransformConfig {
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

export const FINTECH_REFERENCE = rolesOf(FINTECH_LOG_CONFIG);
export const FLAT_REFERENCE = rolesOf(FLAT_TRANSFORM_CONFIG);

function list(value: string | string[] | null | undefined): string[] {
  if (value === null || value === undefined) return [];
  return (typeof value === 'string' ? [value] : [...value]).sort();
}

/** The inferred mapping equals the reference on all seven roles (lists compared as sets). */
export function assertMatchesReference(result: MappingResult, reference: TransformConfig): void {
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
