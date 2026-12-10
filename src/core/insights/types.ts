/**
 * The vocabulary of insights: findings computed from one loaded trace, and the options that
 * choose which detectors run.
 *
 * The string unions (not enums) are deliberate: these values appear in host-facing JSON.
 *
 * Headless: no DOM, no browser globals.
 */

import type { InfoRow } from '../describe.ts';
import type { SpanId } from '../span-set.ts';
import type { TimeWindow } from '../state.ts';

/** How much a finding matters: `error` is a failure that reached the entry point, `info` is a summary or a handled problem. */
export type InsightSeverity = 'error' | 'warning' | 'info';

/** What a finding is about. */
export type InsightKind = 'error-source' | 'critical-path' | 'retry' | 'data-quality';

/** Detector names, as the future `insights` attribute lists them. */
export type InsightDetector = 'errors' | 'critical-path' | 'retries' | 'data-quality';

/** Every detector, in the order `detectInsights` runs them. */
export const INSIGHT_DETECTORS: readonly InsightDetector[] = Object.freeze(['errors', 'critical-path', 'retries', 'data-quality']);

/** One finding about a trace. */
export interface Insight {
  /** Stable across recomputation on the same data, e.g. `retry:inc-att-1-c`. */
  readonly id: string;
  /** What the finding is about. */
  readonly kind: InsightKind;
  /** How much it matters. */
  readonly severity: InsightSeverity;
  /** Short plain-text title. */
  readonly title: string;
  /** One or two sentences with the figures. Plain text; span names in backticks. */
  readonly summary: string;
  /** Span ids the finding is about (at most 500; the facts carry the full count). */
  readonly spans: readonly SpanId[];
  /** The span to reveal first; `null` when the finding is about the trace as a whole (e.g. duplicate ids). */
  readonly primary: SpanId | null;
  /** Time range of the finding, ms after the trace origin (same meaning as `TimeWindow` in the store). */
  readonly window?: TimeWindow;
  /** How many milliseconds the finding is about (used for ranking). */
  readonly impactMs?: number;
  /** Label/value rows with the details. */
  readonly facts: readonly InfoRow[];
}

/** Options of `detectInsights`. */
export interface DetectOptions {
  /** Detectors to run; all of {@link INSIGHT_DETECTORS} when omitted. Unknown names are ignored. */
  readonly detectors?: readonly InsightDetector[];
  /**
   * Number of spans in the source data before the index merged repeated span ids. Defaults to
   * `index.sourceSize`, which `buildSpanIndex` sets, so it is only needed for an index made some other way
   * or to override what the index says. When larger than `index.size`, data quality reports duplicate ids.
   */
  readonly sourceSpanCount?: number;
}

/** One stretch of the critical path: time that one span (or the wait before it) accounts for. */
export interface CriticalPathSegment {
  /** Row in `index.table` of the span the time belongs to. */
  readonly row: number;
  /** Span id of that row. */
  readonly spanId: SpanId;
  /** Start of the stretch, ms after the origin. */
  readonly from: number;
  /** End of the stretch, ms after the origin; greater than `from`. */
  readonly to: number;
  /** True for time spent waiting between a Producer's end and its Consumer's start ("queue wait"); `row` is then the consumer. */
  readonly wait: boolean;
}

/** The chain of spans that decided the total duration of a trace. */
export interface CriticalPath {
  /** Row of the root the path was computed for; -1 for an empty trace. */
  readonly root: number;
  /** Segments in ascending time order; they do not overlap and their lengths sum to the root's duration. */
  readonly segments: readonly CriticalPathSegment[];
  /** Root duration in ms (end clamped to start when negative). */
  readonly totalMs: number;
}
