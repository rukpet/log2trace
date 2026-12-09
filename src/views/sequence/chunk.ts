/**
 * The sequence view as a file of its own: `log2trace-view-sequence.js`.
 *
 * This is the entry of the lazy chunk (`element/lazy-views.ts` imports it with `import()`), so everything
 * the view reaches is in that file and not in the element's. It must not import from `element/`: the
 * chunk is built on its own and the element loads it, never the other way round.
 *
 * The file carries the CSS of the view too (its manifest is `styles.ts` next to it): the view adopts it
 * into the element's shadow root when it mounts, after the element's own sheet.
 */

import virtualCss from 'virtual:component-css';
import { withStyles } from '../../kit/styles.ts';
import type { TraceView } from '../../kit/view.ts';
import { SequenceView } from './view.ts';

/** A fresh, unmounted sequence view that brings its CSS; what the element's lazy definition calls once this file has loaded. */
export function createView(): TraceView {
  return withStyles(new SequenceView(), virtualCss);
}
