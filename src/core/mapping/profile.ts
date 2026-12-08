/**
 * Field profile: what the values of each field in a set of log records look like.
 *
 * The profile is the evidence mapping inference works from: for every leaf path (a nested
 * path such as `service.name`, or a key that itself contains dots) the share of records
 * that have a value, its type, how many distinct values it takes, whether the values parse
 * as time and how finely, plus the "subset" relations between fields (every value of
 * `caller` also occurs among the values of `service.name`).
 *
 * It is computed over a deterministic sample, so a million records cost the same as
 * two thousand.
 *
 * Headless: no DOM, no browser globals.
 */

import { tryParseTimestampNano } from '../transform.ts';

/** How many records a profile looks at by default. */
export const DEFAULT_SAMPLE_SIZE = 2000;

/** Records nest deeper than this are not walked; wider than this many distinct paths are not followed. */
const MAX_DEPTH = 8;
const MAX_FIELDS = 400;

/** A field is categorical (a candidate for subset relations) up to this many distinct values. */
const CATEGORICAL_MAX = 500;

/** At most this many subset relations are listed per field (the fields whose values all occur in it). */
const MAX_SUBSETS_PER_FIELD = 64;

/** The kind of value a field holds. `mixed` is more than one kind; `array` is a list (never a mapping candidate). */
export type FieldType = 'string' | 'integer' | 'number' | 'boolean' | 'mixed' | 'array';

/** How a time field is written. */
export type TimeFormat = 'iso' | 'dmy' | 'rfc' | 'epoch-s' | 'epoch-ms' | 'epoch-us' | 'epoch-ns';

/** The finest step in which the values of a time field differ. */
export type TimeResolution = 'day' | 'second' | 'millisecond' | 'microsecond' | 'nanosecond';

/** Facts about one field over the sampled records. */
export interface FieldProfile {
  /** Path of the field, as used in a mapping (`text.Action`, or `service.name` for a key with a dot). */
  readonly path: string;
  /** Kind of value the field holds. */
  readonly type: FieldType;
  /** Sampled records that have a value other than null or an empty string. */
  readonly filled: number;
  /** Share of the sampled records that have a value: `filled / records`, 0..1. */
  readonly fillRate: number;
  /** Number of distinct values among the filled ones. */
  readonly distinct: number;
  /** Share of the filled values that read as a point in time, 0..1. */
  readonly timeShare: number;
  /** How the values that read as time are written; set when `timeShare` is above zero. */
  readonly timeFormat?: TimeFormat;
  /** Finest step the time values differ in; set when `timeShare` is above zero. */
  readonly timeResolution?: TimeResolution;
  /** Up to three distinct values, in order of appearance. */
  readonly examples: readonly string[];
}

/** `sub` only takes values that `of` also takes. Equal value sets give the relation in both directions. */
export interface SubsetRelation {
  /** Path of the field whose values are all contained in the other one. */
  readonly sub: string;
  /** Path of the field that contains them. */
  readonly of: string;
}

/** The result of {@link profileLogs}. */
export interface LogProfile {
  /** Number of records in the input. */
  readonly records: number;
  /** Number of records the profile was computed on (all of them for small inputs). */
  readonly sampled: number;
  /** Every leaf path found, in order of first appearance. */
  readonly fields: readonly FieldProfile[];
  /** Subset relations between categorical string fields. */
  readonly subsets: readonly SubsetRelation[];
}

/** The values of one field over the sampled records, kept for the inference passes. */
export interface Column {
  readonly path: string;
  /** Value per sampled record; `undefined` when the record has none (null counts as none). */
  readonly raw: (string | number | boolean | undefined)[];
  /** The value as text per sampled record; `undefined` for none or an empty string. */
  readonly keys: (string | undefined)[];
  /** The facts about this field. */
  readonly profile: FieldProfile;
  /** The distinct filled values. */
  readonly values: ReadonlySet<string>;
}

/** What inference works from: the public profile plus the sampled records and their columns. */
export interface ProfileData {
  readonly profile: LogProfile;
  readonly columns: ReadonlyMap<string, Column>;
}

// ---------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------

/** A small deterministic integer hash (no `Math.random`, so the same input gives the same sample). */
function mix(i: number): number {
  let x = (i + 0x9e3779b9) | 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return (x ^ (x >>> 16)) >>> 0;
}

/**
 * Indices of a deterministic sample spread across `total` records: the input is cut into
 * `size` equal buckets and one record is taken from each at a hashed offset. That covers the
 * whole input, and unlike a fixed stride it cannot line up with a period in the data.
 */
export function sampleIndices(total: number, size: number): number[] {
  if (total <= size) return Array.from({ length: total }, (_, i) => i);
  const picked: number[] = new Array(size);
  for (let i = 0; i < size; i++) {
    const lo = Math.floor((i * total) / size);
    const hi = Math.floor(((i + 1) * total) / size);
    picked[i] = lo + (mix(i) % (hi - lo));
  }
  return picked;
}

// ---------------------------------------------------------------------------
// Leaves
// ---------------------------------------------------------------------------

type Leaf = string | number | boolean | undefined;

/** Walk a record and call `visit` for every leaf: path, value (arrays are one leaf, `null` is none). */
function walk(value: object, prefix: string, depth: number, visit: (path: string, leaf: Leaf, isArray: boolean) => void): void {
  for (const key of Object.keys(value)) {
    const child = (value as Record<string, unknown>)[key];
    const path = prefix === '' ? key : `${prefix}.${key}`;
    if (child === null || child === undefined) {
      visit(path, undefined, false);
    } else if (Array.isArray(child)) {
      visit(path, child.length === 0 ? '' : String(child), true);
    } else if (typeof child === 'object') {
      if (depth < MAX_DEPTH) walk(child, path, depth + 1, visit);
    } else if (typeof child === 'string' || typeof child === 'number' || typeof child === 'boolean') {
      visit(path, child, false);
    } else {
      visit(path, String(child), false);
    }
  }
}

// ---------------------------------------------------------------------------
// Time detection
// ---------------------------------------------------------------------------

const ISO_SHAPE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/;
const DMY_SHAPE = /^\d{1,2}\/\d{1,2}\/\d{4}\s+\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\s*(?:AM|PM)?$/i;
const RFC_SHAPE = /^[A-Za-z]{3},? \d{1,2} [A-Za-z]{3} \d{4} \d{2}:\d{2}/;
const DIGITS = /^\d{1,19}$/;

interface TimeReading {
  readonly format: TimeFormat;
  readonly resolution: TimeResolution;
}

const EPOCH_FORMATS: readonly [number, TimeFormat, TimeResolution][] = [
  [1e17, 'epoch-ns', 'nanosecond'],
  [1e14, 'epoch-us', 'microsecond'],
  [1e11, 'epoch-ms', 'millisecond'],
  [1e9, 'epoch-s', 'second'],
];

function readEpoch(n: number): TimeReading | undefined {
  for (const [from, format, resolution] of EPOCH_FORMATS) {
    if (n >= from) return { format, resolution };
  }
  return undefined;
}

/** Digits after the decimal point of an ISO or DMY time (`.34023` is 5). */
function fractionDigits(text: string): number {
  const match = /[.,](\d+)(?:\D|$)/.exec(text.slice(10));
  return match ? match[1].length : 0;
}

const FRACTION_RESOLUTIONS: readonly TimeResolution[] = ['second', 'millisecond', 'millisecond', 'millisecond', 'microsecond', 'microsecond', 'microsecond', 'nanosecond', 'nanosecond', 'nanosecond'];

/**
 * Whether a value is a recognisable point in time, and how it is written. Numbers must lie in
 * an epoch range (a count or an id is not a time), and text must have the shape of a date
 * before it is parsed, because `Date.parse` accepts far too much.
 */
export function readTime(value: Leaf): TimeReading | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return undefined;
    return readEpoch(value);
  }
  if (typeof value !== 'string' || value.length < 8 || value.length > 40) return undefined;
  if (DIGITS.test(value)) return readEpoch(Number(value));
  let format: TimeFormat;
  if (ISO_SHAPE.test(value)) format = 'iso';
  else if (DMY_SHAPE.test(value)) format = 'dmy';
  else if (RFC_SHAPE.test(value)) format = 'rfc';
  else return undefined;
  if (tryParseTimestampNano(value) === undefined) return undefined;
  const dateOnly = format === 'iso' && value.length === 10;
  const fraction = format === 'iso' || format === 'dmy' ? Math.min(fractionDigits(value), 9) : 0;
  return { format, resolution: dateOnly ? 'day' : FRACTION_RESOLUTIONS[fraction] };
}

const RESOLUTION_ORDER: readonly TimeResolution[] = ['day', 'second', 'millisecond', 'microsecond', 'nanosecond'];

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

/** How many filled values are read to decide whether a field holds time. */
const TIME_PROBE = 25;

function describeColumn(path: string, raw: Leaf[], arrays: boolean, records: number): Column {
  const keys: (string | undefined)[] = new Array(raw.length);
  const values = new Set<string>();
  const examples: string[] = [];
  let filled = 0;
  let strings = 0;
  let integers = 0;
  let numbers = 0;
  let booleans = 0;
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (v === undefined || v === '') continue;
    filled++;
    const key = typeof v === 'string' ? v : String(v);
    keys[i] = key;
    if (!values.has(key)) {
      values.add(key);
      if (examples.length < 3) examples.push(key);
    }
    if (typeof v === 'string') strings++;
    else if (typeof v === 'boolean') booleans++;
    else if (Number.isInteger(v)) integers++;
    else numbers++;
  }

  let type: FieldType;
  if (arrays) type = 'array';
  else if (filled === 0 || strings === filled) type = 'string';
  else if (integers === filled) type = 'integer';
  else if (booleans === filled) type = 'boolean';
  else if (integers + numbers === filled) type = 'number';
  else type = 'mixed';

  // Time: probe the first filled values; read all of them only when most of the probe parses.
  let timeShare = 0;
  let timeFormat: TimeFormat | undefined;
  let timeResolution: TimeResolution | undefined;
  if (filled > 0 && !arrays && type !== 'boolean') {
    const formats = new Map<TimeFormat, number>();
    let finest = -1;
    let read = 0;
    let parsed = 0;
    let probed = 0;
    let probeHits = 0;
    for (let i = 0; i < raw.length; i++) {
      if (keys[i] === undefined) continue;
      if (probed === TIME_PROBE && probeHits * 2 < probed) break;
      const reading = readTime(raw[i]);
      if (probed < TIME_PROBE) { probed++; if (reading) probeHits++; }
      read++;
      if (reading) {
        parsed++;
        formats.set(reading.format, (formats.get(reading.format) ?? 0) + 1);
        const rank = RESOLUTION_ORDER.indexOf(reading.resolution);
        if (rank > finest) finest = rank;
      }
    }
    timeShare = read === 0 ? 0 : parsed / read;
    if (parsed > 0) {
      let top = 0;
      for (const [format, count] of formats) {
        if (count > top) { top = count; timeFormat = format; }
      }
      timeResolution = RESOLUTION_ORDER[finest];
    }
  }

  const profile: FieldProfile = {
    path,
    type,
    filled,
    fillRate: records === 0 ? 0 : filled / records,
    distinct: values.size,
    timeShare,
    ...(timeFormat ? { timeFormat, timeResolution } : {}),
    examples,
  };
  return { path, raw, keys, profile, values };
}

/** Whether a field takes few enough distinct values for subset relations to mean something. */
function isCategorical(profile: FieldProfile): boolean {
  return profile.type === 'string'
    && profile.distinct >= 2
    && profile.distinct <= CATEGORICAL_MAX
    && (profile.filled < 10 || profile.distinct <= profile.filled * 0.6);
}

function isSubset(small: ReadonlySet<string>, big: ReadonlySet<string>): boolean {
  if (small.size > big.size) return false;
  for (const value of small) if (!big.has(value)) return false;
  return true;
}

/**
 * Profile the records, keeping the sampled columns for the inference passes. This is what
 * {@link profileLogs} wraps.
 *
 * @internal
 */
export function profileData(logs: readonly object[], sampleSize: number = DEFAULT_SAMPLE_SIZE): ProfileData {
  const picked = sampleIndices(logs.length, Math.max(1, Math.floor(sampleSize)));
  const n = picked.length;
  const raws = new Map<string, Leaf[]>();
  const arrayPaths = new Set<string>();

  for (let row = 0; row < n; row++) {
    const record = logs[picked[row]];
    if (record === null || typeof record !== 'object') continue;
    walk(record, '', 0, (path, leaf, isArray) => {
      let column = raws.get(path);
      if (column === undefined) {
        if (raws.size >= MAX_FIELDS) return;
        column = new Array<Leaf>(n).fill(undefined);
        raws.set(path, column);
      }
      column[row] = leaf;
      if (isArray) arrayPaths.add(path);
    });
  }

  const columns = new Map<string, Column>();
  for (const [path, raw] of raws) columns.set(path, describeColumn(path, raw, arrayPaths.has(path), n));

  const categorical = [...columns.values()].filter((c) => isCategorical(c.profile));
  // Wide records with many fields over the same few values would relate every field to every other;
  // keep the first few per field, in field order, so the profile stays small.
  const subsets: SubsetRelation[] = [];
  for (const b of categorical) {
    let kept = 0;
    for (const a of categorical) {
      if (kept === MAX_SUBSETS_PER_FIELD) break;
      if (a !== b && isSubset(a.values, b.values)) { subsets.push({ sub: a.path, of: b.path }); kept++; }
    }
  }

  const profile: LogProfile = {
    records: logs.length,
    sampled: n,
    fields: [...columns.values()].map((c) => c.profile),
    subsets,
  };
  return { profile, columns };
}

/**
 * Describe the fields of a set of log records.
 *
 * Looks at a deterministic sample of up to `sampleSize` records (2000 by default), spread
 * across the whole input, so the cost does not grow with the size of the log. For each leaf
 * path it reports the fill rate, type, number of distinct values and how the values parse as
 * time; it also lists which categorical fields are subsets of others. Mapping inference
 * ({@link inferTransformConfig}) is built on this, and a language model advisor can be given
 * the same facts.
 *
 * @param logs - The log records.
 * @param options - `sampleSize`: how many records to look at.
 * @returns The profile; empty (`fields: []`) for empty input.
 */
export function profileLogs(logs: readonly object[], options: { sampleSize?: number } = {}): LogProfile {
  return profileData(logs, options.sampleSize).profile;
}
