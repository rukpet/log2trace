/**
 * log2trace-ui/insights: findings about one loaded trace, computed without a model.
 *
 * `detectInsights` looks at a `SpanIndex` and reports what a person would want pointed out: where an
 * error started and how far it got, where the time went (the critical path), calls that were retried after
 * failing, and signs that the data itself is incomplete or malformed. Every finding has a stable id, a
 * severity, plain-text title and summary, the span ids it is about, and label/value facts, so a host can
 * list them, jump to the spans, or send them on as JSON. It is a separate entry so that
 * `log2trace-ui/core` stays as small as it is: showing traces does not cost the detectors. Nothing here
 * touches the DOM or any browser global, so it loads in Node, in a Worker and in a test.
 *
 * ```ts
 * import { buildSpanIndex } from 'log2trace-ui/core';
 * import { detectInsights } from 'log2trace-ui/insights';
 *
 * for (const insight of detectInsights(buildSpanIndex(traceData))) {
 *   console.log(insight.severity, insight.title, insight.summary);
 * }
 * ```
 *
 * The package root re-exports only the types of this entry.
 *
 * @module log2trace-ui/insights
 */

export { INSIGHT_DETECTORS } from './types.ts';
export type {
  Insight, InsightSeverity, InsightKind, InsightDetector, DetectOptions, CriticalPath, CriticalPathSegment,
} from './types.ts';
export { computeCriticalPath } from './critical-path.ts';
export { createInsightsSelector, detectInsights } from './detect.ts';
