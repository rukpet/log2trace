/**
 * Data source: how the element gets a trace.
 *
 * Three ways in: a URL (the sample file of OTel trace data, or raw logs when the transform is
 * configured), a `fetchCallback` the page supplies, and external filters, whose values travel as
 * query parameters or as the callback's argument. Whatever arrives is turned into a span index.
 *
 * No DOM here, and `fetch` can be replaced, so the whole path is tested in Node.
 */

import type { FetchCallback, LogEntry, TransformConfig } from '../core/config.ts';
import type { TraceData } from '../core/otel/trace.ts';
import { buildSpanIndex, type SpanIndex } from '../core/span-index.ts';
import { transformLogs } from '../core/transform.ts';
import { measure } from '../core/instrumentation.ts';
import { isTransformReady, type TraceVisualizerConfig } from './config.ts';
import type { MappingLoader } from './mapping-loader.ts';
import { MappingError, MappingState, missingMappingMessage, needsInference, type MappingApi } from './mapping-state.ts';

export { MappingError, MappingState, needsInference } from './mapping-state.ts';

/** The part of `fetch` the source uses. */
export type FetchLike = (url: string) => Promise<{ readonly ok: boolean; readonly statusText: string; json(): Promise<unknown> }>;

function defaultFetch(url: string): ReturnType<FetchLike> {
  return globalThis.fetch(url);
}

/** Fetch a JSON document. */
export async function fetchJson<T>(url: string, fetchImpl: FetchLike = defaultFetch): Promise<T> {
  const response = await fetchImpl(url);
  if (!response.ok) throw new Error(`Failed to load: ${response.statusText}`);
  return (await response.json()) as T;
}

/** The URL with filter parameters appended; an array value becomes one parameter per item. */
export function urlWithParams(url: string, params: Record<string, string | string[]>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) for (const item of value) search.append(key, item);
    else search.set(key, value);
  }
  const query = search.toString();
  if (query === '') return url;
  const hashIndex = url.indexOf('#');
  const base = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : url.slice(hashIndex);
  const separator = !base.includes('?') ? '?' : (base.endsWith('?') || base.endsWith('&') ? '' : '&');
  return `${base}${separator}${query}${hash}`;
}

/** Options of {@link fetchFiltered}. */
export interface FilteredFetch {
  readonly url: string | undefined;
  readonly params: Record<string, string | string[]>;
  readonly callback: FetchCallback | null;
  readonly fetchImpl?: FetchLike;
}

/**
 * Get data for the external filters: the callback when there is one, else the URL with the
 * parameters. Resolves to `null` when there is nothing to ask.
 */
export async function fetchFiltered(options: FilteredFetch): Promise<TraceData | LogEntry[] | null> {
  if (options.callback !== null) return options.callback(options.url, options.params);
  if (options.url === undefined || options.url === '') return null;
  return fetchJson<TraceData | LogEntry[]>(urlWithParams(options.url, options.params), options.fetchImpl);
}

/**
 * Index a payload: raw logs are transformed first when the transform fields are configured.
 *
 * An array of log records without a complete mapping is either mapped by inference (`autoMapping`;
 * `mapping` remembers the result, so later loads reuse it) or refused with a message that lists the
 * attributes to set. Without `autoMapping` a complete mapping (the four required fields) is used as
 * it is; with it, inference also fills in the roles that are not set and a `mapping-advisor` can
 * still suggest span kinds (see {@link needsInference}), around the fields that are set. Trace data
 * is indexed as it is. No log records give an empty index, with `autoMapping` as with a mapping.
 *
 * Inference is code the element loads on demand, so it is passed in as `api`; it is needed exactly when
 * {@link needsMappingApi} says so (and not otherwise, so a page with a complete mapping never loads it).
 * See {@link indexPayload} for the version that loads it.
 *
 * @throws {MappingError} For logs that have no mapping and none could be inferred, or `autoMapping` is off.
 */
export function payloadToIndex(payload: TraceData | LogEntry[], config: TraceVisualizerConfig, mapping: MappingState = new MappingState(), api?: MappingApi): SpanIndex {
  const isLogs = Array.isArray(payload);
  if (isTransformReady(config) && !(isLogs && needsInference(config))) {
    mapping.clear();
    return indexLogs(payload as LogEntry[], config as TransformConfig);
  }
  if (isLogs) {
    if (config.autoMapping !== true) {
      // Nothing on screen comes from an inferred mapping any more: no stale button or `mapping`.
      mapping.clear();
      throw new MappingError(missingMappingMessage(payload, config, requireApi(api)));
    }
    if (payload.length === 0) {
      // An endpoint or filter with no matching records is an empty result, not a missing mapping.
      mapping.clear();
      return emptyIndex();
    }
    return indexLogs(payload, mapping.resolve(payload, config, requireApi(api)));
  }
  mapping.clear();
  return measure('buildSpanIndex', () => buildSpanIndex(payload));
}

function requireApi(api: MappingApi | undefined): MappingApi {
  if (api === undefined) throw new Error('The mapping code is not loaded: see needsMappingApi');
  return api;
}

/**
 * Whether {@link payloadToIndex} needs the mapping code for this payload: raw logs that have no complete
 * mapping, or still have roles for `autoMapping` to fill in. Without `autoMapping` that is for the
 * attributes the message suggests. Trace data, a complete mapping, and no records with `autoMapping`
 * (an empty result) do not need it.
 */
export function needsMappingApi(payload: TraceData | LogEntry[], config: TraceVisualizerConfig): boolean {
  if (!Array.isArray(payload)) return false;
  if (isTransformReady(config) && !needsInference(config)) return false;
  return !(config.autoMapping === true && payload.length === 0);
}

/**
 * {@link payloadToIndex}, loading the mapping code first when the payload needs it and it is not
 * loaded yet. Without that need (or once loaded) nothing waits, and the work is the same as the
 * synchronous call, only in a promise.
 *
 * `config` is read after the wait, so it is what holds then. `current` is asked after the wait too:
 * when it says no (a newer load started), nothing is indexed and the result is `null`.
 *
 * @throws The error of {@link MappingLoader.load} when the mapping code cannot be loaded, or the errors of {@link payloadToIndex}.
 */
export async function indexPayload(
  payload: TraceData | LogEntry[],
  config: () => TraceVisualizerConfig,
  mapping: MappingState,
  loader: MappingLoader,
  current: () => boolean = () => true,
): Promise<SpanIndex | null> {
  let api = loader.loaded();
  if (api === null && needsMappingApi(payload, config())) {
    api = await loader.load();
    if (!current()) return null;
  }
  return payloadToIndex(payload, config(), mapping, api ?? undefined);
}

/** The index of nothing: no spans, phase `empty` once it is in the store. */
export function emptyIndex(): SpanIndex {
  return buildSpanIndex({ resourceSpans: [] });
}

/** Transform raw logs with a mapping and index the spans. */
export function indexLogs(logs: LogEntry[], config: TransformConfig): SpanIndex {
  const traceData = measure('transformLogs', () => transformLogs(logs, config));
  return measure('buildSpanIndex', () => buildSpanIndex(traceData));
}
