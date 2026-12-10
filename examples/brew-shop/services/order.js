// Creates an order: price it, reserve stock and look up loyalty in PARALLEL (stock is
// retried once if it fails), charge the card, then publish to the kitchen queue and reply.
// A declined card stops the order before anything reaches the kitchen.
import { createService } from '../lib/service.js';
import { LEVEL } from '../lib/log.js';
import { pause } from '../lib/util.js';

const svc = createService('order');
const MAX_TRIES = 3;

/** Each attempt is its own client span (try 1, try 2 ...). */
async function reserveWithRetry(rc, items) {
  for (let tryNo = 1; ; tryNo++) {
    try {
      return await rc.call('inventory', 'inventory.reserve', { items }, { tryNo });
    } catch (e) {
      if (tryNo >= MAX_TRIES || e.status < 500) throw e;
      rc.log(LEVEL.warn, `inventory attempt ${tryNo} failed (${e.code}), retrying`);
      await pause(80, 160);
    }
  }
}

svc.rpc('orders.create', async (rc, body) => {
  await pause(10, 30);
  const { items, customer } = body;
  const priced = await rc.call('menu', 'menu.price', { items });

  const [stock, loyalty] = await Promise.allSettled([
    reserveWithRetry(rc, items),
    rc.call('loyalty', 'loyalty.lookup', { customer }),
  ]);
  if (stock.status === 'rejected') throw stock.reason;
  const discountPct = loyalty.status === 'fulfilled' ? loyalty.value.discountPct : 0;
  const cents = Math.round(priced.subtotalCents * (100 - discountPct) / 100);

  try {
    await rc.call('payment', 'payment.charge', { cents });
  } catch (e) {
    rc.log(LEVEL.error, `payment failed (${e.code}), order dropped`);
    throw e;
  }

  await rc.publish('kitchen', 'kitchen.brew', { items });
  rc.replyStatus = 201;
  return { cents, discountPct };
});

svc.listen();
