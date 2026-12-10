// "Your orders": the orders placed from this browser (their numbers are kept in localStorage),
// with their status, refreshed while the page is open.
import { api, h, money } from '/dom.js';

const KEY = 'brew-my-orders';
const KEPT = 20;
const POLL_MS = 2000;
const LABELS = { placing: 'Placing', brewing: 'Brewing', ready: 'Ready', failed: 'Failed' };
const PILL = { placing: '', brewing: 'warn', ready: 'ok', failed: 'err' };

const read = () => { try { return JSON.parse(localStorage.getItem(KEY)) ?? []; } catch { return []; } };

/** Remember an order number, newest first. */
export function rememberOrder(orderId) {
  if (!orderId) return;
  const ids = [orderId, ...read().filter(id => id !== orderId)].slice(0, KEPT);
  try { localStorage.setItem(KEY, JSON.stringify(ids)); } catch { /* storage is off: the list just stays empty */ }
}

const itemsText = (items, names) => items.map(i => `${i.qty > 1 ? `${i.qty}× ` : ''}${names[i.id] ?? i.id}`).join(', ');

function row(order, menu) {
  const names = Object.fromEntries(menu.map(m => [m.id, m.name]));
  const cents = order.cents || (order.items ?? []).reduce((sum, i) => sum + (menu.find(m => m.id === i.id)?.cents ?? 0) * i.qty, 0);
  const declined = order.code === 'CARD_DECLINED';
  const note = declined ? 'Payment declined' : order.status === 'failed' ? 'We could not complete this order' : '';
  return h('li', { class: 'order' },
    h('div', { class: 'order-main' },
      h('strong', { text: order.orderId }),
      h('span', { class: `pill ${PILL[order.status] ?? ''}`, text: LABELS[order.status] ?? order.status }),
      h('span', { class: 'spacer' }),
      h('span', { text: cents ? money(cents) : '' })),
    h('div', { class: 'order-sub muted', text: note || itemsText(order.items ?? [], names) }),
    note && h('div', { class: 'order-sub muted', text: itemsText(order.items ?? [], names) }));
}

export function startOrders({ list, empty, menu }) {
  let busy = false;
  let again = false;
  let timer = null;

  /** One scheduler: a refresh asked for while one runs is done right after it, never in parallel. */
  async function refresh() {
    if (busy) { again = true; return; }
    busy = true;
    clearTimeout(timer);
    try {
      const ids = read();
      const orders = ids.length ? await api(`/api/shop/orders?ids=${ids.map(encodeURIComponent).join(',')}`) : [];
      list.replaceChildren(...orders.map(order => row(order, menu())));
      empty.hidden = orders.length > 0;
    } catch { /* the shop is not answering: keep what is shown */ }
    busy = false;
    if (again) { again = false; return refresh(); }
    timer = setTimeout(refresh, POLL_MS);
  }

  refresh();
  return { refresh };
}
