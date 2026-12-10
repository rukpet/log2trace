// The price list. `menu.price` totals an order; GET /items lists the menu (untraced).
import { createService, ShopError, sendJson } from '../lib/service.js';
import { pause } from '../lib/util.js';

const MENU = [
  { id: 'espresso', name: 'Espresso', cents: 280, milk: false },
  { id: 'americano', name: 'Americano', cents: 320, milk: false },
  { id: 'flat-white', name: 'Flat white', cents: 390, milk: true },
  { id: 'cappuccino', name: 'Cappuccino', cents: 400, milk: true },
  { id: 'latte', name: 'Latte', cents: 420, milk: true },
  { id: 'mocha', name: 'Mocha', cents: 460, milk: true },
  { id: 'matcha', name: 'Matcha latte', cents: 480, milk: true },
  { id: 'croissant', name: 'Croissant', cents: 350, milk: false },
];

const svc = createService('menu');

svc.raw('GET', '/items', (req, res) => sendJson(res, 200, MENU));

svc.rpc('menu.price', async (rc, body) => {
  await pause(20, 70);
  const lines = (body.items ?? []).map(({ id, qty = 1 }) => {
    const item = MENU.find(m => m.id === id);
    if (!item) throw new ShopError('UNKNOWN_ITEM', 400, `no such item: ${id}`);
    return { id, qty, cents: item.cents * qty };
  });
  return { lines, subtotalCents: lines.reduce((sum, l) => sum + l.cents, 0) };
});

svc.listen();
