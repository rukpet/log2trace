// Getting log records into the element. The element fetches by itself only when a server-side
// filter changes (it never fetches on page load once such filters exist), so this module loads
// the first data, and loads again for Follow live and for a change of mapping. It asks the
// collector exactly what the element would: data-url plus the active filters as query parameters.
import { api } from '/dom.js';
import { logDataConfig } from '/console-mapping.js';

export const DATASETS = {
  orders: {
    id: 'orders', label: 'Orders', url: '/api/logs/orders', traceParam: 'ctx.corr', traceKey: rec => rec.ctx?.corr,
    blurb: 'Logs of nine microservices, one NDJSON file each: nested keys, dotted keys, epoch microseconds, no span ids.',
  },
  settlement: {
    id: 'settlement', label: 'Nightly settlement', url: '/api/logs/settlement', traceParam: 'run', traceKey: rec => rec.run,
    // TODO: drop the time warning once the library reads dd/mm/yyyy as day-first.
    blurb: 'A legacy batch job: one line per step, its own job ids, dd/mm/yyyy times and return codes. The library reads those dates month-first, so absolute times can be off; durations are right.',
  },
};

/** URL with a query string; an array value repeats the parameter (how the library sends a multiselect). */
function withQuery(url, params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    for (const item of [].concat(value)) search.append(key, item);
  }
  const query = search.toString();
  return query ? `${url}?${query}` : url;
}

export function createLoader({ viz, state, filters, status }) {
  // One token for every load, the page's own and the element's filter fetches (through
  // fetchCallback below): only the newest answer reaches the element.
  let token = 0;

  /**
   * The element's server-side filter fetch. It asks the same URL the element would, but an answer
   * that a newer load or a dataset switch made stale is dropped (the element ignores `null`).
   */
  viz.fetchCallback = async (url, params) => {
    const mine = ++token;
    const dataset = state.dataset;
    const logs = await api(withQuery(url ?? DATASETS[dataset].url, params));
    return mine === token && dataset === state.dataset ? logs : null;
  };

  /**
   * Load the dataset into the element. With server-side filters active the answer is whatever
   * matches them; without, the newest `state.limit` traces plus, when given, the `pin` trace
   * (a deep link may point at one that is older than that window).
   */
  async function reload({ pin = null } = {}) {
    const dataset = DATASETS[state.dataset];
    const mode = state.mapping;
    const mine = ++token;
    const params = filters.params(dataset.id);
    const filtered = Object.keys(params).length > 0;
    status.loading();
    try {
      let logs = await api(withQuery(dataset.url, filtered ? params : { limit: state.limit }));
      if (!filtered && pin) {
        const pinned = await api(withQuery(dataset.url, { [dataset.traceParam]: pin }));
        logs = logs.filter(rec => dataset.traceKey(rec) !== pin).concat(pinned);
      }
      if (mine !== token) return; // a newer load started meanwhile
      status.fetched(logs.length);
      viz.logData = { logs, config: logDataConfig(dataset.id, mode) };
    } catch (error) {
      if (mine === token) status.failed(error.status === 502 ? 'The collector cannot reach the shop.' : `Could not load logs (${error.message}).`);
    }
  }

  /** The newest raw log line: Follow live reloads only when it changes. */
  const newestLine = async () => (await api('/api/tail?n=1'))[0] ?? '';

  return { reload, newestLine, cancel: () => { token++; } };
}
