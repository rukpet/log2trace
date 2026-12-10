// A page with one <trace-visualizer> over the collector's logs (Orders, Batch jobs). The mapping,
// filters and views are written in the page's HTML; this file loads the data and wires the rest.
//   console-data.js      loads logs (first load, auto-refresh)
//   console-filters.js   which server-side filters are active
//   console-deeplink.js  #corr=…&op=…&view=… in and out
//   console-status.js    the strip above the element
import '/lib/log2trace.min.js';
import { h, initTheme } from '/dom.js';
import { createLoader } from '/console-data.js';
import { bindHash, parseHash, selectFromLink, writeHash } from '/console-deeplink.js';
import { trackFilters } from '/console-filters.js';
import { Slice } from '/lib/core.js';
import { createStatus } from '/console-status.js';

/**
 * `dataset` is an entry of DATASETS; `limit` is how many of the newest traces to load without a filter.
 * `single` shows one trace at a time (the opened one, else the newest): the element's insights are
 * about the loaded data as one trace, so traces side by side would be read as one request.
 */
export function startPage({ dataset, limit = 40, single = false }) {
  const $ = id => document.getElementById(id);
  const viz = $('viz');
  const state = { pin: null };
  const status = createStatus($('statusbar'));
  const filters = trackFilters(viz);
  const loader = createLoader({ viz, dataset, limit: single ? 1 : limit, single, filters, status });
  /** A deep link whose span is selected as soon as its trace is on screen. */
  let pending = null;

  initTheme($('theme-toggle'), theme => viz.setAttribute('theme', theme));

  // -------------------------------------------------------- auto-refresh
  let liveTimer = null;
  let liveGen = 0;
  let lastLine;

  /** One polling loop per switch-on: a loop whose generation is no longer current stops. */
  async function pollLive(gen) {
    if (gen !== liveGen) return;
    try {
      if (!document.hidden) {
        const line = await loader.newestLine();
        if (gen !== liveGen) return;
        if (line !== lastLine) {
          lastLine = line;
          await load();
        }
      }
    } catch { /* the server is not answering: try again next time */ }
    if (gen === liveGen) liveTimer = setTimeout(() => pollLive(gen), 2000);
  }

  function setFollow(on) {
    status.setLive(on);
    clearTimeout(liveTimer);
    const gen = ++liveGen;
    lastLine = undefined;
    if (on) pollLive(gen);
  }
  $('follow')?.addEventListener('change', event => setFollow(event.target.checked));

  // ------------------------------------------------------ element events
  /**
   * Data arrived. `trace-loaded` announces the logs this page assigns to `logData`; data the element
   * fetches itself for a server-side filter does not fire it, so the page also listens to the
   * store. Whichever comes first counts, once per generation of the data.
   */
  let lastGeneration = -1;
  function dataArrived() {
    const { phase, generation, index } = viz.store.state.data;
    if ((phase !== 'ready' && phase !== 'empty') || generation === lastGeneration) return;
    lastGeneration = generation;
    status.loaded(index);
    if (!pending) return;
    const link = pending;
    // Reveal only after the view has been laid out: at once, the row ends up half under the time axis.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (pending === link && index.size > 0 && selectFromLink(viz, link)) pending = null;
    }));
  }
  let giveUp = null;
  /** A link waits for its span (it may still be written; auto-refresh brings it) for 10 s at most. */
  function setPending(link) {
    clearTimeout(giveUp);
    pending = link.corr && link.op ? link : null;
    if (!pending) return;
    const mine = pending;
    giveUp = setTimeout(() => {
      if (pending !== mine) return;
      pending = null;
      status.failed(`Span ${mine.op} of ${mine.corr} not found.`);
    }, 10_000);
  }
  viz.addEventListener('trace-loaded', dataArrived);
  viz.addEventListener('filter-changed', event => {
    if (event.detail.source !== 'external') return;
    status.loading(); // the element fetches now; the next trace-loaded ends it
    state.pin = null; // the filter result is what is on screen now, not the pinned trace
  });
  bindHash(viz);
  // A span picked by hand keeps its trace on screen: auto-refresh does not swap it for a newer one.
  viz.addEventListener('span-selected', () => { if (!filters.active()) state.pin = parseHash().corr || null; });

  /**
   * Load what the page shows: the pinned trace, or the newest. A pinned trace that has no logs
   * (cleared, or an old link) is reported and the page goes back to the newest.
   */
  async function load({ force = false } = {}) {
    const pin = state.pin;
    const count = await loader.reload({ pin, force });
    if (pin && count === 0 && state.pin === pin) {
      state.pin = null;
      setPending({});
      writeHash({ corr: '', op: '', svc: '' });
      await loader.reload();
      status.failed(`Trace ${pin} not found; showing the latest.`);
    }
  }

  // "Latest": forget the pinned trace and show the newest again.
  const latest = h('button', { class: 'btn', type: 'button', text: 'Latest', title: 'Show the newest trace', on: { click: () => {
    state.pin = null;
    setPending({});
    writeHash({ corr: '', op: '', svc: '' });
    load();
  } } });
  $('statusbar').after(latest);

  // ---------------------------------------------------------- deep links
  async function openLink(link) {
    if (link.view && link.view !== viz.view) viz.view = link.view;
    setPending(link);
    if (!link.corr) return;
    state.pin = link.corr; // an opened trace stays on screen until "Latest" or a filter
    if (pending && !filters.active() && selectFromLink(viz, pending)) pending = null;
    else await load({ force: true });
  }
  addEventListener('hashchange', () => openLink(parseHash()));

  /** Open the trace `corr` and select its span `op`, as the link #corr=<corr>&op=<op> would. */
  function openTrace(corr, op, svc = '') {
    writeHash({ corr, op, svc });
    return openLink(parseHash());
  }

  // ----------------------------------------------------------------- boot
  async function boot() {
    await customElements.whenDefined('trace-visualizer');
    viz.store.subscribe(dataArrived, Slice.Data);
    // Set here, not in the HTML: with a data-url and no filter values yet the element would fetch every log line at once.
    viz.setAttribute('data-url', dataset.url);
    const link = parseHash();
    if (link.view) viz.setAttribute('view', link.view);
    setPending(link);
    state.pin = link.corr || null;
    await load();
    if ($('follow')?.checked) setFollow(true);
  }
  boot();

  return { openTrace };
}
