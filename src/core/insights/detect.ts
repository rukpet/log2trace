/**
 * detectInsights: run the detectors on a trace and rank what they found.
 *
 * The findings are deterministic (the same data gives the same findings with the same ids, in the same
 * order), computed from the span table with typed-array loops, and do not read anything but the index.
 * `createInsightsSelector` wraps the same computation as a store selector.
 *
 * Headless: no DOM, no browser globals.
 */

import { defineSelector, type Selector } from '../selectors.ts';
import type { SpanIndex } from '../span-index.ts';
import { Slice } from '../state.ts';
import { computeCriticalPath, criticalPathInsight } from './critical-path.ts';
import { detectErrors } from './detect-errors.ts';
import { detectDataQuality } from './detect-quality.ts';
import { detectRetries } from './detect-retries.ts';
import { INSIGHT_DETECTORS, type DetectOptions, type Insight, type InsightSeverity } from './types.ts';

const SEVERITY_RANK: Readonly<Record<InsightSeverity, number>> = { error: 0, warning: 1, info: 2 };

/**
 * Compute the findings for a trace, most important first: by severity (errors, then warnings, then
 * info), then by `impactMs` (larger first, missing counts as 0), then by id.
 *
 * @param index - The loaded trace; an empty index gives no findings.
 * @param options - Which detectors to run, and the source span count for the duplicate-id check.
 * @returns The ranked findings.
 */
export function detectInsights(index: SpanIndex, options: DetectOptions = {}): readonly Insight[] {
  if (index.size === 0) return [];
  const chosen = new Set(options.detectors ?? INSIGHT_DETECTORS);
  const found: Insight[] = [];
  if (chosen.has('errors')) found.push(...detectErrors(index));
  if (chosen.has('critical-path')) {
    const finding = criticalPathInsight(index, computeCriticalPath(index));
    if (finding) found.push(finding);
  }
  if (chosen.has('retries')) found.push(...detectRetries(index));
  if (chosen.has('data-quality')) found.push(...detectDataQuality(index, options));
  return found.sort(compareInsights);
}

function compareInsights(a: Insight, b: Insight): number {
  return SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
    || (b.impactMs ?? 0) - (a.impactMs ?? 0)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** The index each result of the selector was computed for, so a store's cache can tell whether it is still current. */
const computedFor = new WeakMap<readonly Insight[], SpanIndex>();

/**
 * A selector with the findings of the loaded trace, recomputed only when a different index is loaded.
 *
 * @param options - Passed to {@link detectInsights}; fixed for the life of the selector.
 */
export function createInsightsSelector(options: DetectOptions = {}): Selector<readonly Insight[]> {
  return defineSelector('core.insights', Slice.Data, (state, previous) => {
    const { index } = state.data;
    if (previous !== undefined && computedFor.get(previous) === index) return previous;
    const result = [...detectInsights(index, options)];
    computedFor.set(result, index);
    return result;
  });
}
