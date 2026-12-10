// Recent orders: polls the gateway's order list and, for every order, reads that order's
// logs from the collector and runs the headless library over them (transformLogs +
// buildSpanIndex) to get its end-to-end duration and the number of services it touched.
// A click on a row opens that order's trace in the visualizer (`onOpen`).
import { buildSpanIndex, transformLogs } from '/lib/core.js';
import { ORDERS_MAPPING } from '/mappings.js';
import { api, duration, h } from '/dom.js';

const SHOWN = 15;
const POLL_MS = 1500;
const PILL = { placing: '', brewing: 'warn', ready: 'ok', failed: 'err' };

/** corr -> {status, summary}: an order is measured again only when its status changes. */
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
    };
  }
  if (summary) measured.set(order.corr, { status: order.status, summary }); // no logs yet: ask again next time
  return summary;
}

function row(order, summary, onOpen) {
  const button = h('button', { class: 'order-row', type: 'button', title: 'Open trace', on: { click: () => onOpen(order) } },
    h('strong', { text: order.orderId }),
    h('span', { class: `pill ${PILL[order.status] ?? ''}`, text: order.status }),
    h('span', { class: 'order-ms', text: summary ? duration(summary.ms) : '–' }),
    h('span', { class: 'muted', text: summary ? `${summary.services} svc` : '' }));
  return h('li', {}, button);
}

export function startOrders({ list, empty, onOpen }) {
  let busy = false;
  let again = false;
  let timer = null;

  /** One scheduler: a refresh asked for while one runs is done right after it, never in parallel. */
  async function refresh() {
    if (busy) { again = true; return; }
    busy = true;
    clearTimeout(timer);
    try {
      const orders = await api(`/api/ops/orders?limit=${SHOWN}`);
      const summaries = await Promise.all(orders.map(order => measure(order).catch(() => null)));
      list.replaceChildren(...orders.map((order, i) => row(order, summaries[i], onOpen)));
      empty.hidden = orders.length > 0;
      empty.textContent = 'No orders yet.';
      // Bounded: forget orders that left the list.
      const shown = new Set(orders.map(order => order.corr));
      for (const corr of measured.keys()) if (!shown.has(corr)) measured.delete(corr);
    } catch {
      empty.hidden = false;
      empty.textContent = 'Order list unavailable.';
    } finally {
      busy = false;
    }
    if (again) { again = false; return refresh(); }
    timer = setTimeout(refresh, POLL_MS);
  }

  refresh();
  return { refresh };
}
