/**
 * What the insights controller and the element say to each other: the host the controller needs, the code it
 * takes from the panel's file, the panel it drives, and the shape of `analyzeCallback`.
 *
 * Only types: the element, the loader and the tests agree on them without importing the controller.
 */

import type { SpanId, TraceStore } from '../core/index.ts';
import type { AiAnalysis, AnalysisRequest, AnalyzeOptions, DetectOptions, Insight, InsightSeverity, ModelAdvisor } from '../core/insights/index.ts';
import type { SpanIndex } from '../core/span-index.ts';
import type { InsightsPanelEvents, InsightsPanelState } from '../shell/insights/model.ts';
import type { TraceVisualizerConfig } from './config.ts';

/** What `analyzeCallback` is: a function that asks a model for an answer to the analysis request. */
export type AnalyzeCallback = ModelAdvisor<AnalysisRequest>;

/** What the controller needs of the panel. */
export interface InsightsPanelLike {
  update(state: InsightsPanelState): void;
  /** Put the keyboard focus in the panel; `false` when there is nothing to focus. */
  focus(): boolean;
  dispose(): void;
}

/** What the controller takes from the panel's file once it has loaded. */
export interface InsightsApi<P extends InsightsPanelLike = InsightsPanelLike> {
  detectInsights(index: SpanIndex, options?: DetectOptions): readonly Insight[];
  analyzeTrace(index: SpanIndex, insights: readonly Insight[], advisor: AnalyzeCallback, options?: AnalyzeOptions): Promise<AiAnalysis>;
  urlAdvisor(url: string): AnalyzeCallback;
  chromeAdvisor(): AnalyzeCallback;
  createPanel(events: InsightsPanelEvents): P;
}

/** What the controller needs of the element. */
export interface InsightsHost<P extends InsightsPanelLike = InsightsPanelLike> {
  readonly store: TraceStore;
  config(): TraceVisualizerConfig;
  /** The `analyzeCallback` property, or `null`. */
  analyzeCallback(): AnalyzeCallback | null;
  /** Dispatch a bubbling, composed custom event. */
  dispatch(type: string, detail: unknown): void;
  /** The panel was made: put its element in the page (before the stage). It has been given its state already. */
  panelReady(panel: P): void;
  /** The panel was dropped (the feature was turned off, or the element removed). */
  panelGone(panel: P): void;
  /** What the toolbar button shows: the number of findings, the worst severity, and whether there is a button at all. */
  buttonChanged(count: number, severity: InsightSeverity | null, visible: boolean): void;
  /** Bring a span into view in the active view. */
  reveal(spanId: SpanId): void;
  /** Give the keyboard focus back to the active view. */
  focusView(): void;
  /** Runs `run` as a selection made through the API: the page is not told that a span was selected. */
  selecting(run: () => void): void;
  /** The load error changed: the notice that shows it must be updated. */
  statusChanged(): void;
}
