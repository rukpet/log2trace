/**
 * The settings of the insights controller, read from the element: which detectors run (the `insights` list)
 * and which model is asked (`analyzeCallback`, else `insights-advisor`). Plain functions, so the controller
 * stays about the state and the order of things.
 */

import type { InsightDetector } from '../core/insights/index.ts';
import type { TraceVisualizerConfig } from './config.ts';
import type { AnalyzeCallback } from './insights-host.ts';

/**
 * The detectors by name, as `detectInsights` knows them (`INSIGHT_DETECTORS`; that constant is in the insights
 * file, which the element does not carry — a test checks the two lists agree).
 */
export const DETECTOR_NAMES: readonly InsightDetector[] = ['errors', 'critical-path', 'retries', 'data-quality'];

/**
 * A reader of the `insights` list: the detectors it names, all of them (`undefined`) when the list is just
 * present, empty, or names no detector at all (`insights="error"` must not report a clean trace). It warns about
 * names that are not detectors, once for each list.
 */
export function createDetectorReader(): (list: TraceVisualizerConfig['insights']) => readonly InsightDetector[] | undefined {
  let warnedAbout = '';
  return (list) => {
    if (!Array.isArray(list) || list.length === 0) return undefined;
    const known = list.filter((name): name is InsightDetector => (DETECTOR_NAMES as readonly string[]).includes(name));
    const unknown = list.filter((name) => !(DETECTOR_NAMES as readonly string[]).includes(name)).join('", "');
    if (unknown !== '' && unknown !== warnedAbout) {
      warnedAbout = unknown;
      console.warn(`<trace-visualizer>: insights names no detector "${unknown}" (known: ${DETECTOR_NAMES.join(', ')})`);
    }
    return known.length > 0 ? known : undefined;
  };
}

/** The model that is asked: the callback, else the text of `insights-advisor`; `null` for none. */
export function advisorSettingOf(callback: AnalyzeCallback | null, config: TraceVisualizerConfig): AnalyzeCallback | string | null {
  if (callback !== null) return callback;
  const text = config.insightsAdvisor?.trim();
  return text === undefined || text === '' ? null : text;
}
