// Looks up loyalty points. Called in parallel with inventory.
import { createService } from '../lib/service.js';
import { pause } from '../lib/util.js';

const svc = createService('loyalty');

svc.rpc('loyalty.lookup', async (rc, body) => {
  await pause(30, 100);
  const points = 40 + Math.floor(Math.random() * 400);
  return { customer: body.customer ?? 'guest', points, discountPct: points > 300 ? 10 : 0 };
});

svc.listen();
