/**
 * Synthetic datasets with another vocabulary (an order-processing system, in English and in German)
 * for testing automatic mapping inference on data that no heuristic was tuned to.
 *
 * Not a test itself (the runner only picks up `*.test.ts`).
 */

import { makeRng, pick, type Dataset } from './mapping-reference.ts';
import type { Variant } from './mapping-variants.ts';

// ---------------------------------------------------------------------------
// Synthetic datasets with another vocabulary: an order-processing system
// ---------------------------------------------------------------------------

interface FlowStep {
  app: string;
  step: string;
  /** The calling app; roots have none. */
  from: string | undefined;
  /** Start and end of the span in ms after the trace start. */
  start: number;
  end: number;
}

/**
 * One order: nine spans, one root, children nested inside their parent's time range. `validate`
 * is a step name used by two apps, and `cart-svc` has two steps, so neither the app nor the step
 * alone identifies a span.
 */
const ORDER_FLOW: readonly FlowStep[] = [
  { app: 'storefront', step: 'place_order', from: undefined, start: 0, end: 1000 },
  { app: 'cart-svc', step: 'apply_coupon', from: 'storefront', start: 20, end: 45 },
  { app: 'cart-svc', step: 'reserve_items', from: 'storefront', start: 60, end: 300 },
  { app: 'pricing', step: 'quote', from: 'cart-svc', start: 80, end: 140 },
  { app: 'inventory', step: 'validate', from: 'cart-svc', start: 160, end: 280 },
  { app: 'payments', step: 'authorize', from: 'storefront', start: 330, end: 700 },
  { app: 'fraud-check', step: 'validate', from: 'payments', start: 350, end: 520 },
  { app: 'shipping', step: 'create_label', from: 'storefront', start: 730, end: 900 },
  { app: 'notifier', step: 'send_receipt', from: 'shipping', start: 800, end: 880 },
];

const TENANTS = ['acme', 'globex', 'initech', 'umbrella'] as const;
const HOSTS = ['node-01', 'node-02', 'node-03', 'node-04', 'node-05', 'node-06'] as const;
const BASE_MS = Date.parse('2026-03-14T09:00:00.000Z');

/** One log record before it is put into a dataset-specific shape. */
interface FlowRecord {
  trace: string;
  tenant: string;
  host: string;
  app: string;
  step: string;
  from: string | undefined;
  ms: number;
  err: number;
  level: 'info' | 'debug' | 'warn' | 'error';
  message: string;
  /** Running record number, unique in the file. */
  seq: number;
}

/**
 * The logical records of `traceCount` orders, interleaved in time like a real log file. Some orders
 * skip the fraud check, some fail at payment (error 4021) or at stock validation (5003). Each span has
 * two to four records, the first at the span start and the last at its end.
 */
function flowRecords(traceCount: number, seed: number): FlowRecord[] {
  const rng = makeRng(seed);
  const records: Omit<FlowRecord, 'seq'>[] = [];
  for (let i = 0; i < traceCount; i++) {
    const trace = `ord-${Math.floor(rng() * 0xffff).toString(16).padStart(4, '0')}-${String(i).padStart(4, '0')}`;
    const tenant = TENANTS[i % TENANTS.length];
    const t0 = i * 400 + Math.floor(rng() * 100);
    const scale = 0.8 + rng() * 0.5;
    const skipFraud = rng() < 0.15;
    const failPayment = rng() < 0.2;
    const failStock = rng() < 0.1;
    for (const step of ORDER_FLOW) {
      if (skipFraud && step.app === 'fraud-check') continue;
      const count = 2 + Math.floor(rng() * 3);
      const times = [step.start, step.end];
      for (let k = 2; k < count; k++) times.push(step.start + Math.floor(rng() * (step.end - step.start)));
      times.sort((a, b) => a - b);
      const failure = (failPayment && step.app === 'payments') ? 4021 : (failStock && step.app === 'inventory') ? 5003 : 0;
      times.forEach((t, k) => {
        const isLast = k === times.length - 1;
        const err = isLast ? failure : 0;
        records.push({
          trace,
          tenant,
          host: pick(rng, HOSTS),
          app: step.app,
          step: step.step,
          from: step.from,
          ms: BASE_MS + t0 + Math.round(t * scale),
          err,
          level: err ? 'error' : pick(rng, ['info', 'info', 'debug', 'warn'] as const),
          message: `${step.app} ${step.step} phase ${k + 1}/${times.length} ref ${Math.floor(rng() * 1e6)}`,
        });
      });
    }
  }
  // Stable sort by time, then number: the order a log file would have.
  return records
    .map((record, index) => ({ record, index }))
    .sort((a, b) => a.record.ms - b.record.ms || a.index - b.index)
    .map(({ record }, seq) => ({ ...record, seq: seq + 1 }));
}

/**
 * Synthetic dataset A: nested `ctx.correlationId`, `app`, `step`, `at` (ISO text), `err` (0 or a code),
 * `from` (the calling app; the key is absent on root records), plus decoys: `ctx.tenant` (4 values, constant
 * per trace), `ctx.host` (random), `reply` (HTTP status, never 0), `result` (OK or FAIL text), `lvl`, free-text `msg`.
 * Reference mapping: trace `ctx.correlationId`, service `app`, name `step`, time `at`, group `[app, step]`,
 * parent lookup `[from]` (its values are a subset of the `app` values), status `err`.
 */
export function ordersDataset(traceCount = 40, seed = 7): Dataset {
  const logs = flowRecords(traceCount, seed).map(r => ({
    ctx: { correlationId: r.trace, tenant: r.tenant, host: r.host },
    app: r.app,
    step: r.step,
    ...(r.from ? { from: r.from } : {}),
    at: new Date(r.ms).toISOString(),
    err: r.err,
    reply: r.err === 4021 ? 402 : r.err === 5003 ? 409 : 200,
    result: r.err ? 'FAIL' : 'OK',
    lvl: r.level,
    msg: r.message,
  }));
  return {
    name: 'orders',
    logs,
    config: {
      traceIdField: 'ctx.correlationId',
      spanGroupFields: ['app', 'step'],
      spanNameField: 'step',
      serviceNameField: 'app',
      timestampField: 'at',
      statusCodeField: 'err',
      parentSpanLookupFields: ['from'],
    },
  };
}

/** The orders dataset with `from` written as `value` (instead of absent) on the root records. */
export function ordersWithRootCaller(ds: Dataset, value: unknown): Variant {
  return {
    logs: ds.logs.map(rec => ('from' in rec ? rec : { ...rec, from: value })),
    config: ds.config,
  };
}

const GERMAN_APPS: Record<string, string> = {
  'storefront': 'webshop',
  'cart-svc': 'warenkorb',
  'pricing': 'preise',
  'inventory': 'lager',
  'payments': 'zahlung',
  'fraud-check': 'betrugspruefung',
  'shipping': 'versand',
  'notifier': 'benachrichtigung',
};

const GERMAN_STEPS: Record<string, string> = {
  place_order: 'bestellung_aufgeben',
  apply_coupon: 'gutschein_anwenden',
  reserve_items: 'artikel_reservieren',
  quote: 'preis_berechnen',
  validate: 'pruefen',
  authorize: 'freigeben',
  create_label: 'etikett_erstellen',
  send_receipt: 'beleg_senden',
};

const GERMAN_LEVELS = { info: 'hinweis', debug: 'hinweis', warn: 'warnung', error: 'kritisch' } as const;

/**
 * Synthetic dataset B, the same orders in other words and another shape: German names, flat records
 * with a dotted key `ctx.korrelation`, time `zeit` as epoch milliseconds (a number), error `fehler` as
 * "" or a text code like "E-4021", the caller `aufrufer` as "" on roots, and a running record number `lfdnr`
 * (small integers 1..N, a counter and not a time).
 * Reference mapping: trace `ctx.korrelation`, service `dienst`, name `schritt`, time `zeit`,
 * group `[dienst, schritt]`, parent lookup `[aufrufer]`, status `fehler`.
 */
export function bestellungDataset(traceCount = 40, seed = 11): Dataset {
  const logs = flowRecords(traceCount, seed).map(r => ({
    'ctx.korrelation': r.trace,
    mandant: r.tenant,
    host: r.host,
    dienst: GERMAN_APPS[r.app],
    schritt: GERMAN_STEPS[r.step],
    aufrufer: r.from ? GERMAN_APPS[r.from] : '',
    zeit: r.ms,
    fehler: r.err ? `E-${r.err}` : '',
    stufe: GERMAN_LEVELS[r.level],
    meldung: r.message,
    lfdnr: r.seq,
    umgebung: 'produktion',
  }));
  return {
    name: 'bestellung',
    logs,
    config: {
      traceIdField: 'ctx.korrelation',
      spanGroupFields: ['dienst', 'schritt'],
      spanNameField: 'schritt',
      serviceNameField: 'dienst',
      timestampField: 'zeit',
      statusCodeField: 'fehler',
      parentSpanLookupFields: ['aufrufer'],
    },
  };
}
