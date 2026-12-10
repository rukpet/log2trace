// Getting log records into the element. The element fetches by itself only when a server-side
// filter changes (it never fetches on page load once such filters exist), so this module loads
// the first data, and loads again for auto-refresh. It asks the collector exactly what the
// element would: the dataset's URL plus the active filters as query parameters.
import { api } from '/dom.js';

export const DATASETS = {
  orders: { id: 'orders', url: '/api/logs/orders', traceParam: 'ctx.corr', traceKey: rec => rec.ctx?.corr },
  settlement: { id: 'settlement', url: '/api/logs/settlement', traceParam: 'run', traceKey: rec => rec.run },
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

export function createLoader({ viz, dataset, limit, single, filters, status }) {
  // One token for every load, the page's own and the element's filter fetches (through
  // fetchCallback below): only the newest answer reaches the element.
  let token = 0;

  /** The element's server-side filter fetch. An answer that a newer load made stale is dropped (the element ignores `null`). */
  viz.fetchCallback = async (url, params) => {
    const mine = ++token;
    const logs = await api(withQuery(url ?? dataset.url, params));
    return mine === token ? logs : null;
  };

  /**
   * Load the dataset into the element. With server-side filters active the answer is whatever
   * matches them; without, the newest `limit` traces plus, when given, the `pin` trace
   * (a deep link may point at one that is older than that window). `force` loads the pinned
   * trace even while filters are set (the user opened that trace on purpose).
   * Resolves to the number of log lines shown, or null when the load was replaced or failed.
   */
  async function reload({ pin = null, force = false } = {}) {
    const mine = ++token;
    const params = filters.params();
    const filtered = Object.keys(params).length > 0 && !(force && pin);
    status.loading();
    try {
      // A single-trace page with a pinned trace shows that one alone, so the newest ones are not asked for.
      let logs = single && !filtered && pin ? [] : await api(withQuery(dataset.url, filtered ? params : { limit }));
      if (!filtered && pin) {
        const pinned = await api(withQuery(dataset.url, { [dataset.traceParam]: pin }));
        logs = logs.filter(rec => dataset.traceKey(rec) !== pin).concat(pinned);
      }
      if (mine !== token) return null; // a newer load started meanwhile
      status.fetched(logs.length);
      viz.logData = { logs }; // the mapping is on the element
      return logs.length;
    } catch (error) {
      if (mine === token) status.failed(error.status === 502 ? 'Gateway unreachable.' : `Could not load logs (${error.message}).`);
      return null;
    }
  }

  /** The newest raw log line: auto-refresh reloads only when it changes. */
  const newestLine = async () => (await api('/api/tail?n=1'))[0] ?? '';

  return { reload, newestLine };
}
