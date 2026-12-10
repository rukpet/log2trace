/**
 * log2trace-ui/insights: findings about one loaded trace, and an analysis of it by a language model.
 *
 * `detectInsights` looks at a `SpanIndex` and reports what a person would want pointed out: where an
 * error started and how far it got, where the time went (the critical path), calls that were retried after
 * failing, and signs that the data itself is incomplete or malformed. Every finding has a stable id, a
 * severity, plain-text title and summary, the span ids it is about, and label/value facts, so a host can
 * list them, jump to the spans, or send them on as JSON. It needs no model.
 *
 * `analyzeTrace` asks a model (an HTTP endpoint with `urlAdvisor`, the model built into Chrome with
 * `chromeAdvisor`, or any function you write) to explain the trace. The model never sees the trace: it gets
 * a brief of a few kilobytes (`buildInsightBrief`: the findings and the spans they are about, with only
 * allow-listed attributes and masked messages), and `AiAnalysis.sent` holds exactly what was sent. It is
 * called only when you call `analyzeTrace`.
 *
 * It is a separate entry so that `log2trace-ui/core` stays as small as it is: showing traces does not
 * cost the detectors. Nothing here touches the DOM or any browser global at import time, so it loads in
 * Node, in a Worker and in a test.
 *
 * ```ts
 * import { buildSpanIndex } from 'log2trace-ui/core';
 * import { analyzeTrace, detectInsights, urlAdvisor } from 'log2trace-ui/insights';
 *
 * const index = buildSpanIndex(traceData);
 * const insights = detectInsights(index);
 * for (const insight of insights) console.log(insight.severity, insight.title, insight.summary);
 *
 * const analysis = await analyzeTrace(index, insights, urlAdvisor('/api/insights-advice'));
 * console.log(analysis.error ?? analysis.summary);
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
export { buildInsightBrief } from './ai/brief.ts';
export { buildAnalysisRequest } from './ai/request.ts';
export { readAnalysis, splitRefs } from './ai/answer.ts';
export { analyzeTrace } from './ai/analyze.ts';
export type {
  AiAnalysis, AiFinding, AnalysisRequest, AnalyzeOptions, BriefData, BriefException, BriefFinding, BriefOptions,
  BriefSpan, BriefTotals, InsightBrief, ReadAnalysis, RefSegment,
} from './ai/types.ts';
export { urlAdvisor, chromeAdvisor } from '../model/advisors.ts';
export type { AdvisorFetch, AdvisorResponse, AdvisorSignal, ModelAdvisor, ModelRequest, UrlAdvisorOptions } from '../model/advisors.ts';
