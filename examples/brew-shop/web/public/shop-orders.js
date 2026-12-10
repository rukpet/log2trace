// Order history: polls the gateway's order list and, for every order, reads that order's
// logs from the collector and runs the headless library over them (transformLogs +
// buildSpanIndex) to show how long the whole order took and how many services it touched.
// The same call the console's <trace-visualizer> makes, here without any element.
import { buildSpanIndex, transformLogs } from '/lib/core.js';
import { ORDERS_MAPPING } from '/mappings.js';
import { api, duration, h, money } from '/dom.js';

const SHOWN = 12;
const POLL_MS = 1500;
const PILL = { placing: '', brewing: 'warn', ready: 'ok', failed: 'err' };

/** corr -> {status, summary}: orders in a final state are measured once. */
const measured = new Map();

/** Total time and number of services of one order, computed from its raw log lines. */
async function measure(order) {
  const known = measured.get(order.corr);
  if (known && known.status === order.status) return known.summary;
  const logs = await api(`/api/logs/orders?ctx.corr=${encodeURIComponent(order.corr)}`);
  let summary = null;
  if (logs.length > 0) {
    const index = buildSpanIndex(transformLogs(logs, ORDERS_MAPPING));
    summary = {
      ms: index.timeRange.max - index.timeRange.min,
      services: new Set(index.ordered.map(s => s.serviceName)).size,
      spans: index.size,
    };
  }
  measured.set(order.corr, { status: order.status, summary });
  return summary;
}

const itemsText = (items, menuNames) => items.map(i => `${i.qty > 1 ? `${i.qty}× ` : ''}${menuNames[i.id] ?? i.id}`).join(', ');

function row(order, summary, names) {
  const done = order.status === 'ready' || order.status === 'failed';
  const facts = summary
    ? `${done ? 'Total' : 'So far'} ${duration(summary.ms)} · ${summary.services} services · ${summary.spans} spans`
    : 'waiting for logs…';
  return h('li', { class: 'order' },
    h('div', { class: 'order-main' },
      h('strong', { text: order.orderId }),
      h('span', { class: `pill ${PILL[order.status] ?? ''}`, text: order.status }),
      order.code && h('span', { class: 'pill err', text: order.code }),
      h('span', { class: 'spacer' }),
      h('span', { text: order.status === 'placing' ? '…' : money(order.cents ?? 0) })),
    h('div', { class: 'order-sub muted', text: itemsText(order.items ?? [], names) }),
    h('div', { class: 'order-facts' },
      h('span', { class: 'muted', text: facts }),
      h('a', { href: `/console.html#corr=${encodeURIComponent(order.corr)}&op=orders.place`, text: 'View trace' })));
}

export function startHistory({ list, empty }) {
  let names = {};
  let busy = false;
  let again = false;
  let timer = null;

  /** One scheduler: a refresh asked for while one runs is done right after it, never in parallel. */
  async function refresh() {
    if (busy) { again = true; return; }
    busy = true;
    clearTimeout(timer);
    try {
      if (Object.keys(names).length === 0) {
        names = Object.fromEntries((await api('/api/shop/menu').catch(() => [])).map(m => [m.id, m.name]));
      }
      const orders = await api(`/api/shop/orders?limit=${SHOWN}`);
      const summaries = await Promise.all(orders.map(order => measure(order).catch(() => null)));
      list.replaceChildren(...orders.map((order, i) => row(order, summaries[i], names)));
      empty.hidden = orders.length > 0;
    } catch {
      empty.hidden = false;
      empty.textContent = 'The order list is not available: is the shop running?';
    } finally {
      busy = false;
    }
    if (again) { again = false; return refresh(); }
    timer = setTimeout(refresh, POLL_MS);
  }

  refresh();
  return { refresh };
}
