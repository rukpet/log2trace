// The filters of the console are <trace-filter> children of the element, written in the page's
// HTML. This module follows `filter-changed` so the page knows which server-side filters are
// active, and can ask the collector the same question the element does (for auto-refresh).
//   source="external"  asks the collector: the element fetches data-url?param=… (whole traces come back)
//   source="local"     narrows the spans already on screen
// Log fields (msg, lvl, svc.n, ...) are attributes of a span's log EVENTS, so a filter on them
// needs target="log"; for an external filter the target only matters for `options-source="auto"`.
import { buildQueryParams } from '/lib/core.js';

export function trackFilters(viz) {
  let values = {};
  viz.addEventListener('filter-changed', event => { values = event.detail.allFilters ?? {}; });
  return {
    /** The query parameters of the active external filters, built by the library's own function. */
    params() {
      const filters = [...viz.querySelectorAll(':scope > trace-filter[source="external"]')]
        .map(el => ({ field: el.getAttribute('field'), type: el.getAttribute('type') }))
        .filter(({ field }) => values[field] !== undefined)
        .map(config => ({ config, value: values[config.field] }));
      return buildQueryParams(filters);
    },
    /** Whether any server-side filter has a value. */
    active() {
      return Object.keys(this.params()).length > 0;
    },
  };
}
