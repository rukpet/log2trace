/**
 * The base of the datasets used to test automatic mapping inference: the compared roles and
 * reference configs, a seeded RNG, record helpers (leaves, rebuilding, renaming), the three demo
 * datasets and the outcome of a mapping (what the transform makes of it).
 *
 * The altered datasets are built on this in `mapping-variants.ts` and `mapping-synthetic.ts`.
 *
 * Not a test itself (the runner only picks up `*.test.ts`).
 */

import { readFileSync } from 'node:fs';
import { transformLogs } from '../../src/core/transform.ts';
import { buildSpanIndex } from '../../src/core/span-index.ts';
import type { LogEntry, TransformConfig } from '../../src/core/config.ts';
import type { TraceData } from '../../src/core/otel/trace.ts';
import { DEMO_CONFIG } from './demo-data.ts';

// Demo JS is loaded by computed URL so the test type-check (which checks JS
// it can see through static imports) does not pull the demo files in.
async function loadDemo<T>(name: string): Promise<T> {
  return await import(new URL(`../../demo/site/${name}`, import.meta.url).href) as T;
}
export const { FINTECH_LOG_CONFIG } = await loadDemo<{ FINTECH_LOG_CONFIG: TransformConfig }>('guide.js');
export const { FLAT_TRANSFORM_CONFIG, generateFlatLogs } = await loadDemo<{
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

export function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

// ---------------------------------------------------------------------------
// Record helpers: leaves, rebuilding, renaming
// ---------------------------------------------------------------------------

export type Rec = Record<string, unknown>;
export type Leaf = readonly [path: string[], value: unknown];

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

/** `demo/site/data/fintech-logs.json`: 61 records, 3 traces, 21 spans. */
export function fintechDataset(): Dataset {
  return {
    name: 'fintech',
    logs: readJson('demo/site/data/fintech-logs.json') as LogEntry[],
    config: plainConfig(FINTECH_LOG_CONFIG as TransformConfig),
  };
}

/** `demo/site/data/legacy-logs.json`: 432 records, a single trace (`text.BTMID` has one value), 94 spans. */
export function logsJsonDataset(): Dataset {
  return {
    name: 'logs.json',
    logs: readJson('demo/site/data/legacy-logs.json') as LogEntry[],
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

