/**
 * What the role scorers want to know about a field: its profile plus a few shape tests on its values
 * (log levels, IP addresses, numbers written as text, free text, identifier shape).
 *
 * Headless: no DOM, no browser globals.
 */

import { LEVEL_WORDS, tokensOf } from './hints.ts';
import type { Column, FieldProfile } from './profile.ts';

/** A field with everything the role scorers want to know about it. */
export interface Info {
  readonly path: string;
  readonly col: Column;
  readonly p: FieldProfile;
  /** Position among the fields, to break ties towards the earlier one. */
  readonly order: number;
  readonly tokens: readonly string[];
  /** The values are log levels (`INFO`, `E`, ...). */
  readonly levelLike: boolean;
  /** The values are IP addresses. */
  readonly ipLike: boolean;
  /** The values are numbers written as text. */
  readonly numericText: boolean;
  /** The values are sentences: long, with spaces, mostly different in every record. */
  readonly freeText: boolean;
  /** 0..1: how much the values look like identifiers (uuid, hex, long number, code with digits). */
  readonly idShape: number;
  /** Distinct values over filled values: 1 means a different value in every record. */
  readonly uniqueRatio: number;
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/;
const IPV6 = /^[0-9a-f:]{6,39}$/i;
const NUMERIC = /^-?\d+(?:\.\d+)?$/;
const HEX = /^[0-9a-f-]+$/i;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_:.-]*$/;

function idShapeOfValue(value: string): number {
  if (value.length < 6 || value.length > 64 || /\s/.test(value) || IPV4.test(value)) return 0;
  if (/^\d+$/.test(value)) return value.length >= 7 ? 0.8 : 0;
  if (value.length >= 8 && HEX.test(value) && /\d/.test(value) && /[a-f-]/i.test(value)) return 1;
  if (TOKEN.test(value) && /\d/.test(value) && /[A-Za-z]/.test(value)) return 0.35;
  return 0;
}

const BASE64_LIKE = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * Whether a value is an opaque identifier rather than a word with a digit: a uuid, hex, a long number
 * (all of which `idShape` scores 0.8 or more) or a base64-like token such as `Xk3Tq9LmZp2VbN7rWc4HdA`
 * (long, digits and both letter cases). `eu-west-1`, `v1.2.3`, `host-01` and `node-3` are not.
 */
export function isOpaqueId(value: string): boolean {
  if (idShapeOfValue(value) >= 0.8) return true;
  return BASE64_LIKE.test(value) && /\d/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value);
}

/** A few distinct values spread across the set, to judge a field by without reading all of them. */
function probeValues(values: ReadonlySet<string>, count: number): string[] {
  const all = [...values];
  if (all.length <= count) return all;
  const picked: string[] = [];
  for (let i = 0; i < count; i++) picked.push(all[Math.floor((i * all.length) / count)]);
  return picked;
}

export function infoOf(col: Column, order: number): Info {
  const p = col.profile;
  const probe = probeValues(col.values, 40);
  let levels = 0;
  let ips = 0;
  let numeric = 0;
  let spaces = 0;
  let length = 0;
  let shape = 0;
  for (const value of probe) {
    if (LEVEL_WORDS.has(value.toLowerCase())) levels++;
    if (IPV4.test(value) || (value.includes(':') && IPV6.test(value))) ips++;
    if (NUMERIC.test(value)) numeric++;
    if (/\s/.test(value)) spaces++;
    length += value.length;
    shape += idShapeOfValue(value);
  }
  const size = Math.max(1, probe.length);
  const uniqueRatio = p.filled === 0 ? 0 : p.distinct / p.filled;
  const averageLength = length / size;
  const idShape = shape / size;
  // Long values that differ in nearly every record are text, unless they look like identifiers (a trace id
  // is unique in a sample of a large input with short traces).
  const freeText = p.type === 'string' && averageLength > 20
    && ((spaces / size >= 0.5 && uniqueRatio > 0.3) || (uniqueRatio > 0.9 && p.filled >= 20 && idShape < 0.5));
  return {
    path: p.path,
    col,
    p,
    order,
    tokens: tokensOf(p.path),
    levelLike: p.type === 'string' && probe.length > 0 && levels / size >= 0.8,
    ipLike: probe.length > 0 && ips / size >= 0.8,
    numericText: p.type === 'string' && probe.length > 0 && numeric / size >= 0.9,
    freeText,
    idShape,
    uniqueRatio,
  };
}

/** An empty column, for a field that the caller named but that does not occur in the sample. */
export function emptyColumn(path: string): Column {
  const profile: FieldProfile = { path, type: 'string', filled: 0, fillRate: 0, distinct: 0, timeShare: 0, examples: [] };
  return { path, raw: [], keys: [], profile, values: new Set() };
}
