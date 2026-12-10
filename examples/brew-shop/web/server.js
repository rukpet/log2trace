// Web server of the shop: the pages, the built library, a proxy to the gateway, and
// the LOG COLLECTOR the Ops console reads.
//
//   /                        static files of web/public/
//   /lib/*                   the repo's built dist/ (npm run build first)
//   /api/shop/*              proxied to the gateway (/api/shop/orders -> gateway /orders)
//   GET    /api/logs[/orders|/settlement]?...  whole traces as a JSON array of log records, oldest first.
//                            Query parameters: see query.js (dataset, limit, @tFrom, @tTo,
//                            svc.n, hasError, order.id, ctx.corr, ...)
//   GET    /api/tail?n=20    the last n raw log lines of all files, newest last (JSON array of strings)
//   DELETE /api/logs         empties all log files and the gateway's order list

import http from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { portOf } from '../lib/ports.js';
import { logDir } from '../lib/log.js';
import { exitWithParent } from '../lib/lifecycle.js';
import { createLogStore } from './logstore.js';
import { parseQuery, selectRecords, timeOf } from './query.js';
import { serveStatic } from './static.js';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = resolve(here, 'public');
const DIST_DIR = resolve(here, '..', '..', '..', 'dist');
const store = createLogStore(logDir());

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  res.end(text);
}

const gatewayUrl = path => `http://127.0.0.1:${portOf('gateway')}${path}`;

/** Forward the request to the gateway and relay its answer. */
async function proxyToGateway(req, res, path) {
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const upstream = await fetch(gatewayUrl(path), {
      method: req.method,
      headers: { 'content-type': req.headers['content-type'] ?? 'application/json' },
      body: hasBody ? Buffer.concat(chunks) : undefined,
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    if (res.headersSent) return void res.destroy();
    sendJson(res, 502, { err: { code: 'GATEWAY_DOWN', message: 'the gateway is not reachable' } });
  }
}

function handleLogs(req, res, url, dataset) {
  if (req.method === 'DELETE') {
    store.reset();
    fetch(gatewayUrl('/reset'), { method: 'POST' }).catch(() => {});
    return sendJson(res, 200, { ok: true });
  }
  const query = parseQuery(url.searchParams);
  // The dataset comes from the path: the library appends filter params with "?", so a
  // data-url that already has a query string would break.
  if (dataset) query.dataset = dataset;
  // One whole trace asked for by its id (the shop's per-order summary): a lookup instead of a scan.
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

function route(req, res) {
  if (!req.url.startsWith('/')) return void res.writeHead(400).end('bad request');
  const url = new URL(req.url, 'http://localhost');
  // Route on the raw path: `new URL` would quietly resolve "%2e%2e" and hide a traversal attempt.
  const pathname = req.url.split('?')[0];
  if (pathname === '/health') return sendJson(res, 200, { ok: true, service: 'web' });
  if (pathname === '/api/logs') return handleLogs(req, res, url);
  if (pathname === '/api/logs/orders' || pathname === '/api/logs/settlement') return handleLogs(req, res, url, pathname.slice('/api/logs/'.length));
  if (pathname === '/api/tail') return handleTail(res, url);
  if (pathname.startsWith('/api/shop/')) return void proxyToGateway(req, res, pathname.slice('/api/shop'.length) + url.search).catch(e => fail(res, e));
  if (pathname.startsWith('/lib/')) {
    if (!serveStatic(DIST_DIR, pathname.slice('/lib'.length), res)) res.writeHead(404).end('not built? run: npm run build');
    return;
  }
  if (!serveStatic(PUBLIC_DIR, pathname, res)) res.writeHead(404).end('not found');
}

/** Answer 500 instead of letting one bad request (a locked or vanished log file) end the process. */
function fail(res, error) {
  console.error(error?.stack ?? String(error));
  if (res.headersSent) return void res.destroy();
  sendJson(res, 500, { err: { code: 'INTERNAL', message: String(error?.message ?? error) } });
}

const server = http.createServer((req, res) => {
  try { route(req, res); } catch (e) { fail(res, e); }
});

exitWithParent();
server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `port ${portOf('web')} is already in use` : e.message);
  process.exit(1);
});
server.listen(portOf('web'), '127.0.0.1', () => console.log(`listening on ${portOf('web')}`));
