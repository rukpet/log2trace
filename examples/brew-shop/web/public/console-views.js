// What is shown and how: per-view options on <trace-view> children, the legend and kind
// colours on the element, and the keyboard help. All of it is plain attributes.
import { h } from '/dom.js';

/** Span-kind colours that sit well with the page, as the `kind-colors` attribute. */
export const BREW_KIND_COLORS = {
  Server: '#5b8c5a', Client: '#c9822f', Producer: '#8e5c9a', Consumer: '#b8503f', Internal: '#5a7fa6', Unspecified: '#8a8178',
};

/** One <select> per option: [label, view, attribute, [value, ...], initial]. */
const VIEW_OPTIONS = [
  ['Stats: sort by', 'stats', 'sort', ['self', 'total', 'count', 'errors', 'p95', 'max'], 'p95'],
  ['Stats: group by', 'stats', 'group-by', ['service-operation', 'service', 'operation', 'kind'], 'service-operation'],
  ['Sequence: show returns', 'sequence', 'returns', ['all', 'errors', 'none'], 'errors'],
  ['Lanes: uninstrumented peers', 'lanes', 'peers', ['true', 'false'], 'true'],
];

const carrier = (viz, type) => viz.querySelector(`:scope > trace-view[type="${type}"]`);

/** Set the initial option values on the carriers, and build the selects that change them. */
export function buildViewOptions(viz, root) {
  root.replaceChildren(...VIEW_OPTIONS.map(([label, view, attribute, values, initial]) => {
    carrier(viz, view)?.setAttribute(attribute, initial);
    const select = h('select', { 'aria-label': label }, values.map(v => h('option', { value: v, text: v, selected: v === initial })));
    select.addEventListener('change', () => carrier(viz, view)?.setAttribute(attribute, select.value));
    return h('label', { class: 'field' }, h('span', { text: label }), select);
  }));
}

/** Legend and kind-colour switches: `show-legend` and `kind-colors` on the element. */
export function bindAppearance(viz, { legend, palette }) {
  const sync = () => {
    viz.toggleAttribute('show-legend', legend.checked);
    if (palette.checked) viz.setAttribute('kind-colors', JSON.stringify(BREW_KIND_COLORS));
    else viz.removeAttribute('kind-colors');
  };
  legend.addEventListener('change', sync);
  palette.addEventListener('change', sync);
  sync();
}

const SHORTCUTS = [
  [['↑', '↓'], 'Select the previous or next row'],
  [['Shift', '← →'], 'Collapse or expand the selected span'],
  [['←', '→'], 'Pan the timeline'],
  [['+', '−', '0'], 'Zoom in, out, reset'],
  [['F'], 'Zoom to the selected span (lanes, flame)'],
  [['E', 'G'], 'Expand or collapse all (lanes)'],
  [['Enter'], 'Move focus into the detail panel'],
  [['Esc'], 'Back to the view, then clear the selection'],
  [['Ctrl', 'F'], 'Focus the first filter'],
  [['Ctrl', 'wheel'], 'Zoom at the cursor; drag pans'],
];

export function renderShortcuts(root) {
  const row = ([keys, text]) => h('tr', {},
    h('td', {}, keys.flatMap((k, i) => [i ? ' ' : '', h('kbd', { text: k })])),
    h('td', { text }));
  root.replaceChildren(h('table', { class: 'keys' }, h('tbody', {}, SHORTCUTS.map(row))));
}
