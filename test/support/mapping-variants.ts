/**
 * Variants of a dataset for testing automatic mapping inference: the same data changed in a way that
 * keeps the reference mapping valid (keys renamed, constants added, time written as epoch numbers,
 * one trace per file, dotted keys, status fields that are not error codes), so the expected answer is
 * known without running any inference.
 *
 * Not a test itself (the runner only picks up `*.test.ts`).
 */

import { getField, tryParseTimestampNano } from '../../src/core/transform.ts';
import type { FieldValue, LogEntry, TransformConfig } from '../../src/core/config.ts';
import {
  dropFields, dropNulls, flattenAll, flattenInner, flattenSelected, isErrorValue, leavesOf, makeRng, mapConfigPaths, mapField,
  omitFromConfig, rebuildRecord, renameFields, shuffleKeys, type Dataset, type Leaf,
} from './mapping-reference.ts';

// ---------------------------------------------------------------------------
// Variant 1: renamed keys, shuffled key order
// ---------------------------------------------------------------------------

const FINTECH_RENAMES: Record<string, string> = {
  'trace.id': 'correlation.ref',
  'service.name': 'origin.unit',
  'service.region': 'origin.zone',
  'operation': 'activity',
  'caller': 'invoked_by',
  'component': 'layer',
  'ts': 'recorded_at',
  'severity': 'grade',
  'http.status': 'reply.figure',
  'code': 'fault',
  'payload.message': 'note.body',
  'payload.cardNetwork': 'note.brand',
  'payload.step': 'note.seq',
};

const LOGS_RENAMES: Record<string, string> = {
  'text.BTMID': 'ref.chain',
  'text.Application': 'ref.unit',
  'text.Action': 'ref.act',
  'text.CreateDate': 'when.created',
  'text.Code': 'ref.rc',
  'text.InitiatingApplication': 'ref.origin',
  'text.@timestamp': 'when.shipped',
  'metadata.timestamp': 'when.collected',
};

const FLAT_RENAMES: Record<string, string> = {
  traceId: 'session_key',
  service: 'unit',
  action: 'activity',
  timestamp: 'happened',
  level: 'grade',
  message: 'note',
  requestId: 'ticket',
  duration: 'took',
  statusCode: 'reply',
  errorCode: 'fault',
};

function snake(segment: string): string {
  return segment.replace(/^@/, 'at_').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/** Neutral names for logs.json: the mapped fields by hand, every other field moved under `aux` in snake case. */
function renameLogsPath(path: string): string {
  const explicit = LOGS_RENAMES[path];
  if (explicit) return explicit;
  const [head, ...rest] = path.split('.');
  return [head === 'text' ? 'aux' : 'aux.meta', ...rest.map(snake)].join('.');
}

/** The key renaming used for a reference dataset by `name` (neutral but meaningful words, no hint of the old names). */
export function renamerFor(name: string): (path: string) => string {
  switch (name) {
    case 'fintech': return path => FINTECH_RENAMES[path] ?? failRename(name, path);
    case 'logs.json': return renameLogsPath;
    case 'flat': return path => FLAT_RENAMES[path] ?? failRename(name, path);
    default: throw new Error(`no renaming for dataset ${name}`);
  }
}

function failRename(dataset: string, path: string): never {
  throw new Error(`renaming of ${dataset} has no entry for ${path}`);
}

export interface Variant {
  logs: LogEntry[];
  /** The reference mapping that is valid for `logs`. */
  config: TransformConfig;
}

/** Variant 1: every field renamed, keys of each record in a different seeded order. */
export function renamedVariant(ds: Dataset, seed = 1, options: { dropNulls?: boolean } = {}): Variant {
  const rename = renamerFor(ds.name);
  const rng = makeRng(seed);
  const logs = ds.logs.map(rec => {
    const renamed = shuffleKeys(renameFields(rec, rename), rng);
    return options.dropNulls ? dropNulls(renamed) : renamed;
  });
  return { logs, config: mapConfigPaths(ds.config, rename) };
}

// ---------------------------------------------------------------------------
// Variant 2: decoy constants
// ---------------------------------------------------------------------------

/** Paths of the constants {@link decoyVariant} adds to every record. */
export const DECOY_PATHS = ['env', 'build.version', 'build.deployedAt', 'datacenter', 'exitCode', 'requestId', 'sessionId'] as const;

/**
 * Variant 2: fields with the same value on every record: an environment, a version, a deploy time,
 * a zero exit code, and a constant `requestId` and `sessionId`. Each replaces a field of the same
 * name if the dataset has one (flat has a per-trace `requestId`; it becomes constant).
 */
export function decoyVariant(ds: Dataset): Variant {
  const logs = ds.logs.map(rec => ({
    ...rec,
    env: 'prod',
    build: { version: '1.2.3', deployedAt: '2026-11-01T00:00:00Z' },
    datacenter: 'dc-7',
    exitCode: 0,
    requestId: 'req-000000',
    sessionId: 'sess-0001',
  }));
  return { logs, config: ds.config };
}

// ---------------------------------------------------------------------------
// Variant 3: time as epoch numbers
// ---------------------------------------------------------------------------

export type EpochUnit = 'ms' | 'us' | 'ns';

const UNIT_FACTOR: Record<EpochUnit, bigint> = { ms: 1n, us: 1_000n, ns: 1_000_000n };

/**
 * The time `iso` (anything the transform parses as time, cut to whole milliseconds) as epoch in
 * `unit`, a number or a decimal string. Nanosecond numbers are
 * rounded to doubles (about 256 ns apart); nanosecond strings are exact.
 */
export function epochValue(iso: unknown, unit: EpochUnit, as: 'number' | 'string'): number | string {
  // The transform's own parse, so that text without a zone (read as UTC) gives the same instant.
  const nano = tryParseTimestampNano(iso as FieldValue);
  if (nano === undefined) throw new Error(`not a time: ${String(iso)}`);
  const scaled = (nano / 1_000_000n) * UNIT_FACTOR[unit];
  return as === 'string' ? scaled.toString() : Number(scaled);
}

/** Variant 3: the timestamp field of the reference config written as epoch numbers (or digit strings) in `unit`. */
export function epochVariant(ds: Dataset, unit: EpochUnit, as: 'number' | 'string'): Variant {
  const field = ds.config.timestampField;
  const logs = ds.logs.map(rec => mapField(rec, field, value => epochValue(value, unit, as)));
  return { logs, config: ds.config };
}

// ---------------------------------------------------------------------------
// Variant 4: one trace per file
// ---------------------------------------------------------------------------

/** The distinct trace id values of a dataset, in order of first appearance. */
export function traceValues(ds: Dataset): string[] {
  return [...new Set(ds.logs.map(rec => String(getField(rec, ds.config.traceIdField))))];
}

/** Variant 4: only the records of one trace. */
export function singleTraceVariant(ds: Dataset, traceValue: string): Variant {
  return {
    logs: ds.logs.filter(rec => String(getField(rec, ds.config.traceIdField)) === traceValue),
    config: ds.config,
  };
}

// ---------------------------------------------------------------------------
// Variant 5: keys with a dot in the name
// ---------------------------------------------------------------------------

/** Variant 5a: every nested field becomes a top-level key with a dotted name (`{"trace.id": x}`). */
export function dottedKeysVariant(ds: Dataset): Variant {
  return { logs: ds.logs.map(flattenAll), config: ds.config };
}

/** Variant 5b: every other top-level object (the even or the odd ones, by `parity`) is flattened, the rest stay nested. */
export function mixedDottedVariant(ds: Dataset, parity: 0 | 1 = 0): Variant {
  return { logs: ds.logs.map(rec => flattenSelected(rec, index => index % 2 === parity)), config: ds.config };
}

/** Variant 5c: the top-level objects stay but their insides use dotted keys (`{"text": {"headers.content_type": x}}`). */
export function innerDottedVariant(ds: Dataset): Variant {
  return { logs: ds.logs.map(flattenInner), config: ds.config };
}

// ---------------------------------------------------------------------------
// Variant 6: status fields that are not error codes
// ---------------------------------------------------------------------------

/** Fintech without its error-code field `code`: only the HTTP status `http.status` (200 or a 5xx) is left. */
export function fintechHttpOnly(ds: Dataset): Variant {
  return {
    logs: ds.logs.map(rec => dropFields(rec, ['code'])),
    config: omitFromConfig(ds.config, 'statusCodeField'),
  };
}

/** Fintech without `code`, and `http.status` replaced by the text `outcome`: "OK", or "ERROR" for a 5xx. */
export function fintechOkErrorText(ds: Dataset): Variant {
  const logs = ds.logs.map(rec => {
    const leaves = leavesOf(dropFields(rec, ['code'])).map(([path, value]) =>
      path.join('.') === 'http.status' ? [['outcome'], Number(value) >= 500 ? 'ERROR' : 'OK'] as Leaf : [path, value] as Leaf);
    return rebuildRecord(leaves);
  });
  return { logs, config: omitFromConfig(ds.config, 'statusCodeField') };
}

/** Flat without `errorCode`: `statusCode` (200 or 500) and the text `level` (INFO or ERROR) are left. */
export function flatHttpOnly(ds: Dataset): Variant {
  return {
    logs: ds.logs.map(rec => dropFields(rec, ['errorCode'])),
    config: omitFromConfig(ds.config, 'statusCodeField'),
  };
}

/** Add a top-level `http_status` (500 where the error field is an error, else 200) next to the existing error field. */
export function withHttpStatus(ds: Dataset): Variant {
  const errorField = ds.config.statusCodeField;
  if (!errorField) throw new Error('dataset has no status field');
  return {
    logs: ds.logs.map(rec => ({ ...rec, http_status: isErrorValue(getField(rec, errorField)) ? 500 : 200 })),
    config: ds.config,
  };
}

/** logs.json with every field that looks like an error indicator removed (`Code`, exception fields, `ExternalErrorCode`) and an `http_status` added. */
export function logsHttpOnly(ds: Dataset): Variant {
  const errorField = ds.config.statusCodeField;
  if (!errorField) throw new Error('dataset has no status field');
  const dropped = ['text.Code', 'text.ExceptionStackTraceHash', 'text.log_obj.Exception', 'text.ExternalErrorCode'];
  return {
    logs: ds.logs.map(rec => ({
      ...dropFields(rec, dropped),
      http_status: isErrorValue(getField(rec, errorField)) ? 500 : 200,
    })),
    config: omitFromConfig(ds.config, 'statusCodeField'),
  };
}

