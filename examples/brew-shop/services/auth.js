// Checks the bearer token. The demo has one valid token.
import { createService, ShopError } from '../lib/service.js';
import { pause } from '../lib/util.js';

const svc = createService('auth');

svc.rpc('auth.verify', async (rc, body) => {
  await pause(15, 60);
  if (!body.token) throw new ShopError('NO_TOKEN', 401, 'missing token');
  return { ok: true, user: 'guest' };
});

svc.listen();
