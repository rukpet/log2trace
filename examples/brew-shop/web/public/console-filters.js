// The filter bar of the console, as <trace-filter> children of the element.
//   source="external"  asks the collector: the element fetches data-url?param=… (whole traces come back)
//   source="local"     narrows the spans already on screen
// Log fields (msg, lvl, svc.n, ...) are attributes of a span's log EVENTS, so a filter on them
// needs target="log"; for an external filter the target only matters for `options-source="auto"`.
import { buildQueryParams } from '/lib/core.js';

const LEVELS = JSON.stringify([{ value: '30', label: 'info' }, { value: '40', label: 'warn' }, { value: '50', label: 'error' }]);
const RETURN_CODES = JSON.stringify([{ value: '0', label: '0 (ok)' }, { value: '4', label: '4 (mismatches)' }]);

const search = { field: '*', label: 'Search', type: 'text', source: 'local', width: '190', debounce: '250', placeholder: 'any field, any log line' };
const errorsOnly = { field: 'hasError', label: 'Errors only', type: 'checkbox', source: 'external' };

/** The filters of each dataset, in the order they appear. */
export const FILTER_SPECS = {
  orders: [
    { field: '@t', label: 'Time range', type: 'datetime-range', source: 'external', width: '300' },
    { field: 'svc.n', label: 'Services', type: 'multiselect', source: 'external', target: 'log', 'options-source': 'auto', width: '170', placeholder: 'All services' },
    errorsOnly,
    { field: 'order.id', label: 'Order id', type: 'text', source: 'external', target: 'log', width: '130', placeholder: 'A-XXXX-0001' },
    search,
    { field: 'msg', label: 'Message', type: 'text', source: 'local', target: 'log', width: '160', debounce: '250', placeholder: 'e.g. charging' },
    { field: 'lvl', label: 'Level', type: 'dropdown', source: 'local', target: 'log', options: LEVELS, placeholder: 'Any level' },
  ],
  // No time range here: see the note about dd/mm/yyyy in console-data.js.
  settlement: [
    { field: 'unit', label: 'Unit', type: 'multiselect', source: 'external', target: 'log', 'options-source': 'auto', width: '170', placeholder: 'All units' },
    errorsOnly,
    { field: 'run', label: 'Run', type: 'text', source: 'external', target: 'log', width: '170', placeholder: 'SETL-…' },
    search,
    { field: 'rc', label: 'Return code', type: 'dropdown', source: 'local', target: 'log', options: RETURN_CODES, placeholder: 'Any' },
  ],
};

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

/**
 * Replace the filters of the element with those of a dataset. They are removed first and added
 * after a tick: the element keeps the value of a field that stays across a change, so a
 * one-step swap would carry old values over to the new dataset.
 */
export async function applyFilters(viz, datasetId) {
  for (const el of viz.querySelectorAll(':scope > trace-filter')) el.remove();
  await tick();
  for (const spec of FILTER_SPECS[datasetId]) {
    const el = document.createElement('trace-filter');
    for (const [name, value] of Object.entries(spec)) el.setAttribute(name, value);
    viz.append(el);
  }
  await tick();
}

/**
 * Follows `filter-changed` so the page knows which server-side filters are active, and can ask
 * the collector the same question the element does (for Follow live and a change of mapping).
 */
export function trackFilters(viz) {
  let values = {};
  viz.addEventListener('filter-changed', event => { values = event.detail.allFilters ?? {}; });
  return {
    reset() { values = {}; },
    /** The query parameters of the active external filters, built by the library's own function. */
    params(datasetId) {
      const filters = FILTER_SPECS[datasetId]
        .filter(spec => spec.source === 'external' && values[spec.field] !== undefined)
        .map(spec => ({ config: { field: spec.field, type: spec.type }, value: values[spec.field] }));
      return buildQueryParams(filters);
    },
  };
}
