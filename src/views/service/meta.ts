/**
 * What the element needs to know about the service view before its code is there: its id, its tab label and
 * what it asks of the toolbar. The single source: the view's own definition (`view.ts`) and the element's
 * lazy one (`element/lazy-views.ts`) both read it, so the tab can be drawn while the view's file is
 * still on its way. Keep this file free of imports that bring code (types are fine).
 */

import type { ViewDefinition } from '../../kit/view.ts';

/** Registry id, as `<trace-view type>` and the `view` attribute name it. */
export const id = 'service';

/** Default tab label. */
export const label = 'Service graph';

/** What the view asks of the toolbar. */
export const capabilities: ViewDefinition['capabilities'] = { legend: false };
