// The ops console: the internal page, the built library, the LOG COLLECTOR it reads and the
// gateway's control routes. The shop has no access to any of it.
//
//   /  /jobs  /controls     the three pages; other static files of web/ops/ (and web/shared/)
//   /lib/*                   the repo's built dist/ (npm run build first)
//   /api/ops/*               proxied to the gateway: /orders, /chaos, /rush, /settlement/run
//   GET    /api/logs[/orders|/settlement]?...  whole traces as a JSON array of log records, oldest first.
//                            Query parameters: see query.js (dataset, limit, @tFrom, @tTo,
//                            svc.n, hasError, order.id, ctx.corr, ...)
//   GET    /api/tail?n=20    the last n raw log lines of all files, newest last (JSON array of strings)
//   POST   /api/insights-advice  the AI analysis of the Insights panel (advice.js)
//   DELETE /api/logs         empties all log files and the gateway's order list

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logDir } from '../lib/log.js';
import { createAdvice } from './advice.js';
import { fail, fetchGateway, listenApp, proxyRoute, sendJson, serveFrom } from './common.js';
import { createLogStore } from './logstore.js';
import { parseQuery, selectRecords, timeOf } from './query.js';
import { serveStatic } from './static.js';

const here = dirname(fileURLToPath(import.meta.url));
const ROOTS = [resolve(here, 'ops'), resolve(here, 'shared')];
const DIST_DIR = resolve(here, '..', '..', '..', 'dist');
const store = createLogStore(logDir());

function handleLogs(req, res, url, dataset) {
  if (req.method === 'DELETE') {
    store.reset();
    fetchGateway('/reset', { method: 'POST' }).catch(() => {});
    return sendJson(res, 200, { ok: true });
  }
  const query = parseQuery(url.searchParams);
  // The dataset comes from the path: the library appends filter params with "?", so a
  // data-url that already has a query string would break.
  if (dataset) query.dataset = dataset;
  // One whole trace asked for by its id (the recent-orders panel): a lookup instead of a scan.
  const traceId = url.searchParams.getAll('ctx.corr').concat(url.searchParams.getAll('run'));
  const exact = traceId.length === 1 ? store.trace(traceId[0]) : [];
  const source = exact.length > 0 ? exact : store.load(query.dataset);
  const records = source.map(entry => entry.rec);
  sendJson(res, 200, selectRecords(records, query));
}

function handleTail(res, url) {
  const n = Math.min(Math.max(Number(url.searchParams.get('n')) || 20, 1), 500);
  const entries = store.tail().sort((a, b) => timeOf(a.rec) - timeOf(b.rec));
  sendJson(res, 200, entries.slice(-n).map(entry => entry.raw));
}

/** The pages that are not index.html. */
const PAGES = { '/jobs': '/jobs.html', '/controls': '/controls.html' };
const advice = createAdvice();

/**
 * Every API route answers only requests to localhost (no DNS rebinding); a request that changes
 * something must also come from this server's own pages (no cross-site form or no-cors fetch).
 */
function apiRefused(req) {
  const host = String(req.headers.host ?? '');
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)) return 'Only requests to localhost are answered.';
  if (req.method === 'GET' || req.method === 'HEAD') return null;
  const { origin } = req.headers;
  if (origin !== undefined && origin !== `http://${host}`) return 'Only pages of this server may ask.';
  if (req.method === 'POST' && !/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return 'The body must be application/json.';
  return null;
}

listenApp('ops', (req, res, url, pathname) => {
  if (pathname.startsWith('/api/')) {
    const refused = apiRefused(req);
    if (refused) return sendJson(res, 403, { err: { code: 'FORBIDDEN', message: refused } });
  }
  if (pathname === '/api/insights-advice') {
    if (req.method === 'POST') advice.handle(req, res).catch(e => fail(res, e));
    else res.writeHead(405, { allow: 'POST' }).end('POST only');
    return;
  }
  if (pathname === '/api/logs') return handleLogs(req, res, url);
  if (pathname === '/api/logs/orders' || pathname === '/api/logs/settlement') return handleLogs(req, res, url, pathname.slice('/api/logs/'.length));
  if (pathname === '/api/tail') return handleTail(res, url);
  if (proxyRoute(req, res, url, pathname, { prefix: '/api/ops/', allowed: ['/orders', '/chaos', '/rush', '/settlement/run'] })) return;
  if (pathname.startsWith('/lib/')) {
    if (!serveStatic(DIST_DIR, pathname.slice('/lib'.length), res)) res.writeHead(404).end('not built? run: npm run build');
    return;
  }
  serveFrom(ROOTS, PAGES[pathname] ?? pathname, res);
});
