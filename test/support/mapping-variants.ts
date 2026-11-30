/**
 * Builders for altered datasets used to test automatic mapping inference.
 *
 * Every builder is a pure, deterministic function (a small seeded RNG where randomness is
 * needed). A dataset is a list of raw log records plus its reference mapping; a variant is the
 * same data changed in a way that keeps the reference mapping valid (keys renamed, constants
 * added, time written as epoch numbers, ...), so the expected answer is known without running
 * any inference.
 *
 * Not a test itself (the runner only picks up `*.test.ts`).
 */

import { readFileSync } from 'node:fs';
import { transformLogs, getField, tryParseTimestampNano } from '../../src/core/transform.ts';
import { buildSpanIndex } from '../../src/core/span-index.ts';
import type { FieldValue, LogEntry, TransformConfig } from '../../src/core/config.ts';
import type { TraceData } from '../../src/core/otel/trace.ts';
import { DEMO_CONFIG } from './demo-data.ts';

// Demo JS is loaded by computed URL so the test type-check (which checks JS
// it can see through static imports) does not pull the demo files in.
async function loadDemo<T>(name: string): Promise<T> {
  return await import(new URL(`../../demo/${name}`, import.meta.url).href) as T;
}
const { FINTECH_LOG_CONFIG } = await loadDemo<{ FINTECH_LOG_CONFIG: TransformConfig }>('guide.js');
const { FLAT_TRANSFORM_CONFIG, generateFlatLogs } = await loadDemo<{
  FLAT_TRANSFORM_CONFIG: TransformConfig;
  generateFlatLogs: (count: number, seed?: number) => object[];
}>('perf-gen.js');

// ---------------------------------------------------------------------------
// Roles and reference configs
// ---------------------------------------------------------------------------

/** The seven roles the inference is compared on (a local copy: this file must not depend on the implementation). */
export type Role =
  | 'traceIdField' | 'serviceNameField' | 'spanNameField' | 'timestampField'
  | 'spanGroupFields' | 'parentSpanLookupFields' | 'statusCodeField';

export const ROLES: readonly Role[] = [
  'traceIdField', 'serviceNameField', 'spanNameField', 'timestampField',
  'spanGroupFields', 'parentSpanLookupFields', 'statusCodeField',
];

/** Paths of one role as a sorted list (so comparison is by set), or `null` when the role is absent. */
export type RolePaths = string[] | null;

export function normalizePaths(value: string | readonly string[] | null | undefined): RolePaths {
  if (value == null) return null;
  const list = typeof value === 'string' ? [value] : [...value];
  return list.length === 0 ? null : list.sort();
}

/** The seven compared roles of a config; group and lookup fields are sorted, an absent role is `null`. */
export function rolesOfConfig(config: TransformConfig | null | undefined): Record<Role, RolePaths> {
  const get = (role: Role): RolePaths => normalizePaths(config?.[role]);
  return Object.fromEntries(ROLES.map(role => [role, get(role)])) as Record<Role, RolePaths>;
}

/** A reference config without `spanKindRules` (kind is not part of the comparison). */
function plainConfig(source: TransformConfig): TransformConfig {
  const copy: Record<string, unknown> = { ...structuredClone(source) };
  delete copy.spanKindRules;
  return copy as unknown as TransformConfig;
}

/** Apply `fn` to every path of a config (a copy; other keys are kept). */
export function mapConfigPaths(config: TransformConfig, fn: (path: string) => string): TransformConfig {
  const out: TransformConfig = {
    ...config,
    traceIdField: fn(config.traceIdField),
    spanNameField: fn(config.spanNameField),
    serviceNameField: fn(config.serviceNameField),
    timestampField: fn(config.timestampField),
  };
  const many = (value: string | string[] | undefined): string | string[] | undefined =>
    value === undefined ? undefined : typeof value === 'string' ? fn(value) : value.map(fn);
  if (config.spanGroupFields !== undefined) out.spanGroupFields = many(config.spanGroupFields);
  if (config.parentSpanLookupFields !== undefined) out.parentSpanLookupFields = many(config.parentSpanLookupFields);
  if (config.statusCodeField !== undefined) out.statusCodeField = fn(config.statusCodeField);
  return out;
}

/** A copy of `config` without the given keys. */
export function omitFromConfig(config: TransformConfig, ...keys: (keyof TransformConfig)[]): TransformConfig {
  const copy: Record<string, unknown> = { ...structuredClone(config) };
  for (const key of keys) delete copy[key];
  return copy as unknown as TransformConfig;
}

// ---------------------------------------------------------------------------
// Seeded RNG
// ---------------------------------------------------------------------------

/** mulberry32: a small deterministic generator returning floats in [0, 1). */
export function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

// ---------------------------------------------------------------------------
// Record helpers: leaves, rebuilding, renaming
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;
type Leaf = readonly [path: string[], value: unknown];

function isPlainObject(value: unknown): value is Rec {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Every leaf of a record as (key path, value); arrays, nulls and empty objects are leaves. */
export function leavesOf(rec: Rec, prefix: string[] = []): Leaf[] {
  const out: Leaf[] = [];
  for (const [key, value] of Object.entries(rec)) {
    const path = [...prefix, key];
    if (isPlainObject(value) && Object.keys(value).length > 0) out.push(...leavesOf(value, path));
    else out.push([path, value]);
  }
  return out;
}

/** The inverse of {@link leavesOf}: nest the leaves again, in the given order. Throws when two leaves collide. */
export function rebuildRecord(leaves: readonly Leaf[]): Rec {
  const root: Rec = {};
  for (const [path, value] of leaves) {
    let node = root;
    for (let i = 0; i < path.length - 1; i++) {
      const next = node[path[i]];
      if (next === undefined) {
        const created: Rec = {};
        node[path[i]] = created;
        node = created;
      } else if (isPlainObject(next)) {
        node = next;
      } else {
        throw new Error(`path conflict at ${path.slice(0, i + 1).join('.')}`);
      }
    }
    const last = path[path.length - 1];
    if (last in node) throw new Error(`duplicate path ${path.join('.')}`);
    node[last] = value;
  }
  return root;
}

/** Rename every leaf of `rec`; `rename` maps a dotted path to a new dotted path (no key of `rec` contains a dot). */
export function renameFields(rec: Rec, rename: (path: string) => string): Rec {
  return rebuildRecord(leavesOf(rec).map(([path, value]) => [rename(path.join('.')).split('.'), value] as Leaf));
}

/** A copy of `rec` with the leaves in a seeded random order (nested objects keep their keys, in a new order). */
export function shuffleKeys(rec: Rec, rng: () => number): Rec {
  const leaves = leavesOf(rec);
  for (let i = leaves.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [leaves[i], leaves[j]] = [leaves[j], leaves[i]];
  }
  return rebuildRecord(leaves);
}

/** A copy of `rec` without keys whose value is `null`. */
export function dropNulls(rec: Rec): Rec {
  return rebuildRecord(leavesOf(rec).filter(([, value]) => value !== null));
}

/** A copy of `rec` without the leaves at the given dotted paths. */
export function dropFields(rec: Rec, paths: readonly string[]): Rec {
  return rebuildRecord(leavesOf(rec).filter(([path]) => !paths.includes(path.join('.'))));
}

/** A copy of `rec` where the leaf at `path` is replaced by `fn(value)`. */
export function mapField(rec: Rec, path: string, fn: (value: unknown) => unknown): Rec {
  return rebuildRecord(leavesOf(rec).map(([p, value]) => [p, p.join('.') === path ? fn(value) : value] as Leaf));
}

/** Every leaf as a top-level key with a dotted name: `{"a": {"b": 1}}` becomes `{"a.b": 1}`. */
export function flattenAll(rec: Rec): Rec {
  return Object.fromEntries(leavesOf(rec).map(([path, value]) => [path.join('.'), value]));
}

/** Flatten only the top-level objects whose position (in key order) satisfies `pick`; the others stay nested. */
export function flattenSelected(rec: Rec, pickIndex: (index: number) => boolean): Rec {
  const out: Rec = {};
  Object.entries(rec).forEach(([key, value], index) => {
    if (isPlainObject(value) && pickIndex(index)) Object.assign(out, flattenAll({ [key]: value }));
    else out[key] = value;
  });
  return out;
}

/** Keep the top-level objects but write their insides with dotted keys: `{"a": {"b": {"c": 1}}}` becomes `{"a": {"b.c": 1}}`. */
export function flattenInner(rec: Rec): Rec {
  const out: Rec = {};
  for (const [key, value] of Object.entries(rec)) out[key] = isPlainObject(value) ? flattenAll(value) : value;
  return out;
}

// ---------------------------------------------------------------------------
// Reference datasets
// ---------------------------------------------------------------------------

export interface Dataset {
  name: string;
  logs: LogEntry[];
  /** The mapping a person would write, without `spanKindRules`. */
  config: TransformConfig;
}

function readJson(relative: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8'));
}

/** `demo/data/fintech-logs.json`: 61 records, 3 traces, 21 spans. */
export function fintechDataset(): Dataset {
  return {
    name: 'fintech',
    logs: readJson('demo/data/fintech-logs.json') as LogEntry[],
    config: plainConfig(FINTECH_LOG_CONFIG as TransformConfig),
  };
}

/** `demo/logs.json`: 432 records, a single trace (`text.BTMID` has one value), 94 spans. */
export function logsJsonDataset(): Dataset {
  return {
    name: 'logs.json',
    logs: readJson('demo/logs.json') as LogEntry[],
    config: plainConfig(DEMO_CONFIG),
  };
}

/** `generateFlatLogs(count)` with the perf-harness mapping (`errorCode` is the status field, not `statusCode`). */
export function flatDataset(count = 2000): Dataset {
  return {
    name: 'flat',
    logs: generateFlatLogs(count) as LogEntry[],
    config: plainConfig(FLAT_TRANSFORM_CONFIG as TransformConfig),
  };
}

// ---------------------------------------------------------------------------
// Outcome of a mapping: what the transform makes of it
// ---------------------------------------------------------------------------

export interface Outcome {
  spans: number;
  traces: number;
  roots: number;
  /** Spans whose status is Error. */
  errors: number;
  /** Start time (ns, decimal string) of every span, sorted. */
  starts: string[];
}

export function outcomeOfTrace(trace: TraceData): Outcome {
  const index = buildSpanIndex(trace);
  const traces = new Set<string>();
  const starts: bigint[] = [];
  let errors = 0;
  for (const resource of trace.resourceSpans) {
    for (const scope of resource.scopeSpans) {
      for (const span of scope.spans) {
        traces.add(span.traceId);
        starts.push(BigInt(span.startTimeUnixNano));
        if (span.status?.code === 2) errors++;
      }
    }
  }
  starts.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { spans: index.size, traces: traces.size, roots: index.roots.length, errors, starts: starts.map(String) };
}

/** Run the plain transform with `config` over `logs` and summarise the trace. */
export function outcomeOf(logs: LogEntry[], config: TransformConfig): Outcome {
  return outcomeOfTrace(transformLogs(logs, config));
}

/** Start time (ns) of each span by span id; ids depend only on trace and group values, so they match across variants of one dataset. */
export function startsBySpanId(trace: TraceData): Map<string, string> {
  const out = new Map<string, string>();
  for (const resource of trace.resourceSpans) {
    for (const scope of resource.scopeSpans) {
      for (const span of scope.spans) out.set(span.spanId, span.startTimeUnixNano);
    }
  }
  return out;
}

/** Whether a value counts as an error code for the transform: not null, 0, '0', '' or false. */
export function isErrorValue(value: unknown): boolean {
  return value != null && value !== 0 && value !== '0' && value !== '' && value !== false;
}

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

// ---------------------------------------------------------------------------
// Synthetic datasets with another vocabulary: an order-processing system
// ---------------------------------------------------------------------------

interface FlowStep {
  app: string;
  step: string;
  /** The calling app; roots have none. */
  from: string | undefined;
  /** Start and end of the span in ms after the trace start. */
  start: number;
  end: number;
}

/**
 * One order: nine spans, one root, children nested inside their parent's time range. `validate`
 * is a step name used by two apps, and `cart-svc` has two steps, so neither the app nor the step
 * alone identifies a span.
 */
const ORDER_FLOW: readonly FlowStep[] = [
  { app: 'storefront', step: 'place_order', from: undefined, start: 0, end: 1000 },
  { app: 'cart-svc', step: 'apply_coupon', from: 'storefront', start: 20, end: 45 },
  { app: 'cart-svc', step: 'reserve_items', from: 'storefront', start: 60, end: 300 },
  { app: 'pricing', step: 'quote', from: 'cart-svc', start: 80, end: 140 },
  { app: 'inventory', step: 'validate', from: 'cart-svc', start: 160, end: 280 },
  { app: 'payments', step: 'authorize', from: 'storefront', start: 330, end: 700 },
  { app: 'fraud-check', step: 'validate', from: 'payments', start: 350, end: 520 },
  { app: 'shipping', step: 'create_label', from: 'storefront', start: 730, end: 900 },
  { app: 'notifier', step: 'send_receipt', from: 'shipping', start: 800, end: 880 },
];

const TENANTS = ['acme', 'globex', 'initech', 'umbrella'] as const;
const HOSTS = ['node-01', 'node-02', 'node-03', 'node-04', 'node-05', 'node-06'] as const;
const BASE_MS = Date.parse('2026-03-14T09:00:00.000Z');

/** One log record before it is put into a dataset-specific shape. */
interface FlowRecord {
  trace: string;
  tenant: string;
  host: string;
  app: string;
  step: string;
  from: string | undefined;
  ms: number;
  err: number;
  level: 'info' | 'debug' | 'warn' | 'error';
  message: string;
  /** Running record number, unique in the file. */
  seq: number;
}

/**
 * The logical records of `traceCount` orders, interleaved in time like a real log file. Some orders
 * skip the fraud check, some fail at payment (error 4021) or at stock validation (5003). Each span has
 * two to four records, the first at the span start and the last at its end.
 */
function flowRecords(traceCount: number, seed: number): FlowRecord[] {
  const rng = makeRng(seed);
  const records: Omit<FlowRecord, 'seq'>[] = [];
  for (let i = 0; i < traceCount; i++) {
    const trace = `ord-${Math.floor(rng() * 0xffff).toString(16).padStart(4, '0')}-${String(i).padStart(4, '0')}`;
    const tenant = TENANTS[i % TENANTS.length];
    const t0 = i * 400 + Math.floor(rng() * 100);
    const scale = 0.8 + rng() * 0.5;
    const skipFraud = rng() < 0.15;
    const failPayment = rng() < 0.2;
    const failStock = rng() < 0.1;
    for (const step of ORDER_FLOW) {
      if (skipFraud && step.app === 'fraud-check') continue;
      const count = 2 + Math.floor(rng() * 3);
      const times = [step.start, step.end];
      for (let k = 2; k < count; k++) times.push(step.start + Math.floor(rng() * (step.end - step.start)));
      times.sort((a, b) => a - b);
      const failure = (failPayment && step.app === 'payments') ? 4021 : (failStock && step.app === 'inventory') ? 5003 : 0;
      times.forEach((t, k) => {
        const isLast = k === times.length - 1;
        const err = isLast ? failure : 0;
        records.push({
          trace,
          tenant,
          host: pick(rng, HOSTS),
          app: step.app,
          step: step.step,
          from: step.from,
          ms: BASE_MS + t0 + Math.round(t * scale),
          err,
          level: err ? 'error' : pick(rng, ['info', 'info', 'debug', 'warn'] as const),
          message: `${step.app} ${step.step} phase ${k + 1}/${times.length} ref ${Math.floor(rng() * 1e6)}`,
        });
      });
    }
  }
  // Stable sort by time, then number: the order a log file would have.
  return records
    .map((record, index) => ({ record, index }))
    .sort((a, b) => a.record.ms - b.record.ms || a.index - b.index)
    .map(({ record }, seq) => ({ ...record, seq: seq + 1 }));
}

/**
 * Synthetic dataset A: nested `ctx.correlationId`, `app`, `step`, `at` (ISO text), `err` (0 or a code),
 * `from` (the calling app; the key is absent on root records), plus decoys: `ctx.tenant` (4 values, constant
 * per trace), `ctx.host` (random), `reply` (HTTP status, never 0), `result` (OK or FAIL text), `lvl`, free-text `msg`.
 * Reference mapping: trace `ctx.correlationId`, service `app`, name `step`, time `at`, group `[app, step]`,
 * parent lookup `[from]` (its values are a subset of the `app` values), status `err`.
 */
export function ordersDataset(traceCount = 40, seed = 7): Dataset {
  const logs = flowRecords(traceCount, seed).map(r => ({
    ctx: { correlationId: r.trace, tenant: r.tenant, host: r.host },
    app: r.app,
    step: r.step,
    ...(r.from ? { from: r.from } : {}),
    at: new Date(r.ms).toISOString(),
    err: r.err,
    reply: r.err === 4021 ? 402 : r.err === 5003 ? 409 : 200,
    result: r.err ? 'FAIL' : 'OK',
    lvl: r.level,
    msg: r.message,
  }));
  return {
    name: 'orders',
    logs,
    config: {
      traceIdField: 'ctx.correlationId',
      spanGroupFields: ['app', 'step'],
      spanNameField: 'step',
      serviceNameField: 'app',
      timestampField: 'at',
      statusCodeField: 'err',
      parentSpanLookupFields: ['from'],
    },
  };
}

/** The orders dataset with `from` written as `value` (instead of absent) on the root records. */
export function ordersWithRootCaller(ds: Dataset, value: unknown): Variant {
  return {
    logs: ds.logs.map(rec => ('from' in rec ? rec : { ...rec, from: value })),
    config: ds.config,
  };
}

const GERMAN_APPS: Record<string, string> = {
  'storefront': 'webshop',
  'cart-svc': 'warenkorb',
  'pricing': 'preise',
  'inventory': 'lager',
  'payments': 'zahlung',
  'fraud-check': 'betrugspruefung',
  'shipping': 'versand',
  'notifier': 'benachrichtigung',
};

const GERMAN_STEPS: Record<string, string> = {
  place_order: 'bestellung_aufgeben',
  apply_coupon: 'gutschein_anwenden',
  reserve_items: 'artikel_reservieren',
  quote: 'preis_berechnen',
  validate: 'pruefen',
  authorize: 'freigeben',
  create_label: 'etikett_erstellen',
  send_receipt: 'beleg_senden',
};

const GERMAN_LEVELS = { info: 'hinweis', debug: 'hinweis', warn: 'warnung', error: 'kritisch' } as const;

/**
 * Synthetic dataset B, the same orders in other words and another shape: German names, flat records
 * with a dotted key `ctx.korrelation`, time `zeit` as epoch milliseconds (a number), error `fehler` as
 * "" or a text code like "E-4021", the caller `aufrufer` as "" on roots, and a running record number `lfdnr`
 * (small integers 1..N, a counter and not a time).
 * Reference mapping: trace `ctx.korrelation`, service `dienst`, name `schritt`, time `zeit`,
 * group `[dienst, schritt]`, parent lookup `[aufrufer]`, status `fehler`.
 */
export function bestellungDataset(traceCount = 40, seed = 11): Dataset {
  const logs = flowRecords(traceCount, seed).map(r => ({
    'ctx.korrelation': r.trace,
    mandant: r.tenant,
    host: r.host,
    dienst: GERMAN_APPS[r.app],
    schritt: GERMAN_STEPS[r.step],
    aufrufer: r.from ? GERMAN_APPS[r.from] : '',
    zeit: r.ms,
    fehler: r.err ? `E-${r.err}` : '',
    stufe: GERMAN_LEVELS[r.level],
    meldung: r.message,
    lfdnr: r.seq,
    umgebung: 'produktion',
  }));
  return {
    name: 'bestellung',
    logs,
    config: {
      traceIdField: 'ctx.korrelation',
      spanGroupFields: ['dienst', 'schritt'],
      spanNameField: 'schritt',
      serviceNameField: 'dienst',
      timestampField: 'zeit',
      statusCodeField: 'fehler',
      parentSpanLookupFields: ['aufrufer'],
    },
  };
}
