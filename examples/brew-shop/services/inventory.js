// Reserves stock. With the "flaky inventory" switch the FIRST attempt of every
// order fails with a lock timeout (the order service then retries).
import { createService, ShopError } from '../lib/service.js';
import { pause } from '../lib/util.js';

const svc = createService('inventory');
const stock = new Map(); // id -> reserved so far (just to have some state)

svc.rpc('inventory.reserve', async (rc, body) => {
  await pause(40, 120);
  if (rc.chaos.has('flakyInventory') && rc.try === 1) {
    await pause(60, 150);
    throw new ShopError('LOCK_TIMEOUT', 503, 'stock row is locked, try again');
  }
  for (const { id, qty = 1 } of body.items ?? []) stock.set(id, (stock.get(id) ?? 0) + qty);
  return { reserved: true };
});

svc.listen();
