// End to end: the real processes talk over HTTP, write real log files, and the real
// library (dist/core.js) turns those logs into span trees.
import { strict as assert } from 'node:assert';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { ORDERS_MAPPING } from '../web/public/mappings.js';
import { describeSpans, loadTransform, readLogs } from './tree.js';
import { startShop, waitFor } from './harness.js';

// Library SpanKind values
const [INTERNAL, SERVER, CLIENT, PRODUCER, CONSUMER] = [1, 2, 3, 4, 5];

let shop;
let transform;
const orders = {}; // name -> { corr, orderId, spans, logs }

before(async () => {
  transform = await loadTransform();
  shop = await startShop();
});
after(() => shop?.stop());

const chaos = patch => shop.shop('/chaos', { method: 'POST', body: patch });
const allOrders = async () => (await shop.shop('/orders')).body;
const statusOf = async orderId => (await allOrders()).find(o => o.orderId === orderId)?.status;

/** Spans of one order, read from the log files, as {id: span} plus the raw lines. */
function spansOf(corr) {
  const logs = readLogs(shop.logDir).filter(l => l.ctx?.corr === corr);
  const spans = describeSpans(transform(logs, ORDERS_MAPPING));
  return { logs, spans, byId: Object.fromEntries(spans.map(s => [s.id, s])) };
}

async function place(name, items) {
  const reply = await shop.shop('/orders', { method: 'POST', body: { items } });
  orders[name] = { reply };
  return reply;
}

test('a normal order: 201, brewing, then ready once the kitchen has finished', async () => {
  const reply = await place('normal', [{ id: 'latte', qty: 1 }, { id: 'espresso', qty: 2 }]);
  assert.equal(reply.status, 201);
  assert.equal(reply.body.status, 'brewing');
  assert.match(reply.body.orderId, /^A-/);
  await waitFor(async () => (await statusOf(reply.body.orderId)) === 'ready', { what: 'the kitchen to finish' });
});

test('declined card: 402 and nothing reaches the kitchen', async () => {
  await chaos({ declineCards: true });
  const reply = await place('declined', [{ id: 'mocha', qty: 1 }]);
  await chaos({ declineCards: false });
  assert.equal(reply.status, 402);
  assert.equal(reply.body.err.code, 'CARD_DECLINED');
  assert.equal(await statusOf(reply.body.orderId), 'failed');
});

test('flaky inventory: the order still succeeds after a retry', async () => {
  await chaos({ flakyInventory: true });
  const reply = await place('flaky', [{ id: 'espresso', qty: 1 }]);
  await chaos({ flakyInventory: false });
  assert.equal(reply.status, 201);
  await waitFor(async () => (await statusOf(reply.body.orderId)) === 'ready', { what: 'the kitchen to finish' });
});

test('normal order: every span hangs under the right parent', () => {
  const { spans, byId } = spansOf(orders.normal.reply.body.corr);
  const parents = Object.fromEntries(spans.map(s => [s.id, s.parent]));
  assert.deepEqual(parents, {
    'gateway/orders.place': null,
    'gateway/auth.verify': 'gateway/orders.place',
    'auth/auth.verify': 'gateway/auth.verify',
    'gateway/orders.create': 'gateway/orders.place',
    'order/orders.create': 'gateway/orders.create',
    'order/menu.price': 'order/orders.create',
    'menu/menu.price': 'order/menu.price',
    'order/inventory.reserve': 'order/orders.create',
    'inventory/inventory.reserve': 'order/inventory.reserve',
    'order/loyalty.lookup': 'order/orders.create',
    'loyalty/loyalty.lookup': 'order/loyalty.lookup',
    'order/payment.charge': 'order/orders.create',
    'payment/payment.charge': 'order/payment.charge',
    'payment/card.authorize': 'payment/payment.charge',
    'order/kitchen.brew': 'order/orders.create',
    'kitchen/kitchen.brew': 'order/kitchen.brew',
    'kitchen/grind': 'kitchen/kitchen.brew',
    'kitchen/extract': 'kitchen/kitchen.brew',
    'kitchen/steam-milk': 'kitchen/kitchen.brew',
    'kitchen/notify.send': 'kitchen/kitchen.brew',
    'notify/notify.send': 'kitchen/notify.send',
  });
  assert.ok(spans.every(s => !s.error), 'no span is an error');

  // kinds come from ctx.k
  assert.equal(byId['gateway/orders.place'].kind, SERVER);
  assert.equal(byId['gateway/auth.verify'].kind, CLIENT);
  assert.equal(byId['order/kitchen.brew'].kind, PRODUCER);
  assert.equal(byId['kitchen/kitchen.brew'].kind, CONSUMER);
  assert.equal(byId['kitchen/grind'].kind, INTERNAL);
});

test('normal order: inventory and loyalty run in parallel; the kitchen works after the reply', () => {
  const { byId } = spansOf(orders.normal.reply.body.corr);
  const inv = byId['order/inventory.reserve'];
  const loy = byId['order/loyalty.lookup'];
  assert.ok(inv.start < loy.end && loy.start < inv.end, 'the two calls overlap in time');
  assert.ok(byId['kitchen/kitchen.brew'].end > byId['gateway/orders.place'].end, 'brewing outlasts the HTTP reply');
});

test('normal order: the one-line notify span lasts from @t to fin', () => {
  const { logs, byId } = spansOf(orders.normal.reply.body.corr);
  const lines = logs.filter(l => l.svc.n === 'notify');
  assert.equal(lines.length, 1);
  assert.equal(byId['notify/notify.send'].logs, 1);
  const expected = BigInt(lines[0].fin - lines[0]['@t']) * 1000n; // micros -> nanos
  assert.ok(expected > 0n);
  assert.equal(byId['notify/notify.send'].end - byId['notify/notify.send'].start, expected);
});

test('normal order: the card network is a peer client span', () => {
  const { logs } = spansOf(orders.normal.reply.body.corr);
  assert.ok(logs.some(l => l['peer.service'] === 'card-network' && l.ctx.k === 'cli'));
});

test('declined card: error status all the way up, no kitchen', () => {
  const { spans, byId } = spansOf(orders.declined.reply.body.corr);
  const errors = spans.filter(s => s.error).map(s => s.id).sort();
  assert.deepEqual(errors, [
    'gateway/orders.create', 'gateway/orders.place', 'order/orders.create',
    'order/payment.charge', 'payment/card.authorize', 'payment/payment.charge',
  ]);
  assert.ok(!byId['gateway/auth.verify'].error);
  assert.ok(!spans.some(s => s.id.startsWith('kitchen/') || s.id.startsWith('notify/') || s.id === 'order/kitchen.brew'));
  assert.equal(byId['payment/card.authorize'].parent, 'payment/payment.charge');
});

test('flaky inventory: the retry is a second, separate span', () => {
  const { spans, byId, logs } = spansOf(orders.flaky.reply.body.corr);
  for (const side of ['order', 'inventory']) {
    assert.ok(byId[`${side}/inventory.reserve`].error, `${side} attempt 1 failed`);
    assert.ok(!byId[`${side}/inventory.reserve#2`].error, `${side} attempt 2 succeeded`);
  }
  assert.equal(byId['inventory/inventory.reserve'].parent, 'order/inventory.reserve');
  assert.equal(byId['inventory/inventory.reserve#2'].parent, 'order/inventory.reserve#2');
  assert.equal(byId['order/inventory.reserve#2'].parent, 'order/orders.create');
  assert.ok(byId['order/inventory.reserve#2'].start >= byId['order/inventory.reserve'].end, 'attempts run one after the other');
  assert.ok(logs.some(l => l.lvl === 40 && l.svc.n === 'order'), 'the retry is logged as a warning');
  assert.ok(!byId['gateway/orders.place'].error);
  assert.equal(spans.filter(s => s.id.startsWith('inventory/')).length, 2);
});

test('the collector returns whole traces over HTTP', async () => {
  const query = async q => (await fetch(shop.web(`/api/logs?${q}`))).json();
  const corr = orders.normal.reply.body.corr;
  const own = readLogs(shop.logDir).filter(l => l.ctx.corr === corr);

  const byCorr = await query(`ctx.corr=${corr}`);
  assert.equal(byCorr.length, own.length);
  assert.ok(byCorr.every(l => l.ctx.corr === corr));

  const byKitchen = await query('svc.n=kitchen');
  const traces = new Set(byKitchen.map(l => l.ctx.corr));
  assert.ok(traces.has(corr) && !traces.has(orders.declined.reply.body.corr), 'declined order never reached the kitchen');
  assert.ok(byKitchen.some(l => l.svc.n === 'gateway'), 'lines of other services come along');

  const errors = new Set((await query('hasError=true')).map(l => l.ctx.corr));
  assert.ok(errors.has(orders.declined.reply.body.corr) && errors.has(orders.flaky.reply.body.corr) && !errors.has(corr));

  const byOrder = await query(`order.id=${orders.declined.reply.body.orderId}`);
  assert.deepEqual([...new Set(byOrder.map(l => l.ctx.corr))], [orders.declined.reply.body.corr]);

  assert.equal((await query('limit=1').then(r => new Set(r.map(l => l.ctx.corr)))).size, 1);
  assert.deepEqual(await query('dataset=settlement'), []);

  const tail = await (await fetch(shop.web('/api/tail?n=5'))).json();
  assert.equal(tail.length, 5);
  assert.ok(tail.every(line => JSON.parse(line)['@t']));
});

test('the web server serves the built library and refuses path traversal', async () => {
  assert.equal((await fetch(shop.web('/lib/core.js'))).status, 200);
  // fetch() would tidy "..", so send the raw path
  const status = path => new Promise(resolve => {
    http.get({ host: '127.0.0.1', port: shop.base, path }, res => { res.resume(); resolve(res.statusCode); });
  });
  assert.equal(await status('/lib/%2e%2e/package.json'), 403);
  assert.equal(await status('/lib/..%2f..%2fpackage.json'), 403);
  assert.equal(await status('/%2e%2e/%2e%2e/package.json'), 403);
});

test('DELETE /api/logs empties the logs and the order list', async () => {
  assert.equal((await fetch(shop.web('/api/logs'), { method: 'DELETE' })).status, 200);
  assert.deepEqual(await (await fetch(shop.web('/api/logs'))).json(), []);
  await waitFor(async () => (await allOrders()).length === 0, { what: 'the order list to clear' });
});
