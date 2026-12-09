/**
 * Where the element gets its filter bar: from the file `log2trace-filters.js`, loaded when a page has
 * filters (the controller asks, see `filter-controller.ts`). A page without `<trace-filter>` or
 * `filterConfigs` never requests it. The filter model and the rules that use it are in the element
 * itself, so filtering works while the bar is on its way.
 *
 * The dynamic import must name the chunk's entry by a literal relative path: the build turns it into an
 * import of the chunk's file (see `build/chunks.js`).
 */

import type { FilterBar } from '../shell/filter/filter-bar.ts';
import { createChunkLoader } from './chunk-loader.ts';
import type { FilterBarEvents } from './filter-controller.ts';

/** The element's loader: shared by all elements, so the file is requested once per page. */
const filterBarChunk = createChunkLoader(() => import('../shell/filter/chunk.ts'), 'filter bar code');

/**
 * The function a {@link FilterController} takes to load its bar.
 *
 * @param root - The shadow root the bar will sit in; the chunk adopts the bar's CSS into it.
 */
export function filterBarLoader(root: ShadowRoot): () => Promise<(events: FilterBarEvents) => FilterBar> {
  return async () => {
    const { createFilterBar } = await filterBarChunk.load();
    return (events) => createFilterBar(events, root);
  };
}
