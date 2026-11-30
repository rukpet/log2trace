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
import { MappingError, MappingState, missingMappingMessage } from './mapping-state.ts';

export { MappingError, MappingState } from './mapping-state.ts';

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
  return query === '' ? url : `${url}?${query}`;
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
 * attributes to set. A complete mapping never infers, and trace data is indexed as it is.
 *
 * @throws {MappingError} For logs that have no mapping and none could be inferred, or `autoMapping` is off.
 */
export function payloadToIndex(payload: TraceData | LogEntry[], config: TraceVisualizerConfig, mapping: MappingState = new MappingState()): SpanIndex {
  if (isTransformReady(config)) {
    mapping.clear();
    return indexLogs(payload as LogEntry[], config as TransformConfig);
  }
  if (Array.isArray(payload)) {
    if (config.autoMapping !== true) {
      // Nothing on screen comes from an inferred mapping any more: no stale button or `mapping`.
      mapping.clear();
      throw new MappingError(missingMappingMessage(payload, config));
    }
    return indexLogs(payload, mapping.resolve(payload, config));
  }
  mapping.clear();
  return measure('buildSpanIndex', () => buildSpanIndex(payload));
}

/** Transform raw logs with a mapping and index the spans. */
export function indexLogs(logs: LogEntry[], config: TransformConfig): SpanIndex {
  const traceData = measure('transformLogs', () => transformLogs(logs, config));
  return measure('buildSpanIndex', () => buildSpanIndex(traceData));
}
