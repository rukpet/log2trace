// The collector's query logic on fixture records: filters and WHOLE traces.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildBatchRecord, buildRecord } from '../lib/log.js';
import { getPath, parseQuery, parseQueryTime, selectRecords } from '../web/query.js';
import { resolveInside } from '../web/static.js';

const T0 = Date.UTC(2026, 11, 10, 10, 0, 0); // ms

/** One fixture line: service, minutes after T0, and options. */
function line(corr, svc, minute, { orderId, code, lvl = code ? 50 : 30, msg = `${svc} line` } = {}) {
  const ctx = { corr, from: 'x', up: 'op', op: 'op', k: 'srv', try: 1 };
  return buildRecord({ t: (T0 + minute * 60_000) * 1000, lvl, svc, inst: svc, ctx, msg, orderId, err: code ? { code } : null });
}

// Three traces: A (10:00-10:01, ok), B (10:10, has an error in payment), C (10:20, kitchen).
const records = [
  line('A', 'gateway', 0, { orderId: 'A-1001' }), line('A', 'payment', 0.5, { orderId: 'A-1001' }), line('A', 'auth', 1, { orderId: 'A-1001' }),
  line('B', 'gateway', 10, { orderId: 'A-2002' }), line('B', 'payment', 10.2, { orderId: 'A-2002', code: 'CARD_DECLINED' }),
  line('C', 'gateway', 20, { orderId: 'A-3003', msg: 'order received' }), line('C', 'kitchen', 20.5, { orderId: 'A-3003' }),
];

/** Corr ids of the traces in a result, in order of appearance. */
const corrs = result => [...new Set(result.map(r => r.ctx.corr))];
const run = query => selectRecords(records, parseQuery(new URLSearchParams(query)));

test('no filter returns every line, oldest first', () => {
  const result = run('');
  assert.equal(result.length, records.length);
  assert.deepEqual(result.map(r => r['@t']), [...result.map(r => r['@t'])].sort((a, b) => a - b));
});

test('a service filter returns whole traces, not just the matching lines', () => {
  const result = run('svc.n=kitchen');
  assert.deepEqual(corrs(result), ['C']);
  assert.equal(result.length, 2); // gateway + kitchen lines of C
  assert.ok(result.some(r => r.svc.n === 'gateway'));
});

test('a multiselect repeats the parameter: any of the services', () => {
  assert.deepEqual(corrs(run('svc.n=auth&svc.n=kitchen')), ['A', 'C']);
  assert.deepEqual(corrs(run('svc.n=auth')), ['A']);
  assert.deepEqual(corrs(run('svc.n=aut')), [], 'service names are matched exactly');
});

test('errors only: traces with an error line, whole', () => {
  const result = run('hasError=true');
  assert.deepEqual(corrs(result), ['B']);
  assert.equal(result.length, 2);
});

test('err.code: "true" is the errors checkbox, any other value matches the code exactly', () => {
  assert.deepEqual(corrs(run('err.code=true')), ['B']);
  assert.deepEqual(corrs(run('err.code=CARD_DECLINED')), ['B']);
  assert.deepEqual(corrs(run('err.code=OUT_OF_STOCK')), []);
});

test('time range on @t keeps traces that have a line inside it', () => {
  const iso = minutes => new Date(T0 + minutes * 60_000).toISOString();
  assert.deepEqual(corrs(run(`@tFrom=${iso(9)}&@tTo=${iso(11)}`)), ['B']);
  assert.deepEqual(corrs(run(`@tFrom=${iso(0.9)}`)), ['A', 'B', 'C']); // A has a line at minute 1
  assert.deepEqual(corrs(run(`@tTo=${iso(0.1)}`)), ['A']);
  // the datetime-range filter sends local time without a zone, and the same must parse
  const local = new Date(T0 + 10 * 60_000);
  const p = n => String(n).padStart(2, '0');
  const localText = `${local.getFullYear()}-${p(local.getMonth() + 1)}-${p(local.getDate())}T${p(local.getHours())}:${p(local.getMinutes())}:00.000`;
  assert.deepEqual(corrs(run(`@tFrom=${localText}&@tTo=${localText}`)), ['B']);
});

test('order id and correlation id are text filters', () => {
  assert.deepEqual(corrs(run('order.id=2002')), ['B']);
  assert.deepEqual(corrs(run('order.id=a-30')), ['C']);
  assert.deepEqual(corrs(run('ctx.corr=C')), ['C']);
  assert.deepEqual(corrs(run('msg=RECEIVED')), ['C']);
});

test('filters combine with AND, each satisfied by some line of the trace', () => {
  assert.deepEqual(corrs(run('svc.n=payment&hasError=true')), ['B']);
  assert.deepEqual(corrs(run('svc.n=kitchen&hasError=true')), []);
  // gateway line and kitchen line are different lines of C: both filters are met by the trace
  assert.deepEqual(corrs(run('svc.n=kitchen&order.id=3003')), ['C']);
});

test('limit keeps the newest traces', () => {
  assert.deepEqual(corrs(run('limit=1')), ['C']);
  assert.deepEqual(corrs(run('limit=2')), ['B', 'C']);
});

test('settlement logs: dataset, whenFrom and the unit filter on whole runs', () => {
  const step = (run, id, up, minute, rc = 0) => buildBatchRecord({
    run, id, up, unit: id === 'J01' ? 'LEDGER' : 'RECON', step: `s-${id}`, rc, msg: '',
    start: new Date(T0 + minute * 60_000), end: new Date(T0 + minute * 60_000 + 500),
  });
  const batch = [step('R1', 'J01', '', 0), step('R1', 'J02', 'J01', 0.1, 4), step('R2', 'J01', '', 30)];
  const q = query => selectRecords(batch, parseQuery(new URLSearchParams(query)));
  assert.equal(parseQuery(new URLSearchParams('dataset=settlement')).dataset, 'settlement');
  assert.equal(parseQuery(new URLSearchParams('')).dataset, 'orders');
  assert.equal(q('').length, 3);
  assert.deepEqual([...new Set(q('unit=RECON').map(r => r.run))], ['R1']);
  assert.deepEqual([...new Set(q('hasError=true').map(r => r.run))], ['R1']);
  assert.equal(q(`whenFrom=${new Date(T0 + 20 * 60_000).toISOString()}`).length, 1);
});

test('helpers: dotted paths and query times', () => {
  const rec = { 'order.id': 'A-1', ctx: { corr: 'c' }, 'a.b': { c: 1 } };
  assert.equal(getPath(rec, 'order.id'), 'A-1');
  assert.equal(getPath(rec, 'ctx.corr'), 'c');
  assert.equal(getPath(rec, 'a.b.c'), 1);
  assert.equal(getPath(rec, 'nope.x'), undefined);
  assert.equal(parseQueryTime('1765372800123'), 1765372800123);
  assert.equal(parseQueryTime('1765372800123456'), 1765372800123.456);
  assert.equal(parseQueryTime('2026-12-10T10:00:00Z'), T0);
});

test('static files cannot escape their folder', () => {
  const root = process.platform === 'win32' ? 'C:\\site' : '/site';
  assert.ok(resolveInside(root, '/index.html')?.endsWith('index.html'));
  assert.equal(resolveInside(root, '/../secret'), null);
  assert.equal(resolveInside(root, '/%2e%2e/secret'), null);
  assert.equal(resolveInside(root, '/a/../../secret'), null);
  assert.equal(resolveInside(root, '/%00'), null);
});
