// What the two web servers (the shop and the ops console) have in common: JSON answers,
// the proxy to the gateway, static files from one or more folders, and the listen call.
import http from 'node:http';
import { portOf } from '../lib/ports.js';
import { exitWithParent } from '../lib/lifecycle.js';
import { serveStatic } from './static.js';

export function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  res.end(text);
}

const gatewayUrl = path => `http://127.0.0.1:${portOf('gateway')}${path}`;
export const fetchGateway = (path, init) => fetch(gatewayUrl(path), init);

/** Forward the request to the gateway and relay its answer. */
export async function proxyToGateway(req, res, path) {
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const upstream = await fetchGateway(path, {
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

/** Answer 500 instead of letting one bad request (a locked or vanished log file) end the process. */
export function fail(res, error) {
  console.error(error?.stack ?? String(error));
  if (res.headersSent) return void res.destroy();
  sendJson(res, 500, { err: { code: 'INTERNAL', message: String(error?.message ?? error) } });
}

/**
 * Proxy `<prefix><path>` to the gateway when `path` is one of `allowed`; false when it is not
 * this proxy's business. Each app lets through only the gateway routes it uses.
 */
export function proxyRoute(req, res, url, pathname, { prefix, allowed, query = search => search }) {
  if (!pathname.startsWith(prefix)) return false;
  const path = pathname.slice(prefix.length - 1);
  if (!allowed.includes(path)) return false;
  // `query` may rewrite the query string (or refuse with null) before it reaches the gateway.
  const search = query(url.search, path, req);
  if (search === null) {
    sendJson(res, 400, { err: { code: 'BAD_REQUEST' } });
    return true;
  }
  proxyToGateway(req, res, path + search).catch(e => fail(res, e));
  return true;
}

/** Serve `pathname` from the first of `roots` that has it (the app's own folder, then the shared one). */
export function serveFrom(roots, pathname, res) {
  if (!roots.some(root => serveStatic(root, pathname, res))) res.writeHead(404).end('not found');
}

/** Start one web server on the port of `name`; the process ends with its parent. */
export function listenApp(name, route) {
  const server = http.createServer((req, res) => {
    try {
      if (!req.url.startsWith('/')) return void res.writeHead(400).end('bad request');
      const url = new URL(req.url, 'http://localhost');
      // Route on the raw path: `new URL` would quietly resolve "%2e%2e" and hide a traversal attempt.
      const pathname = req.url.split('?')[0];
      if (pathname === '/health') return sendJson(res, 200, { ok: true, service: name });
      route(req, res, url, pathname);
    } catch (e) { fail(res, e); }
  });
  exitWithParent();
  server.on('error', e => {
    console.error(e.code === 'EADDRINUSE' ? `port ${portOf(name)} is already in use` : e.message);
    process.exit(1);
  });
  server.listen(portOf(name), '127.0.0.1', () => console.log(`${name} listening on ${portOf(name)}`));
}
