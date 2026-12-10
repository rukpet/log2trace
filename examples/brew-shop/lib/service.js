// A tiny JSON-over-HTTP service: routes, request contexts and the server span log.
//
//   const svc = createService('auth');
//   svc.rpc('auth.verify', async (rc, body) => ({ ok: true }));   // POST /auth.verify
//   svc.listen();
//
// Every rpc/route handler is a server span: "<op> received" ... "<op> done" (or an
// error line). With { single: true } the span is ONE line written at the end that
// carries its own start (@t) and end (fin), like a service that logs after the fact.

import http from 'node:http';
import { createLogger, LEVEL } from './log.js';
import { portOf } from './ports.js';
import { RequestContext, ShopError } from './context.js';
import { decodeChaos } from './chaos.js';
import { exitWithParent } from './lifecycle.js';
import { nowMicros, randomId } from './util.js';

export { ShopError };

export function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try { resolve(text ? JSON.parse(text) : {}); } catch { reject(new ShopError('BAD_JSON', 400, 'body is not JSON')); }
    });
    req.on('error', reject);
  });
}

export function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

export function createService(name) {
  const logger = createLogger(name);
  const routes = new Map(); // "METHOD /path" -> (req, res, url) => Promise

  /** Context of the span a request starts, built from the headers the caller sent. */
  function contextOf(req, op, kind) {
    const h = req.headers;
    return new RequestContext({
      svc: name,
      logger,
      corr: h['x-corr'] || randomId('c', 4),
      orderId: h['x-order'] || '',
      from: h['x-from'] || 'client',
      up: op,
      op,
      k: kind,
      try: Number(h['x-try'] || 1),
      chaos: decodeChaos(h['x-chaos']),
    });
  }

  /** An untraced route: gets (req, res, url) and answers itself. */
  function raw(method, path, handler) {
    routes.set(`${method} ${path}`, handler);
  }

  /** A traced route. The handler returns the JSON reply; rc.replyStatus overrides 200. */
  function route(method, path, op, handler, { single = false, prepare } = {}) {
    raw(method, path, async (req, res) => {
      const rc = contextOf(req, op, 'srv');
      rc.replyStatus = 200;
      prepare?.(rc);
      const started = nowMicros();
      try {
        const body = await readJson(req);
        if (!single) rc.log(LEVEL.info, `${op} received`);
        const reply = await handler(rc, body);
        rc.log(LEVEL.info, single ? `${op} handled` : `${op} done`, single ? { t: started, fin: nowMicros() } : {});
        sendJson(res, rc.replyStatus, reply ?? {});
      } catch (e) {
        const err = e instanceof ShopError ? e : new ShopError('INTERNAL', 500, e.message);
        rc.log(LEVEL.error, `${op} failed: ${err.message}`, { err: { code: err.code }, ...(single ? { t: started, fin: nowMicros() } : {}) });
        sendJson(res, err.status, { err: { code: err.code, message: err.message }, ...err.extra });
      }
    });
  }

  const rpc = (op, handler, options) => route('POST', `/${op}`, op, handler, options);

  function listen() {
    exitWithParent();
    raw('GET', '/health', (req, res) => sendJson(res, 200, { ok: true, service: name }));
    const server = http.createServer(async (req, res) => {
      if (!req.url.startsWith('/')) return sendJson(res, 400, { err: { code: 'BAD_REQUEST', message: req.url } });
      const url = new URL(req.url, 'http://localhost');
      const handler = routes.get(`${req.method} ${url.pathname}`);
      if (!handler) return sendJson(res, 404, { err: { code: 'NOT_FOUND', message: `${req.method} ${url.pathname}` } });
      try {
        await handler(req, res, url);
      } catch (e) {
        if (!res.headersSent) sendJson(res, e.status ?? 500, { err: { code: e.code ?? 'INTERNAL', message: e.message } });
      }
    });
    const port = portOf(name);
    server.on('error', e => {
      console.error(e.code === 'EADDRINUSE' ? `port ${port} is already in use` : e.message);
      process.exit(1);
    });
    server.listen(port, '127.0.0.1', () => console.log(`listening on ${port}`));
    return server;
  }

  return { name, logger, contextOf, raw, route, rpc, listen };
}
