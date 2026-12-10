// The shop page: menu, cart, "Place order". Order history, the ops switches and the raw
// log tail live in their own modules.
import { api, h, initTheme, money } from '/dom.js';
import { startHistory } from '/shop-orders.js';
import { startOps } from '/shop-ops.js';
import { startTail } from '/shop-tail.js';

const $ = id => document.getElementById(id);
const cart = new Map(); // item id -> qty
let menu = [];

initTheme($('theme-toggle'));

function renderMenu() {
  $('menu').replaceChildren(...menu.map(item => h('button', {
    class: 'drink', type: 'button', title: `Add ${item.name}`,
    on: { click: () => change(item.id, 1) },
  },
  h('span', { class: 'drink-name', text: item.name }),
  h('span', { class: 'drink-tag', text: item.milk ? 'with milk' : item.id === 'croissant' ? 'pastry' : 'black' }),
  h('span', { class: 'drink-price', text: money(item.cents) }))));
}

function change(id, delta) {
  const qty = Math.max(0, (cart.get(id) ?? 0) + delta);
  if (qty === 0) cart.delete(id); else cart.set(id, qty);
  renderCart();
}

function renderCart() {
  const lines = [...cart].map(([id, qty]) => ({ item: menu.find(m => m.id === id), qty }));
  $('cart-lines').replaceChildren(...lines.map(({ item, qty }) => h('li', {},
    h('span', { class: 'line-name', text: item.name }),
    h('span', { class: 'qty' },
      h('button', { class: 'btn small', type: 'button', 'aria-label': `One less ${item.name}`, text: '−', on: { click: () => change(item.id, -1) } }),
      h('span', { text: String(qty) }),
      h('button', { class: 'btn small', type: 'button', 'aria-label': `One more ${item.name}`, text: '+', on: { click: () => change(item.id, 1) } })),
    h('span', { class: 'line-price', text: money(item.cents * qty) }))));
  const total = lines.reduce((sum, l) => sum + l.item.cents * l.qty, 0);
  $('cart-total').textContent = money(total);
  $('cart-count').textContent = lines.length ? `${lines.reduce((n, l) => n + l.qty, 0)} items` : 'empty';
  $('place').disabled = lines.length === 0;
}

function showResult(kind, ...children) {
  const box = $('place-result');
  box.className = `notice ${kind}`;
  box.replaceChildren(...children);
}

async function place() {
  const items = [...cart].map(([id, qty]) => ({ id, qty }));
  $('place').disabled = true;
  showResult('', 'Placing the order…');
  try {
    const order = await api('/api/shop/orders', { method: 'POST', body: { items } });
    if (order.declined) {
      showResult('bad', `Card declined (${order.err?.code ?? 'error'}). `, traceLink(order, 'See why'));
    } else {
      showResult('good', `Order ${order.orderId} placed, ${money(order.cents)}. `, traceLink(order, 'View trace'));
      cart.clear();
    }
  } catch (e) {
    showResult('bad', e.body?.err?.message ?? 'The shop is not answering.');
  }
  renderCart();
  history.refresh();
}

const traceLink = (order, text) => h('a', { href: `/console.html#corr=${encodeURIComponent(order.corr)}&op=orders.place`, text });

$('place').addEventListener('click', place);

const history = startHistory({ list: $('history'), empty: $('history-empty') });
startOps({ switches: $('switches'), actions: $('ops-actions') });
startTail({ pre: $('tail'), pause: $('tail-pause'), clear: $('tail-clear'), onClear: () => history.refresh() });

try {
  menu = await api('/api/shop/menu');
  renderMenu();
} catch {
  $('menu').textContent = 'The menu is not available: is the shop running (node examples/brew-shop/start.js)?';
}
renderCart();
