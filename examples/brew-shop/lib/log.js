// The only place that shapes log records and writes them to disk.
//
// Service record (one JSON object per line, in logs/<service>.ndjson):
//   {"@t":1765372800123456,"lvl":30,"svc":{"n":"payment","inst":"payment-7f9c"},
//    "ctx":{"corr":"c9f2a1","from":"order","up":"payment.charge","op":"payment.charge","k":"srv","try":1},
//    "msg":"payment.charge received","order.id":"A-7QK2-0001","err":null}
//
//   @t   epoch MICROseconds        lvl  30 info / 40 warn / 50 error
//   ctx.corr  correlation id       ctx.from  service that owns the enclosing span (the caller)
//   ctx.up    op of the enclosing span   ctx.op  what this span is   ctx.k  srv|cli|pub|sub|int
//   ctx.try   attempt number       err  null or {code}     fin  optional end time (epoch micros)
//
// There is no span id anywhere: the library groups lines by (service, op, try) and
// finds the parent from (from, up). See web/public/mappings.js.

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nowMicros, randomId } from './util.js';

export const LEVEL = { info: 30, warn: 40, error: 50 };

export function logDir() {
  return process.env.BREW_LOG_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'logs');
}

/** Build one service record. `t` and `fin` are epoch microseconds. */
export function buildRecord({ t, lvl, svc, inst, ctx, msg, orderId, err, fin, peer }) {
  const record = {
    '@t': t,
    lvl,
    svc: { n: svc, inst },
    ctx: { corr: ctx.corr, from: ctx.from, up: ctx.up, op: ctx.op, k: ctx.k, try: ctx.try },
    msg,
  };
  if (orderId) record['order.id'] = orderId;
  if (peer) record['peer.service'] = peer; // lets the library show an uninstrumented peer
  record.err = err ? { code: err.code } : null;
  if (fin) record.fin = fin;
  return record;
}

/** "DD/MM/YYYY hh:mm:ss.SSS" in UTC, the way the legacy batch system writes time. */
export function formatDmy(date) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(date.getUTCDate())}/${p(date.getUTCMonth() + 1)}/${date.getUTCFullYear()} ` +
    `${p(date.getUTCHours())}:${p(date.getUTCMinutes())}:${p(date.getUTCSeconds())}.${p(date.getUTCMilliseconds(), 3)}`;
}

/** One line of the legacy settlement batch: its own ids, string timestamps, return code. */
export function buildBatchRecord({ run, id, up, start, end, unit, step, rc, msg }) {
  return {
    run,
    job: { id, up },
    when: formatDmy(start),
    done: formatDmy(end),
    unit,
    step,
    rc,
    msg,
  };
}

export function createLogger(name) {
  const dir = logDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.ndjson`);
  const inst = `${name}-${randomId('', 2)}`;
  const append = record => appendFileSync(file, JSON.stringify(record) + '\n');

  return {
    inst,
    append,
    /** Write a service record; `t` defaults to now. */
    write(fields) {
      append(buildRecord({ t: nowMicros(), svc: name, inst, ...fields }));
    },
  };
}
