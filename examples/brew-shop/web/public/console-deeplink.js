// Deep links: console.html#corr=<trace>&op=<span name>[&svc=<service>][&view=<view>][&dataset=<id>]
// The hash is read on load and on hashchange, and written (history.replaceState, so no extra
// history entries and no hashchange) when the visitor selects a span or changes the view.

const KEYS = ['dataset', 'corr', 'op', 'svc', 'view'];

export function parseHash(hash = location.hash) {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  return Object.fromEntries(KEYS.filter(key => params.get(key)).map(key => [key, params.get(key)]));
}

/** Merge `patch` into the hash; a value of null/'' removes the key. */
export function writeHash(patch) {
  const next = { ...parseHash(), ...patch };
  const params = new URLSearchParams();
  for (const key of KEYS) if (next[key]) params.set(key, next[key]);
  history.replaceState(null, '', `${location.pathname}${location.search}${params.size ? `#${params}` : ''}`);
}

/** The value of a log field on a span: log fields live on its events, not on the span. */
function eventValue(span, key) {
  for (const event of span.events ?? []) {
    const attr = event.attributes?.find(a => a.key === key);
    if (attr) return String(attr.value.stringValue ?? attr.value.intValue ?? '');
  }
  return undefined;
}

/** The trace key (order correlation id or settlement run) of a span, whichever dataset it is from. */
export const traceKeyOf = span => eventValue(span, 'ctx.corr') ?? eventValue(span, 'run');

/**
 * The id of the span named `op` in trace `corr` (and service `svc` when given), or null.
 * The first match in tree order wins: `orders.create` is both a call of the gateway and the
 * handler in the order service, so a link that cares says which one with `svc`.
 */
export function findSpanId(viz, { corr, op, svc }) {
  const index = viz.store.state.data.index;
  for (const indexed of index.ordered) {
    if (indexed.span.name !== op) continue;
    if (svc && indexed.serviceName !== svc) continue;
    if (traceKeyOf(indexed.span) === corr) return indexed.spanId;
  }
  return null;
}

/** Select the span of a link and bring it into view. Returns whether it was found. */
export function selectFromLink(viz, link) {
  if (!link.corr || !link.op) return false;
  const id = findSpanId(viz, link);
  if (id === null) return false;
  viz.selectSpan(id, { reveal: true });
  return true;
}

/** Keep the hash in step with what the visitor does in the element. */
export function bindHash(viz) {
  viz.addEventListener('span-selected', event => {
    const { span, spanId } = event.detail;
    const svc = viz.store.state.data.index.spans.get(spanId)?.serviceName;
    writeHash({ corr: traceKeyOf(span), op: span.name, svc });
  });
  viz.addEventListener('view-changed', event => writeHash({ view: event.detail.view }));
}
