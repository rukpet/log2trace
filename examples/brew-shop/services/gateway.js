// The front door. Traced route: POST /orders (the root span of every order trace).
// Everything else is plain control surface for the shop page and the console:
//
//   POST /orders              {items:[{id,qty}], customer?}  -> 201 {orderId, corr, cents, status:"brewing"}
//                             declined card -> 402 {err:{code:"CARD_DECLINED"}, orderId, corr}
//   GET  /orders?limit=&ids=  (ids: comma-separated order ids to keep) [{orderId, corr, status: placing|brewing|ready|failed, items, cents, placedAt, readyAt?, code?}] newest first
//   GET  /menu                the menu (from the menu service)
//   GET  /chaos               {slowCard, declineCards, flakyInventory, kitchenBacklog}
//   POST /chaos               {<switch>: true|false, ...}  -> the new values
//   POST /rush                {count?: 500, concurrency?: 20} -> starts rush hour; GET /rush shows progress
//   POST /settlement/run      starts the nightly settlement batch -> {run}
//   POST /reset               forgets the order list
//   POST /internal/status     {orderId, ready}  (kitchen -> gateway, not traced)
import { createService, ShopError, readJson, sendJson } from '../lib/service.js';
import { portOf } from '../lib/ports.js';
import {
  newOrderId, recordOrder, setStatus, listOrders, resetOrders,
  getChaos, setChaos, enabledChaos, startRush, rushStatus,
} from './gateway-orders.js';

const svc = createService('gateway');

svc.route('POST', '/orders', 'orders.place', async (rc, body) => {
  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length === 0) throw new ShopError('EMPTY_ORDER', 400, 'an order needs at least one item');

  const entry = { orderId: rc.orderId, corr: rc.corr, items, cents: 0, status: 'placing', placedAt: Date.now() };
  recordOrder(entry);
  try {
    await rc.call('auth', 'auth.verify', { token: 'demo-token' });
    const created = await rc.call('order', 'orders.create', { items, customer: body.customer });
    entry.cents = created.cents;
    // The kitchen may already have reported ready; only move on from 'placing'.
    if (entry.status === 'placing') entry.status = 'brewing';
  } catch (e) {
    entry.status = 'failed';
    entry.code = e.code;
    e.extra = { orderId: rc.orderId, corr: rc.corr };
    throw e;
  }
  rc.replyStatus = 201;
  return { orderId: rc.orderId, corr: rc.corr, cents: entry.cents, status: entry.status };
}, {
  // The gateway starts the world: new order id, and the switches as they are right now.
  prepare: rc => { rc.orderId = newOrderId(); rc.chaos = enabledChaos(); rc.from = 'client'; },
});

svc.raw('GET', '/orders', (req, res, url) => {
  const ids = url.searchParams.get('ids');
  sendJson(res, 200, listOrders(Number(url.searchParams.get('limit')) || 100, ids ? new Set(ids.split(',')) : null));
});

svc.raw('GET', '/menu', async (req, res) => {
  const upstream = await fetch(`http://127.0.0.1:${portOf('menu')}/items`);
  sendJson(res, upstream.status, await upstream.json());
});

svc.raw('GET', '/chaos', (req, res) => sendJson(res, 200, getChaos()));
svc.raw('POST', '/chaos', async (req, res) => sendJson(res, 200, setChaos(await readJson(req))));

svc.raw('POST', '/rush', async (req, res) => {
  const body = await readJson(req);
  const count = Math.min(Math.max(Number(body.count) || 500, 1), 800);
  const started = startRush(count, Math.min(Number(body.concurrency) || 20, 50));
  sendJson(res, started ? 202 : 409, { started, ...rushStatus() });
});
svc.raw('GET', '/rush', (req, res) => sendJson(res, 200, rushStatus()));

svc.raw('POST', '/settlement/run', async (req, res) => {
  const upstream = await fetch(`http://127.0.0.1:${portOf('settlement')}/run`, { method: 'POST' });
  sendJson(res, upstream.status, await upstream.json());
});

svc.raw('POST', '/reset', (req, res) => { resetOrders(); sendJson(res, 200, { ok: true }); });

svc.raw('POST', '/internal/status', async (req, res) => {
  const { orderId, ready } = await readJson(req);
  sendJson(res, 200, { found: setStatus(orderId, ready ? 'ready' : 'failed') });
});

svc.listen();
