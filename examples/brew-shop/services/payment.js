// Charges the card through an external "card-network" that is not a process of ours:
// payment only logs the client span to it (with peer.service so the library draws the peer).
import { createService, ShopError } from '../lib/service.js';
import { pause } from '../lib/util.js';

const svc = createService('payment');

svc.rpc('payment.charge', async (rc, body) => {
  await pause(20, 60);
  await rc.span({ op: 'card.authorize', kind: 'cli', peer: 'card-network', what: 'authorize on card-network' }, async () => {
    // "slow card network" adds seconds; normally it answers in a couple of hundred ms.
    await pause(rc.chaos.has('slowCard') ? 2200 : 120, rc.chaos.has('slowCard') ? 3400 : 350);
    if (rc.chaos.has('declineCards')) throw new ShopError('CARD_DECLINED', 402, 'card declined by issuer');
  });
  await pause(10, 30);
  return { charged: true, cents: body.cents, txn: `tx-${Math.floor(Math.random() * 1e6)}` };
});

svc.listen();
