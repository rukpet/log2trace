/**
 * Synthetic files for the question of one trace or many: a batch of independent runs under one job id, requests
 * that all carry a build id, and one transaction served by several nodes. Not a test itself.
 */

import type { LogEntry, TransformConfig } from '../../src/core/index.ts';
import { makeRng } from './mapping-reference.ts';
import { oneTransactionDataset } from './mapping-one-transaction.ts';

export interface Scenario {
  id: string; seed: number; logs: LogEntry[]; config: Omit<TransformConfig, 'traceIdField'>;
  /** label -> field path of every candidate trace field */
  fields: Record<string, string>;
  /** label of the field that is the right answer */
  expected: string;
  note: string;
}

const FLOW = [
  { svc: 'gateway', op: 'accept', from: '', s: 0, e: 1000 },
  { svc: 'auth', op: 'check', from: 'gateway', s: 20, e: 120 },
  { svc: 'cart', op: 'price', from: 'gateway', s: 150, e: 600 },
  { svc: 'pricing', op: 'quote', from: 'cart', s: 200, e: 450 },
  { svc: 'store', op: 'save', from: 'gateway', s: 650, e: 950 },
];
const BASE = Date.parse('2026-06-02T10:00:00.000Z');
const BASE_CONFIG = {
  spanGroupFields: ['text.Service', 'text.Action'], spanNameField: 'text.Action', serviceNameField: 'text.Service',
  timestampField: 'text.CreateDate', statusCodeField: 'text.Code', parentSpanLookupFields: ['text.CalledBy'],
};
const iso = (ms: number) => new Date(Math.floor(ms)).toISOString().slice(0, -1) + String(Math.floor((ms % 1) * 1000)).padStart(3, '0') + 'Z';
const hex = (rng: () => number, n: number) => Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join('');
const uuid = (rng: () => number) => `${hex(rng, 8)}-${hex(rng, 4)}-4${hex(rng, 3)}-a${hex(rng, 3)}-${hex(rng, 12)}`;

interface Rec { ms: number; svc: string; from: string; op: string; code: number; extra: Record<string, unknown>; }

/** One run of the 5-step flow starting at t0; returns records (extra is the per-run fields) and the end time. */
function runRecords(rng: () => number, t0: number, scale: number, extra: Record<string, unknown>, firstCaller: string): { recs: Rec[]; end: number } {
  const recs: Rec[] = [];
  let end = t0;
  for (const st of FLOW) {
    const s = t0 + st.s * scale, e = t0 + st.e * scale;
    const n = 2 + Math.floor(rng() * 3);
    for (let k = 0; k < n; k++) {
      const ms = k === 0 ? s : k === n - 1 ? e : s + rng() * (e - s);
      recs.push({ ms, svc: st.svc, from: st.from === '' ? firstCaller : st.from, op: st.op, code: k === n - 1 && rng() < 0.08 ? 500 : 0, extra: { ...extra } });
    }
    end = Math.max(end, e);
  }
  return { recs, end };
}

function toLogs(rng: () => number, recs: Rec[], decorate: (r: Rec, i: number) => Record<string, unknown>): LogEntry[] {
  recs.sort((a, b) => a.ms - b.ms);
  const logs = recs.map((r, i) => ({
    text: {
      SiteName: 'TEST-SITE', Service: r.svc, CalledBy: r.from, Action: r.op, CreateDate: iso(r.ms), Code: r.code,
      MessageID: `m-${i}-${Math.floor(rng() * 1e6)}`, ...r.extra, ...decorate(r, i),
    } as Record<string, unknown>,
  }));
  return logs;
}

type Arrival = 'seq' | 'parallel4' | 'pool4' | 'web';

/** Start times of `n` runs, a slot (0..3 worker slot, or -1) and the duration scale of each run (a run lasts 1000 * scale ms). */
interface Pace { gap?: number; mean?: number }
function schedule(rng: () => number, n: number, how: Arrival, pace: Pace = {}): { t0: number; slot: number; scale: number }[] {
  const out: { t0: number; slot: number; scale: number }[] = [];
  const sc = () => 0.8 + rng() * 0.5;
  const gap = () => (pace.gap === undefined ? 100 + rng() * 300 : pace.gap + rng() * 10);
  if (how === 'seq') {
    let t = BASE;
    for (let i = 0; i < n; i++) { const scale = sc(); out.push({ t0: t, slot: i % 4, scale }); t += 1000 * scale + gap(); }
  } else if (how === 'web') {
    let t = BASE;
    for (let i = 0; i < n; i++) { t += -Math.log(1 - rng()) * (pace.mean ?? 400); out.push({ t0: t, slot: -1, scale: sc() }); }
  } else if (how === 'parallel4') {
    let t = BASE;
    for (let i = 0; i < n; i += 4) {
      let longest = 0;
      for (let k = 0; k < 4 && i + k < n; k++) { const scale = sc(); longest = Math.max(longest, scale); out.push({ t0: t + rng() * 20, slot: k, scale }); }
      t += 1000 * longest + 20 + gap();
    }
  } else {
    const free = [BASE, BASE, BASE, BASE].map((t, k) => t + k * 5);
    for (let i = 0; i < n; i++) {
      const k = free.indexOf(Math.min(...free));
      const scale = sc();
      const t0 = free[k] + (pace.gap === undefined ? rng() * 30 : 0);
      out.push({ t0, slot: k, scale });
      free[k] = t0 + 1000 * scale + (pace.gap === undefined ? 60 + rng() * 150 : pace.gap + rng() * 10);
    }
  }
  return out;
}

export function batch(id: string, seed: number, how: Arrival, runner: boolean, pace: Pace = {}): Scenario {
  const rng = makeRng(seed * 7919 + 1);
  const job = uuid(rng);
  const sched = schedule(rng, 60, how, pace);
  const recs: Rec[] = [];
  let first = Infinity, last = 0;
  sched.forEach((s) => {
    const { recs: r, end } = runRecords(rng, s.t0, s.scale, { Item: hex(rng, 12), Worker: `w${s.slot}` }, runner ? 'batch-runner' : '');
    recs.push(...r); first = Math.min(first, s.t0); last = Math.max(last, end);
  });
  if (runner) {
    recs.push({ ms: first - 10, svc: 'batch-runner', from: '', op: 'run_job', code: 0, extra: {} });
    recs.push({ ms: last + 10, svc: 'batch-runner', from: '', op: 'run_job', code: 0, extra: {} });
  }
  const logs = toLogs(rng, recs, (_r, i) => ({ JobRef: job, Lane: `L${i % 4}` }));
  return {
    id, seed, logs, config: { ...BASE_CONFIG },
    fields: { const: 'text.JobRef', item: 'text.Item', worker: 'text.Worker', lane: 'text.Lane' },
    expected: 'const', note: `batch ${how}${runner ? ' +runner' : ''}`,
  };
}

export function orders(id: string, seed: number, how: Arrival, withCustomer: boolean, pace: Pace = {}, optional = false): Scenario {
  const rng = makeRng(seed * 104729 + 3);
  const build = hex(rng, 16);
  const sched = schedule(rng, 40, how, pace);
  const custs = Array.from({ length: 10 }, () => `cust-${hex(rng, 6)}`);
  const recs: Rec[] = [];
  sched.forEach((s) => {
    const extra: Record<string, unknown> = { OrderKey: hex(rng, 12), Instance: `inst-${Math.floor(rng() * 3)}` };
    if (withCustomer) extra.CustomerKey = custs[Math.floor(rng() * custs.length)];
    const run = runRecords(rng, s.t0, s.scale, extra, '').recs;
    const dropQuote = optional && rng() < 0.15, dropSave = optional && rng() < 0.1;
    recs.push(...run.filter((r) => !(dropQuote && r.op === 'quote') && !(dropSave && r.op === 'save')));
  });
  const logs = toLogs(rng, recs, () => ({ Build: build }));
  const fields: Record<string, string> = { const: 'text.Build', order: 'text.OrderKey', instance: 'text.Instance' };
  if (withCustomer) fields.customer = 'text.CustomerKey';
  return { id, seed, logs, config: { ...BASE_CONFIG }, fields, expected: 'order', note: `orders ${how}${withCustomer ? ' +customer' : ''}` };
}

export function transaction(id: string, seed: number, nodes: number): Scenario {
  const ds = oneTransactionDataset(seed);
  const rng = makeRng(seed * 31 + nodes);
  const fields: Record<string, string> = { const: 'text.GroupKey', account: 'text.RunAs' };
  let logs = ds.logs;
  if (nodes > 0) {
    logs = ds.logs.map((l) => ({ ...l, text: { ...(l.text as Record<string, unknown>), Node: `node-${1 + Math.floor(rng() * nodes)}` } }));
    fields.node = 'text.Node';
  }
  return { id, seed, logs, config: { ...ds.config }, fields, expected: 'const', note: nodes ? `one transaction, ${nodes} nodes` : 'one transaction + account splitter' };
}
