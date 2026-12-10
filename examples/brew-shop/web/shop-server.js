// The shop: the customer-facing page and its API. Nothing else is served here.
//
//   /             static files of web/shop/ (and web/shared/)
//   /api/shop/*   proxied to the gateway: only /menu and /orders, and GET /orders only with ?ids=

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listenApp, proxyRoute, serveFrom } from './common.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOTS = [resolve(here, 'shop'), resolve(here, 'shared')];

/**
 * A customer lists only the orders they name: GET /orders needs `ids` (at most 50), and nothing
 * else of the query is passed on. Placing an order (POST) takes no query at all.
 */
function customerQuery(search, path, req) {
  if (path !== '/orders' || req.method !== 'GET') return '';
  const ids = (new URLSearchParams(search).get('ids') ?? '').split(',').filter(Boolean).slice(0, 50);
  return ids.length > 0 ? `?ids=${encodeURIComponent(ids.join(','))}` : null;
}

listenApp('shop', (req, res, url, pathname) => {
  if (proxyRoute(req, res, url, pathname, { prefix: '/api/shop/', allowed: ['/menu', '/orders'], query: customerQuery })) return;
  serveFrom(ROOTS, pathname, res);
});
