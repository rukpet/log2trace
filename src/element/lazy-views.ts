/**
 * The views that are a file of their own: lanes, flame graph, service graph, sequence and stats.
 *
 * The element registers these in place of the views themselves, so a page that shows only the waterfall
 * (the default) does not download them. Each definition knows its id, label and capabilities from the
 * view's `meta.ts`, so the tab can be drawn at once; its code arrives with {@link ViewDefinition.load}
 * (`log2trace-view-<id>.js`, see the chunk table in `build/chunks.js`), and {@link ViewDefinition.create}
 * works after that. Which views to fetch, and when, is `view-loader.ts`.
 *
 * The dynamic imports below must name the chunk entries by a literal relative path: the build turns each
 * into an import of the chunk's file.
 */

import type { TraceView, ViewDefinition } from '../kit/view.ts';
import * as flame from '../views/flame/meta.ts';
import * as lanes from '../views/lanes/meta.ts';
import * as sequence from '../views/sequence/meta.ts';
import * as service from '../views/service/meta.ts';
import * as stats from '../views/stats/meta.ts';
import { createChunkLoader } from './chunk-loader.ts';

/** What a view's chunk exports (`views/<id>/chunk.ts`). */
interface ViewChunk {
  /** A fresh, unmounted view. */
  createView(): TraceView;
}

/** The part of a view's `meta.ts` that the definition needs. */
type ViewMeta = Pick<ViewDefinition, 'id' | 'label' | 'capabilities'>;

/**
 * A definition whose code is fetched by {@link ViewDefinition.load} from `importChunk`.
 *
 * @param meta - Id, label and capabilities, known without the chunk.
 * @param importChunk - Imports the view's chunk.
 */
function lazyView(meta: ViewMeta, importChunk: () => Promise<ViewChunk>): ViewDefinition {
  const chunk = createChunkLoader(importChunk, `${meta.label} view code`);
  return {
    id: meta.id,
    label: meta.label,
    capabilities: meta.capabilities,
    load: async () => {
      await chunk.load();
    },
    create: () => {
      const loaded = chunk.loaded();
      if (loaded === null) throw new Error(`The ${meta.id} view is not loaded yet; await load() first`);
      return loaded.createView();
    },
  };
}

/** The lanes view. */
export const lanesLazy = lazyView(lanes, () => import('../views/lanes/chunk.ts'));
/** The flame graph. */
export const flameLazy = lazyView(flame, () => import('../views/flame/chunk.ts'));
/** The service graph. */
export const serviceLazy = lazyView(service, () => import('../views/service/chunk.ts'));
/** The sequence diagram. */
export const sequenceLazy = lazyView(sequence, () => import('../views/sequence/chunk.ts'));
/** The statistics table. */
export const statsLazy = lazyView(stats, () => import('../views/stats/chunk.ts'));
