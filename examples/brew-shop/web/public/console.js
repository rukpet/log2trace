// The Ops console: one <trace-visualizer> over the collector's logs. This file wires the
// controls to the element; the parts live in console-*.js:
//   console-data.js      loads logs (first load, Follow live, change of mapping)
//   console-mapping.js   explicit / auto / auto + Chrome mapping, as attributes
//   console-filters.js   the filter bar (<trace-filter> children)
//   console-views.js     per-view options, legend, colours, shortcuts
//   console-deeplink.js  #corr=…&op=…&view=… in and out
//   console-status.js    the strip above the element
import '/lib/log2trace.min.js';
import { copyText, h, initTheme } from '/dom.js';
import { createLoader, DATASETS } from '/console-data.js';
import { bindHash, parseHash, selectFromLink, writeHash } from '/console-deeplink.js';
import { applyFilters, trackFilters } from '/console-filters.js';
import { appliedFields, appliedSummary, applyMapping, MAPPING_MODES, mappingAttributes, mappingOf, mappingSnippet } from '/console-mapping.js';
import { Slice } from '/lib/core.js';
import { createStatus } from '/console-status.js';
import { bindAppearance, buildViewOptions, renderShortcuts } from '/console-views.js';

const $ = id => document.getElementById(id);
const viz = $('viz');
// limit and follow are read from the controls at boot: the browser may restore them on reload or Back.
const state = { dataset: 'orders', mapping: 'explicit', limit: 40, follow: false, pin: null };
const status = createStatus($('statusbar'));
const filters = trackFilters(viz);
const loader = createLoader({ viz, state, filters, status });
/** A deep link whose span is selected as soon as its trace is on screen. */
let pending = null;

initTheme($('theme-toggle'), theme => viz.setAttribute('theme', theme));

// ------------------------------------------------------------ controls
const MAPPING_HINTS = {
  explicit: 'You tell the library which log field plays which role. This is the HTML on the element right now:',
  auto: 'The library works the roles out from the log contents. Use the Mapping button in the view to see why each field was chosen.',
  chrome: 'Like Auto, then Chrome\'s built-in model reviews the result and suggests span kinds. It needs a recent Chrome with the model available; if not, the heuristic mapping stays.',
};

function segment(root, items, current, onPick) {
  root.replaceChildren(...items.map(([id, label]) => h('button', {
    type: 'button', text: label, 'aria-pressed': String(id === current), on: { click: () => onPick(id) },
  })));
}

/** Redraw what depends on the dataset and the mapping mode. */
function renderControls() {
  const dataset = DATASETS[state.dataset];
  segment($('dataset-seg'), Object.values(DATASETS).map(d => [d.id, d.label]), state.dataset, id => id !== state.dataset && switchDataset(id));
  segment($('mapping-seg'), MAPPING_MODES, state.mapping, id => id !== state.mapping && switchMapping(id));
  $('dataset-hint').textContent = dataset.blurb;
  const chromeMissing = state.mapping === 'chrome' && !('LanguageModel' in self);
  $('mapping-hint').textContent = MAPPING_HINTS[state.mapping] + (chromeMissing ? ' This browser does not offer the model, so expect a note below.' : '');
  $('snippet').textContent = mappingSnippet(state.dataset, state.mapping, dataset.url);
  showReadout();
}

/** Readout under the mapping switch: fixed mapping, or what the library inferred (from `mapping-applied`). */
function showReadout(applied = null, note = null) {
  const box = $('mapping-readout');
  if (state.mapping === 'explicit') {
    const count = Object.keys(mappingAttributes(mappingOf(state.dataset))).length;
    box.replaceChildren(`${count} attributes set by the page, nothing inferred.`);
    return;
  }
  const parts = [];
  if (applied) {
    parts.push(h('div', { text: appliedSummary(applied) }));
    parts.push(h('div', { class: 'chips' }, appliedFields(applied.config).map(([role, path]) => h('span', { class: 'chip' }, h('b', { text: role }), path))));
    for (const warning of applied.warnings ?? []) parts.push(h('div', { class: 'warn', text: warning }));
  } else {
    parts.push(h('div', { class: 'muted', text: 'Inferring from the logs…' }));
  }
  if (note) parts.push(h('div', { class: 'warn', text: note }));
  box.replaceChildren(...parts);
}

/** Dataset switches run one after another: overlapping ones would leave both filter sets on the element. */
let switching = Promise.resolve();
function switchDataset(id, options) {
  switching = switching.then(() => doSwitchDataset(id, options), () => doSwitchDataset(id, options));
  return switching;
}

async function doSwitchDataset(id, { load = true, fromUser = true } = {}) {
  state.dataset = id;
  state.pin = null;
  loader.cancel();
  filters.reset();
  applyMapping(viz, id, state.mapping);
  // New filters first, data-url after: with a data-url and no server-side filter the element would load everything at once.
  await applyFilters(viz, id);
  viz.setAttribute('data-url', DATASETS[id].url);
  renderControls();
  if (fromUser) writeHash({ dataset: id === 'orders' ? '' : id, corr: '', op: '', svc: '' });
  if (load) await loader.reload();
}

async function switchMapping(mode) {
  state.mapping = mode;
  applyMapping(viz, state.dataset, mode);
  renderControls();
  await loader.reload({ pin: state.pin });
}

$('limit').addEventListener('change', event => {
  state.limit = Number(event.target.value);
  loader.reload({ pin: state.pin });
});
$('copy-snippet').addEventListener('click', event => copyText($('snippet').textContent, event.currentTarget));

// ---------------------------------------------------------- follow live
let liveTimer = null;
let liveGen = 0;
let lastLine;

/** One polling loop per switch-on: a loop whose generation is no longer current stops. */
async function pollLive(gen) {
  if (gen !== liveGen) return;
  try {
    // In Auto + Chrome every reload would ask the model again (and abort the previous answer).
    if (!document.hidden && state.mapping !== 'chrome') {
      const line = await loader.newestLine();
      if (gen !== liveGen) return;
      if (line !== lastLine) {
        lastLine = line;
        await loader.reload({ pin: state.pin });
      }
    }
  } catch { /* the shop is not answering: try again next time */ }
  if (gen === liveGen) liveTimer = setTimeout(() => pollLive(gen), 2000);
}

function setFollow(on) {
  state.follow = on;
  status.setLive(on);
  clearTimeout(liveTimer);
  const gen = ++liveGen;
  lastLine = undefined;
  if (on) pollLive(gen);
}
$('follow').addEventListener('change', event => setFollow(event.target.checked));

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
  if (!pending || index.size === 0) return;
  const link = pending;
  // Reveal only after the view has been laid out: at once, the row ends up half under the time axis.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (pending !== link) return;
    if (selectFromLink(viz, link)) pending = null;
    // Not there yet: it may still be written (Follow live brings it). Give up after a while.
    else if (Date.now() - link.since > 10_000) {
      pending = null;
      status.failed(`The span ${link.op} of ${link.corr} is not in what is loaded. Clear the filters, or raise "Traces to load".`);
    }
  }));
}
const pendingLink = link => (link.corr && link.op ? { ...link, since: Date.now() } : null);
viz.addEventListener('trace-loaded', dataArrived);
viz.addEventListener('filter-changed', event => {
  if (event.detail.source === 'external') status.loading(); // the element fetches now; the next trace-loaded ends it
});
viz.addEventListener('mapping-applied', event => showReadout(event.detail));
viz.addEventListener('mapping-advised', event => {
  const { error, changed, source } = event.detail;
  const result = viz.mapping ? { ...viz.mapping, source } : null;
  // the library often puts the reason among the mapping's warnings already: say it once
  if (error) showReadout(result, (result?.warnings ?? []).some(w => w.includes(error)) ? null : `Chrome advisor: ${error}`);
  else if (!changed) showReadout(result, 'The model agreed with the heuristic mapping.');
});
bindHash(viz);

// ---------------------------------------------------------- deep links
async function openLink(link) {
  const wanted = DATASETS[link.dataset] ? link.dataset : 'orders';
  if (link.view && link.view !== viz.view) viz.view = link.view;
  pending = pendingLink(link);
  if (wanted !== state.dataset) {
    await switchDataset(wanted, { load: false, fromUser: false });
    state.pin = link.corr ?? null;
    await loader.reload({ pin: state.pin });
  } else if (pending && selectFromLink(viz, pending)) {
    pending = null;
  } else if (pending) {
    state.pin = link.corr;
    await loader.reload({ pin: state.pin });
  }
}
addEventListener('hashchange', () => openLink(parseHash()));

// ----------------------------------------------------------------- boot
async function boot() {
  await customElements.whenDefined('trace-visualizer');
  viz.store.subscribe(dataArrived, Slice.Data);
  buildViewOptions(viz, $('view-options'));
  bindAppearance(viz, { legend: $('legend'), palette: $('palette') });
  renderShortcuts($('shortcuts'));
  const link = parseHash();
  const dataset = DATASETS[link.dataset] ? link.dataset : 'orders';
  if (link.view) viz.setAttribute('view', link.view);
  pending = pendingLink(link);
  state.limit = Number($('limit').value) || state.limit;
  await switchDataset(dataset, { load: false, fromUser: false });
  state.pin = link.corr ?? null;
  await loader.reload({ pin: state.pin });
  if ($('follow').checked) setFollow(true);
}

boot();
