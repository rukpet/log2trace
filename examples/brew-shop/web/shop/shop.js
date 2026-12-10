// The shop page: menu, cart, "Place order". The customer's order list is its own module.
import { api, h, initTheme, money } from '/dom.js';
import { rememberOrder, startOrders } from '/shop-orders.js';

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
  showResult('', 'Placing your order…');
  try {
    const order = await api('/api/shop/orders', { method: 'POST', body: { items } });
    rememberOrder(order.orderId);
    if (order.declined) {
      showResult('bad', 'Your card was declined. Please try another card.');
    } else {
      showResult('good', `Thank you! Order ${order.orderId} is on its way.`);
      cart.clear();
    }
  } catch (e) {
    rememberOrder(e.body?.orderId);
    showResult('bad', e.status === 400 ? (e.body?.err?.message ?? 'Please check your order.') : 'We could not place your order. Please try again.');
  }
  renderCart();
  orders.refresh();
}

$('place').addEventListener('click', place);

const orders = startOrders({ list: $('history'), empty: $('history-empty'), menu: () => menu });

try {
  menu = await api('/api/shop/menu');
  renderMenu();
  orders.refresh();
} catch {
  $('menu').textContent = 'The menu is not available right now. Please try again later.';
}
renderCart();
