import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildBatchRecord, buildRecord, createLogger, formatDmy } from '../lib/log.js';

const ctx = { corr: 'c1', from: 'order', up: 'payment.charge', op: 'payment.charge', k: 'srv', try: 1 };

test('a service record has exactly the odd schema', () => {
  const rec = buildRecord({ t: 1765372800123456, lvl: 30, svc: 'payment', inst: 'payment-7f9c', ctx, msg: 'hi', orderId: 'A-1', err: null });
  assert.deepEqual(Object.keys(rec), ['@t', 'lvl', 'svc', 'ctx', 'msg', 'order.id', 'err']);
  assert.equal(rec['@t'], 1765372800123456); // epoch MICROseconds
  assert.equal(typeof rec.lvl, 'number');
  assert.deepEqual(rec.svc, { n: 'payment', inst: 'payment-7f9c' });
  assert.deepEqual(Object.keys(rec.ctx), ['corr', 'from', 'up', 'op', 'k', 'try']);
  assert.equal(rec['order.id'], 'A-1'); // a literal dotted key, not a nested object
  assert.equal(rec.err, null);
  assert.equal('fin' in rec, false);
  assert.equal('spanId' in rec || 'span_id' in rec, false);
});

test('errors carry a code, fin and peer are optional', () => {
  const rec = buildRecord({ t: 1, lvl: 50, svc: 'payment', inst: 'i', ctx, msg: 'x', err: { code: 'CARD_DECLINED', message: 'ignored' }, fin: 2, peer: 'card-network' });
  assert.deepEqual(rec.err, { code: 'CARD_DECLINED' });
  assert.equal(rec.fin, 2);
  assert.equal(rec['peer.service'], 'card-network');
  assert.equal('order.id' in rec, false); // omitted when there is no order
});

test('the logger appends one JSON line per record with a microsecond clock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'brew-rec-'));
  process.env.BREW_LOG_DIR = dir;
  try {
    const logger = createLogger('auth');
    logger.write({ lvl: 30, msg: 'a', ctx });
    logger.write({ lvl: 40, msg: 'b', ctx });
    const lines = readFileSync(join(dir, 'auth.ndjson'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].svc.n, 'auth');
    assert.match(lines[0].svc.inst, /^auth-[0-9a-f]{4}$/);
    assert.ok(lines[0]['@t'] > 1e15 && lines[0]['@t'] < 1e16, 'microsecond epoch');
    assert.ok(Math.abs(lines[0]['@t'] / 1000 - Date.now()) < 5000);
    assert.ok(lines[1]['@t'] >= lines[0]['@t']);
  } finally {
    delete process.env.BREW_LOG_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a batch record uses job ids, DD/MM/YYYY strings and a return code', () => {
  const rec = buildBatchRecord({
    run: 'SETL-1', id: 'J02', up: 'J01', unit: 'EXTRACT', step: 'extract-orders', rc: 0, msg: 'ok',
    start: new Date(Date.UTC(2026, 11, 10, 23, 0, 1, 250)), end: new Date(Date.UTC(2026, 11, 10, 23, 0, 2, 5)),
  });
  assert.deepEqual(rec.job, { id: 'J02', up: 'J01' });
  assert.equal(rec.when, '10/12/2026 23:00:01.250');
  assert.equal(rec.done, '10/12/2026 23:00:02.005');
  assert.equal(rec.rc, 0);
  assert.equal(formatDmy(new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 6))), '02/01/2026 03:04:05.006');
});
