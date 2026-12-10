/**
 * The insights panel and everything behind it as a file of its own: `log2trace-insights.js`.
 *
 * This is the entry of the lazy chunk (`element/insights-loader.ts` imports it with `import()`), so the
 * panel, its CSS, the detectors that find the findings and the AI analysis (`analysis.ts`) are in that file and
 * not in the element's. A page without `insights` never requests it. It must not import from `element/`:
 * the chunk is built on its own and the element loads it, never the other way round.
 *
 * The file carries the CSS of the panel (its manifest is `styles.ts` next to it): {@link createInsightsPanel}
 * adopts it into the element's shadow root before the panel exists, so the panel is styled when it appears.
 */

import virtualCss from 'virtual:component-css';
import { adoptOnce } from '../../kit/styles.ts';
import { buildInsightsPanel, type InsightsPanel } from './panel.ts';
import type { InsightsPanelEvents } from './model.ts';

export { detectInsights } from '../../core/insights/index.ts';
export { createAnalysisSession } from './analysis.ts';
export type { AnalysisAdvisor, AnalysisModel, AnalysisSession } from './analysis.ts';
export type { InsightsPanel } from './panel.ts';
export type { AiPhase, InsightsPanelEvents, InsightsPanelState } from './model.ts';

/**
 * A fresh panel that brings its CSS; what the element calls once this file has loaded.
 *
 * @param events - What the panel tells its owner.
 * @param root - The shadow root (or document) the panel will be inserted in; it adopts the panel's CSS, after its own sheets.
 */
export function createInsightsPanel(events: InsightsPanelEvents, root: Pick<DocumentOrShadowRoot, 'adoptedStyleSheets'>): InsightsPanel {
  adoptOnce(root, virtualCss);
  return buildInsightsPanel(events);
}
