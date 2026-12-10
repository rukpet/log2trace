/**
 * The settings of the insights controller, read from the element: which detectors run (the `insights` list)
 * and which model is asked (`analyzeCallback`, else `insights-advisor`). Plain functions, so the controller
 * stays about the state and the order of things.
 */

import type { AiAnalysis, InsightDetector } from '../core/insights/index.ts';
import type { TraceVisualizerConfig } from './config.ts';
import type { AnalyzeCallback, InsightsApi, InsightsPanelLike } from './insights-host.ts';

/**
 * The detectors by name, as `detectInsights` knows them (`INSIGHT_DETECTORS`; that constant is in the insights
 * file, which the element does not carry — a test checks the two lists agree).
 */
export const DETECTOR_NAMES: readonly InsightDetector[] = ['errors', 'critical-path', 'retries', 'data-quality'];

/** At most this many spans of a finding have their ancestors expanded when it is chosen. */
export const MAX_EXPANDED = 50;

/** The analysis to keep when the analysis itself rejected (only a chunk that breaks its contract does). */
export function failedAnalysis(error: unknown): AiAnalysis {
  return { summary: '', findings: [], sent: null, refs: new Map(), error: error instanceof Error ? error.message : String(error) };
}

/**
 * The detectors an `insights` list names, and the names in it that are none. All detectors (`undefined`) when
 * the list is just present, empty, or names no detector at all: `insights="error"` must not report a clean trace.
 */
export function detectorsOf(list: TraceVisualizerConfig['insights']): { detectors: readonly InsightDetector[] | undefined; unknown: readonly string[] } {
  if (!Array.isArray(list) || list.length === 0) return { detectors: undefined, unknown: [] };
  const known = list.filter((name): name is InsightDetector => (DETECTOR_NAMES as readonly string[]).includes(name));
  const unknown = list.filter((name) => !(DETECTOR_NAMES as readonly string[]).includes(name));
  return { detectors: known.length > 0 ? known : undefined, unknown };
}

/** The model that is asked: the callback, else the text of `insights-advisor`; `null` for none. */
export function advisorSettingOf(callback: AnalyzeCallback | null, config: TraceVisualizerConfig): AnalyzeCallback | string | null {
  if (callback !== null) return callback;
  const text = config.insightsAdvisor?.trim();
  return text === undefined || text === '' ? null : text;
}

/** The model as a function (`chrome` is the model built into Chrome, any other text a URL); `null` when there is none or the code that makes it has not arrived. */
export function advisorOf(setting: AnalyzeCallback | string | null, api: Pick<InsightsApi<InsightsPanelLike>, 'chromeAdvisor' | 'urlAdvisor'> | null): AnalyzeCallback | null {
  if (setting === null || typeof setting === 'function') return setting;
  return api === null ? null : setting === 'chrome' ? api.chromeAdvisor() : api.urlAdvisor(setting);
}
