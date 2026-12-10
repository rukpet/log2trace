/**
 * Where the element gets the insights panel and the code behind it: from the file `log2trace-insights.js`,
 * loaded when a page sets `insights` (the controller asks, see `insights-controller.ts`). A page without
 * `insights` never requests it. The button, the controller and the attributes are in the element itself.
 *
 * The dynamic import must name the chunk's entry by a literal relative path: the build turns it into an
 * import of the chunk's file (see `build/chunks.js`).
 */

import type { InsightsPanel } from '../shell/insights/panel.ts';
import type { InsightsPanelEvents } from '../shell/insights/model.ts';
import { createChunkLoader } from './chunk-loader.ts';
import type { InsightsApi } from './insights-host.ts';

/** The element's loader: shared by all elements, so the file is requested once per page. */
const insightsChunk = createChunkLoader(() => import('../shell/insights/chunk.ts'), 'insights code');

/**
 * The function an {@link InsightsController} takes to load the insights code.
 *
 * @param root - The shadow root the panel will sit in; the chunk adopts the panel's CSS into it.
 */
export function insightsLoader(root: ShadowRoot): () => Promise<InsightsApi<InsightsPanel>> {
  return async () => {
    const chunk = await insightsChunk.load();
    return {
      detectInsights: chunk.detectInsights,
      analyzeTrace: chunk.analyzeTrace,
      urlAdvisor: chunk.urlAdvisor,
      chromeAdvisor: chunk.chromeAdvisor,
      createPanel: (events: InsightsPanelEvents) => chunk.createInsightsPanel(events, root),
    };
  };
}
