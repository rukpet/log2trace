/**
 * What the request builder and the answer checks of the advisor agree on: the mapping roles by kind
 * (list roles, required roles, the order they are checked in), the span kinds a rule may name, the
 * limits on rules and reasons, and helpers for a role's value.
 *
 * Headless: no DOM, no browser globals.
 */

import { SpanKind } from '../otel/trace.ts';
import type { MappingRole } from './types.ts';

/** At most this many span kind rules are asked for and accepted. */
export const MAX_KIND_RULES = 20;
/** A reason is cut at this many characters. */
export const MAX_REASON_LENGTH = 240;

/** The span kinds a rule may name, as the transform understands them. */
export const KINDS: readonly string[] = Object.values(SpanKind).filter((v): v is string => typeof v === 'string' && v !== 'Unspecified');

/** The attribute that sets each role, for messages. */
export const ATTRIBUTE: Record<MappingRole, string> = {
  traceIdField: 'trace-id-field',
  serviceNameField: 'service-name-field',
  spanNameField: 'span-name-field',
  timestampField: 'timestamp-field',
  spanGroupFields: 'span-group-fields',
  parentSpanLookupFields: 'parent-span-lookup-fields',
  statusCodeField: 'status-code-field',
};

export const LIST_ROLES: ReadonlySet<MappingRole> = new Set(['spanGroupFields', 'parentSpanLookupFields']);
export const REQUIRED_ROLES: ReadonlySet<MappingRole> = new Set(['traceIdField', 'serviceNameField', 'spanNameField', 'timestampField']);

/** The order roles are checked in: the ones others depend on first. */
export const CHECK_ORDER: readonly MappingRole[] = [
  'traceIdField', 'serviceNameField', 'timestampField', 'spanNameField', 'spanGroupFields', 'parentSpanLookupFields', 'statusCodeField',
];

export type RoleValue = string | string[] | null;

export function pathsOf(path: string | readonly string[] | null): string[] {
  if (path === null) return [];
  return typeof path === 'string' ? [path] : [...path];
}

export function describeValue(value: RoleValue): string {
  return value === null ? 'no field' : typeof value === 'string' ? `'${value}'` : value.map((path) => `'${path}'`).join(', ');
}

export function sameValue(a: string | string[] | null | undefined, b: RoleValue): boolean {
  if (a === undefined || a === null || b === null) return (a ?? null) === b;
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  return a.length === b.length && a.every((item, i) => item === b[i]);
}
