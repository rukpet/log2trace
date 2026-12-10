// RequestContext: what a handler works with. It knows the correlation id, who
// called, and how to log and call other services so that the log lines carry the
// right ctx. Handlers never build log records themselves.

import { portOf } from './ports.js';
import { LEVEL } from './log.js';
import { encodeChaos } from './chaos.js';

/** An expected failure with a stable code (becomes `err.code` in the logs). */
export class ShopError extends Error {
  constructor(code, status = 500, message = code, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

export class RequestContext {
  /** @param f {{svc, logger, corr, orderId, from, up, op, k, try, chaos}} */
  constructor(f) {
    Object.assign(this, f);
  }

  /** Log a line of the span this context is. */
  log(lvl, msg, extra = {}) {
    this.write({ corr: this.corr, from: this.from, up: this.up, op: this.op, k: this.k, try: this.try }, lvl, msg, extra);
  }

  write(ctx, lvl, msg, extra = {}) {
    this.logger.write({ lvl, msg, ctx, orderId: this.orderId, ...extra });
  }

  /**
   * Run `fn` as a span of its own that hangs under this one: a start line, a
   * finish line, and an error line (rethrown) if it fails.
   * `kind` is cli (outgoing call), pub (publish) or int (internal step).
   */
  async span({ op, kind, tryNo = this.try ?? 1, peer, what = op }, fn) {
    const ctx = { corr: this.corr, from: this.svc, up: this.op, op, k: kind, try: tryNo };
    const started = performance.now();
    this.write(ctx, LEVEL.info, `${what} started`, { peer });
    try {
      const result = await fn();
      this.write(ctx, LEVEL.info, `${what} finished in ${Math.round(performance.now() - started)} ms`, { peer });
      return result;
    } catch (e) {
      const code = e.code ?? 'ERROR';
      this.write(ctx, LEVEL.error, `${what} failed: ${e.message}`, { peer, err: { code } });
      throw e;
    }
  }

  /** POST to another service's op. Logs a client span on this side; the callee logs its own server span. */
  call(to, op, body, { tryNo = 1 } = {}) {
    return this.span({ op, kind: 'cli', tryNo, what: `call ${to} ${op}` }, async () => {
      let response;
      try {
        response = await fetch(`http://127.0.0.1:${portOf(to)}/${op}`, {
          method: 'POST',
          headers: this.headers(tryNo),
          body: JSON.stringify(body ?? {}),
        });
      } catch {
        throw new ShopError('UNREACHABLE', 502, `${to} is not reachable`);
      }
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new ShopError(payload.err?.code ?? `HTTP_${response.status}`, response.status, payload.err?.message ?? 'call failed');
      }
      return payload;
    });
  }

  /** Publish a message to the queue of another service (producer span). Replies as soon as it is queued. */
  publish(to, op, body) {
    return this.span({ op, kind: 'pub', what: `publish ${op}` }, async () => {
      const response = await fetch(`http://127.0.0.1:${portOf(to)}/queue`, {
        method: 'POST',
        headers: this.headers(1),
        body: JSON.stringify({ ...body, op }),
      });
      if (!response.ok) throw new ShopError('QUEUE_REJECTED', 502, 'queue did not accept the message');
    });
  }

  headers(tryNo) {
    return {
      'content-type': 'application/json',
      'x-corr': this.corr,
      'x-from': this.svc,
      'x-order': this.orderId ?? '',
      'x-try': String(tryNo),
      'x-chaos': encodeChaos(this.chaos),
    };
  }
}
