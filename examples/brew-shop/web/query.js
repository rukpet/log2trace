// Query logic of the collector, kept free of HTTP and files so tests can feed it
// fixture records.
//
// Query parameters (all optional; they arrive the way the library's external filters send them):
//   dataset=orders|settlement   which logs (default orders)
//   limit=N                     at most N traces, newest first
//   @tFrom=, @tTo=              time range; ISO / datetime-local string or epoch number.
//                               (whenFrom/whenTo are accepted as the same thing)
//   svc.n=a&svc.n=b             services (multiselect repeats the param); exact, any of
//   hasError=true               traces with an error line (err.code set, lvl >= 50, or rc != 0)
//   order.id=, ctx.corr=, msg=  text filters, case-insensitive substring
//   <any other dotted field>=   substring (exact for svc.inst, unit, ctx.op, ctx.k, lvl, rc)
//
// A trace matches when, for EVERY active filter, at least one of its lines matches.
// The reply is a flat array of ALL lines of every matching trace, oldest first.

const EXACT_FIELDS = new Set(['err.code', 'svc.n', 'svc.inst', 'unit', 'ctx.op', 'ctx.k', 'lvl', 'rc']);
const RESERVED = new Set(['dataset', 'limit', '@tFrom', '@tTo', 'whenFrom', 'whenTo', 'hasError']);

/** Value at a dotted path; also finds keys that literally contain dots ("order.id"). */
export function getPath(obj, path) {
  if (obj == null || typeof obj !== 'object') return undefined;
  if (path in obj) return obj[path];
  for (let i = path.indexOf('.'); i !== -1; i = path.indexOf('.', i + 1)) {
    const head = path.slice(0, i);
    if (head in obj) {
      const value = getPath(obj[head], path.slice(i + 1));
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

const DMY = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})\.(\d{3})$/;

/** Time of a record in epoch milliseconds: @t (micros) or the batch system's `when` string (UTC). */
export function timeOf(rec) {
  if (typeof rec['@t'] === 'number') return rec['@t'] / 1000;
  const m = DMY.exec(rec.when ?? '');
  return m ? Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +m[6], +m[7]) : NaN;
}

/** Epoch ms from a query value: digits in ms / µs / ns bands, or anything Date can parse. */
export function parseQueryTime(value) {
  if (/^\d+$/.test(value)) {
    const n = Number(value);
    return n >= 1e17 ? n / 1e6 : n >= 1e14 ? n / 1e3 : n;
  }
  return Date.parse(value); // "2026-12-10T10:00:00.000" without a zone is local time
}

export const traceKeyOf = rec => rec.ctx?.corr ?? rec.run ?? 'unknown';

export function isErrorLine(rec) {
  return Boolean(rec.err?.code) || rec.lvl >= 50 || (rec.rc != null && rec.rc !== 0 && rec.rc !== '0');
}

/** Turn URLSearchParams into a list of per-line predicates plus dataset and limit. */
export function parseQuery(params) {
  const predicates = [];
  const from = parseQueryTime(params.get('@tFrom') ?? params.get('whenFrom') ?? '');
  const to = parseQueryTime(params.get('@tTo') ?? params.get('whenTo') ?? '');
  if (!Number.isNaN(from)) predicates.push(rec => timeOf(rec) >= from);
  if (!Number.isNaN(to)) predicates.push(rec => timeOf(rec) <= to);
  if (params.get('hasError') === 'true' || params.get('err.code') === 'true') predicates.push(isErrorLine);

  for (const field of new Set(params.keys())) {
    if (RESERVED.has(field)) continue;
    // err.code=true is the "errors only" checkbox (handled above); other values match the code.
    const values = params.getAll(field).filter(v => v !== '' && !(field === 'err.code' && v === 'true'));
    if (values.length === 0) continue;
    const exact = EXACT_FIELDS.has(field);
    const needles = values.map(v => v.toLowerCase());
    predicates.push(rec => {
      const actual = getPath(rec, field);
      if (actual == null) return false;
      const text = String(actual).toLowerCase();
      return needles.some(n => (exact ? text === n : text.includes(n)));
    });
  }
  const limit = Number(params.get('limit'));
  return {
    dataset: params.get('dataset') === 'settlement' ? 'settlement' : 'orders',
    limit: limit > 0 ? Math.floor(limit) : Infinity,
    predicates,
  };
}

/** The matching traces' records. `records` are parsed log objects in any order. */
export function selectRecords(records, { predicates, limit }) {
  const traces = new Map(); // key -> { lines, last, satisfied: Set of predicate indexes }
  for (const rec of records) {
    const key = traceKeyOf(rec);
    let trace = traces.get(key);
    if (!trace) traces.set(key, trace = { lines: [], last: -Infinity, satisfied: new Set() });
    trace.lines.push(rec);
    const t = timeOf(rec);
    if (t > trace.last) trace.last = t;
    predicates.forEach((p, i) => { if (!trace.satisfied.has(i) && p(rec)) trace.satisfied.add(i); });
  }
  const matching = [...traces.values()]
    .filter(trace => trace.satisfied.size === predicates.length)
    .sort((a, b) => b.last - a.last)
    .slice(0, limit);
  return matching.flatMap(trace => trace.lines).sort((a, b) => timeOf(a) - timeOf(b));
}
