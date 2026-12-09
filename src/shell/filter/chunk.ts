/**
 * The filter bar as a file of its own: `log2trace-filters.js`.
 *
 * This is the entry of the lazy chunk (`element/trace-visualizer.ts` imports it with `import()`), so
 * everything the bar reaches, its CSS included, is in that file and not in the element's. A page without
 * `<trace-filter>` or `filterConfigs` never requests it. It must not import from `element/`: the chunk is
 * built on its own and the element loads it, never the other way round.
 *
 * The file carries the CSS of the bar (its manifest is `styles.ts` next to it): {@link createFilterBar}
 * adopts it into the element's shadow root before the bar exists, so the bar is styled when it appears.
 */

import virtualCss from 'virtual:component-css';
import { adoptOnce } from '../../kit/styles.ts';
import { FilterBar, type FilterBarHandlers } from './filter-bar.ts';

/**
 * A fresh filter bar that brings its CSS; what the element calls once this file has loaded.
 *
 * @param handlers - What the bar tells its owner.
 * @param root - The shadow root (or document) the bar will be inserted in; it adopts the bar's CSS, after its own sheets.
 */
export function createFilterBar(handlers: FilterBarHandlers, root: Pick<DocumentOrShadowRoot, 'adoptedStyleSheets'>): FilterBar {
  adoptOnce(root, virtualCss);
  return new FilterBar(handlers);
}
