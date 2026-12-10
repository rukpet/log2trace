// Sends the "your coffee is ready" message. Logs ONE line per request that carries
// both its start (@t) and its end (fin), so the library needs `end-time-field` for it.
import { createService } from '../lib/service.js';
import { pause } from '../lib/util.js';

const svc = createService('notify');

svc.rpc('notify.send', async (rc, body) => {
  await pause(40, 140);
  return { sent: true, to: body.orderId };
}, { single: true });

svc.listen();
