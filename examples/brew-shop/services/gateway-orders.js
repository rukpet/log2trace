// Gateway state that is not a trace: the order list shown on the shop page,
// the chaos switch values, and the "rush hour" load generator.
import { SWITCHES } from '../lib/chaos.js';
import { portOf } from '../lib/ports.js';
import { pick, randomId } from '../lib/util.js';

const MAX_ORDERS = 3000;

// ---------------------------------------------------------------- order list
const orders = new Map(); // orderId -> entry, oldest first
let sequence = 0;
const prefix = randomId('', 2).slice(0, 4).toUpperCase(); // different after every restart

export function newOrderId() {
  // The random tail keeps ids unguessable: the shop lists orders by id.
  return `A-${prefix}-${String(++sequence).padStart(4, '0')}-${randomId('', 2).slice(0, 3).toUpperCase()}`;
}

export function recordOrder(entry) {
  orders.set(entry.orderId, entry);
  if (orders.size > MAX_ORDERS) orders.delete(orders.keys().next().value);
}

/** status: brewing -> ready, or failed. */
export function setStatus(orderId, status) {
  const entry = orders.get(orderId);
  if (!entry) return false;
  entry.status = status;
  if (status === 'ready') entry.readyAt = Date.now();
  return true;
}

/** Newest first; with `ids` only those orders (a customer's own), in the same order. */
export function listOrders(limit = 100, ids = null) {
  const all = [...orders.values()].reverse();
  return (ids ? all.filter(entry => ids.has(entry.orderId)) : all).slice(0, limit);
}

export function resetOrders() {
  orders.clear();
}

// ------------------------------------------------------------------- chaos
const chaos = Object.fromEntries(SWITCHES.map(name => [name, false]));

export const getChaos = () => ({ ...chaos });
export const enabledChaos = () => new Set(SWITCHES.filter(name => chaos[name]));

export function setChaos(patch) {
  for (const name of SWITCHES) {
    if (typeof patch[name] === 'boolean') chaos[name] = patch[name];
  }
  return getChaos();
}

// -------------------------------------------------------------------- rush
const rush = { running: false, total: 0, sent: 0, failed: 0 };
const DRINKS = ['espresso', 'americano', 'flat-white', 'cappuccino', 'latte', 'mocha', 'matcha', 'croissant'];

export const rushStatus = () => ({ ...rush });

/** Fire `total` orders at the gateway with at most `concurrency` in flight. Returns at once. */
export function startRush(total = 500, concurrency = 20) {
  if (rush.running) return false;
  Object.assign(rush, { running: true, total, sent: 0, failed: 0 });
  const worker = async () => {
    while (rush.sent < rush.total) {
      rush.sent++;
      const items = Array.from({ length: 1 + Math.floor(Math.random() * 3) }, () => ({ id: pick(DRINKS), qty: 1 }));
      const response = await fetch(`http://127.0.0.1:${portOf('gateway')}/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items, customer: 'rush' }),
      }).catch(() => null);
      if (!response?.ok) rush.failed++;
    }
  };
  Promise.all(Array.from({ length: concurrency }, worker)).finally(() => { rush.running = false; });
  return true;
}
