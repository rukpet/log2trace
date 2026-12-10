/**
 * The brief sent to a model: size cap, allow-listed attributes, masking, stable refs, the redact hook.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAnalysisRequest, buildInsightBrief, detectInsights, type BriefData, type BriefSpan } from '../../src/core/insights/index.ts';
import { SpanKind } from '../../src/core/otel/trace.ts';
import { buildSpanIndex } from '../../src/core/span-index.ts';
import { demoLogsIndex } from '../support/demo-data.ts';
import { demoIndex } from '../support/insights-data.ts';
import { event, kv, span, trace } from '../support/trace-builder.ts';

const bytes = (data: BriefData): number => Buffer.byteLength(JSON.stringify(data), 'utf8');

/** A trace whose root carries every kind of attribute and message that must not leave. */
function sensitiveIndex() {
  return buildSpanIndex(trace(['api', [
    span('root', undefined, 0, 500, {
      name: 'POST /checkout',
      kind: SpanKind.Server,
      status: { code: 2, message: 'payment failed for jane.doe@example.com, card 4111 1111 1111 1111' },
      attributes: [
        kv('http.request.method', 'POST'),
        kv('http.route', '/checkout'),
        kv('http.url', 'https://shop.example.com/checkout?token=abc123'),
        kv('url.full', 'https://shop.example.com/checkout?session=zzz'),
        kv('user.id', 'u-8841'),
        kv('enduser.id', 'customer-77'),
        kv('db.statement', 'SELECT * FROM users WHERE email = \'a@b.co\''),
        kv('http.request.header.authorization', 'Bearer abcdef0123456789'),
        kv('server.address', '10.20.30.40'),
        kv('peer.service', 'payments'),
      ],
      events: [event('exception', 10, [
        kv('exception.type', 'PaymentError'),
        kv('exception.message', 'rejected: Authorization: Bearer abc.def.ghi-123456 for jane.doe@example.com'),
        kv('exception.stacktrace', 'at secret.js:1'),
      ])],
    }),
    span('db', 'root', 20, 300, {
      name: 'SELECT orders',
      kind: SpanKind.Client,
      status: { code: 2, message: 'x'.repeat(500) },
      attributes: [
        kv('db.system', 'postgresql'),
        kv('db.operation', 'SELECT'),
        kv('server.address', 'db.internal'),
        kv('rpc.system', 'grpc'),
        kv('rpc.grpc.request.metadata.authorization', 'secret'),
      ],
    }),
  ]]));
}

test('brief: the incident trace fits in 6 KB, with its findings and the spans they are about', () => {
  const index = demoIndex('incident-cascade');
  const insights = detectInsights(index);
  const brief = buildInsightBrief(index, insights);
  const size = bytes(brief.data);
  console.log(`incident brief: ${size} bytes, ${brief.data.spans.length} spans, ${brief.data.findings.length} findings`);
  assert.ok(size <= 6144, `${size} bytes`);
  assert.equal(brief.data.findings.length, insights.length);
  assert.ok(brief.data.spans.length >= 8 && brief.data.spans.length <= 40);
  assert.deepEqual(brief.data.totals, {
    spans: 19, durationMs: 2840, services: 4, serviceNames: ['checkout-edge', 'fulfillment-svc', 'warehouse-svc', 'dlq-reconciler'], errors: 13, roots: 1,
  });
  // the first span is the primary of the first (most important) finding
  assert.equal(brief.refs.get('s1'), insights[0].primary);
  assert.equal(brief.data.spans[0].ref, 's1');
  // refs, parents and finding refs are all consistent with each other
  const refs = new Set(brief.data.spans.map((s) => s.ref));
  assert.deepEqual([...brief.refs.keys()], brief.data.spans.map((s) => s.ref));
  for (const s of brief.data.spans) {
    if (s.parent !== null) assert.ok(refs.has(s.parent), `${s.ref} has parent ${s.parent}`);
    else assert.equal(s.parentOutside === true, index.spans.get(brief.refs.get(s.ref) as string)?.parentId !== undefined);
  }
  for (const f of brief.data.findings) {
    for (const ref of f.spans) assert.ok(refs.has(ref));
    assert.ok(f.spanCount >= f.spans.length);
  }
  assert.equal(brief.data.findings[0].spanCount, 13);
  const first = brief.data.spans[0];
  assert.equal(first.name, 'SELECT FOR UPDATE inventory_slots');
  assert.equal(first.status, 'error');
  assert.equal(first.statusMessage, 'Row lock wait timeout (500ms)');
  assert.deepEqual(first.attributes, { 'db.system': 'postgresql', 'db.name': 'warehouse_eu' });
});

test('brief: the legacy logs trace fits in 6 KB as well', () => {
  const index = demoLogsIndex();
  const brief = buildInsightBrief(index, detectInsights(index));
  const size = bytes(brief.data);
  console.log(`legacy logs brief: ${size} bytes, ${brief.data.spans.length} spans, ${brief.data.findings.length} findings`);
  assert.ok(size <= 6144, `${size} bytes`);
  assert.ok(brief.data.spans.length >= 1);
  assert.equal(brief.data.totals.spans, index.size);
});

test('brief: only allow-listed attributes are copied, and never a value that looks personal', () => {
  const brief = buildInsightBrief(sensitiveIndex(), []);
  const text = JSON.stringify(brief.data);
  const root = brief.data.spans.find((s) => s.name === 'POST /checkout') as BriefSpan;
  assert.deepEqual(root.attributes, { 'http.request.method': 'POST', 'http.route': '/checkout', 'peer.service': 'payments' });
  const db = brief.data.spans.find((s) => s.name === 'SELECT orders') as BriefSpan;
  assert.deepEqual(db.attributes, { 'db.system': 'postgresql', 'db.operation': 'SELECT', 'server.address': 'db.internal', 'rpc.system': 'grpc' });
  for (const leaked of ['http.url', 'url.full', 'user.id', 'enduser.id', 'db.statement', 'authorization', 'u-8841', 'customer-77', 'token=abc', '10.20.30.40', 'SELECT *', 'metadata']) {
    assert.ok(!text.includes(leaked), `${leaked} is not in the brief`);
  }
});

test('brief: sensitive tokens in messages are masked and messages are cut to 200 characters', () => {
  const brief = buildInsightBrief(sensitiveIndex(), []);
  const root = brief.data.spans.find((s) => s.name === 'POST /checkout') as BriefSpan;
  assert.equal(root.statusMessage, 'payment failed for <email>, card <number>');
  assert.equal(root.exception?.type, 'PaymentError');
  assert.equal(root.exception?.message, 'rejected: Authorization: <secret> for <email>');
  const text = JSON.stringify(brief.data);
  for (const leaked of ['jane.doe', 'example.com', '4111', 'abc.def', 'stacktrace', 'secret.js']) assert.ok(!text.includes(leaked), `${leaked} is not in the brief`);
  const db = brief.data.spans.find((s) => s.name === 'SELECT orders') as BriefSpan;
  assert.equal(db.statusMessage?.length, 200);
  assert.ok(db.statusMessage?.endsWith('…'));
});

test('brief: the same trace and findings give the same brief and refs', () => {
  const index = demoIndex('incident-cascade');
  const a = buildInsightBrief(index, detectInsights(index));
  const b = buildInsightBrief(index, detectInsights(index));
  assert.deepEqual(a.data, b.data);
  assert.deepEqual([...a.refs], [...b.refs]);
  assert.equal(JSON.stringify(a.data), JSON.stringify(b.data));
});

test('brief: maxSpans is respected, and the spans kept are the first ones', () => {
  const index = demoIndex('ai-search-trace');
  const insights = detectInsights(index);
  const all = buildInsightBrief(index, insights, { maxSpans: 100, maxBytes: 1_000_000 });
  const few = buildInsightBrief(index, insights, { maxSpans: 5, maxBytes: 1_000_000 });
  assert.ok(all.data.spans.length > 5 && all.data.spans.length <= index.size, 'only spans that matter are chosen');
  assert.equal(few.data.spans.length, 5);
  assert.deepEqual(few.data.spans.map((s) => s.name), all.data.spans.slice(0, 5).map((s) => s.name));
  assert.equal(buildInsightBrief(index, insights, { maxSpans: 0 }).data.spans.length, 0);
});

test('brief: over maxBytes, spans are dropped from the end and the findings lose their refs', () => {
  const index = demoIndex('ai-search-trace');
  const insights = detectInsights(index);
  const full = buildInsightBrief(index, insights, { maxBytes: 1_000_000 });
  assert.ok(bytes(full.data) > 6144, 'the uncapped brief of this trace is larger than the default cap');
  const capped = buildInsightBrief(index, insights);
  assert.ok(bytes(capped.data) <= 6144);
  assert.ok(capped.data.spans.length < full.data.spans.length);
  assert.deepEqual(capped.data.spans.map((s) => s.name), full.data.spans.slice(0, capped.data.spans.length).map((s) => s.name));
  const kept = new Set(capped.data.spans.map((s) => s.ref));
  for (const f of capped.data.findings) for (const ref of f.spans) assert.ok(kept.has(ref));
  assert.equal(capped.refs.size, capped.data.spans.length);
  // a cap that is exactly the size of the data keeps it all; one byte less drops something
  const exact = bytes(capped.data);
  assert.deepEqual(buildInsightBrief(index, insights, { maxBytes: exact }).data, capped.data);
  assert.ok(bytes(buildInsightBrief(index, insights, { maxBytes: exact - 1 }).data) <= exact - 1);
});

test('brief: a very small cap leaves the figures and drops facts, findings and spans', () => {
  const index = demoIndex('incident-cascade');
  const insights = detectInsights(index);
  const tight = buildInsightBrief(index, insights, { maxBytes: 2000 });
  assert.ok(bytes(tight.data) <= 2000);
  assert.ok(tight.data.findings.length < insights.length || tight.data.findings.some((f) => f.facts.length < insights[0].facts.length));
  const tiny = buildInsightBrief(index, insights, { maxBytes: 100 });
  assert.deepEqual(tiny.data.spans, []);
  assert.deepEqual(tiny.data.findings, []);
  assert.equal(tiny.refs.size, 0);
  assert.equal(tiny.data.totals.spans, 19);
});

test('brief: the redact hook sees each span after masking, can change it, and can drop it', () => {
  const index = demoIndex('incident-cascade');
  const insights = detectInsights(index);
  const seen: BriefSpan[] = [];
  const brief = buildInsightBrief(index, insights, {
    redact: (s) => {
      seen.push(s);
      if (s.service === 'fulfillment-svc') return null;
      return { ...s, name: s.name.toUpperCase(), statusMessage: undefined };
    },
  });
  assert.ok(seen.length > brief.data.spans.length);
  assert.ok(brief.data.spans.length > 0);
  assert.ok(brief.data.spans.every((s) => s.service !== 'fulfillment-svc' && s.name === s.name.toUpperCase()));
  assert.deepEqual(brief.data.spans.map((s) => s.ref), brief.data.spans.map((_, i) => `s${i + 1}`));
  assert.ok(brief.data.spans.some((s) => s.parentOutside === true), 'the parent of a dropped span is outside the brief');
  const refs = new Set(brief.data.spans.map((s) => s.ref));
  for (const s of brief.data.spans) if (s.parent !== null) assert.ok(refs.has(s.parent));
  for (const f of brief.data.findings) for (const ref of f.spans) assert.ok(refs.has(ref));
  for (const [ref, id] of brief.refs) assert.equal(index.spans.get(id)?.span.name.toUpperCase(), brief.data.spans.find((s) => s.ref === ref)?.name);
});

test('brief: an empty trace has a brief with no spans', () => {
  const brief = buildInsightBrief(buildSpanIndex({ resourceSpans: [] }), []);
  assert.deepEqual(brief.data, { totals: { spans: 0, durationMs: 0, services: 0, serviceNames: [], errors: 0, roots: 0 }, findings: [], spans: [] });
  assert.equal(brief.refs.size, 0);
});

test('brief: no span id of the trace leaves the page, not even inside a finding id or a fact', () => {
  for (const index of [demoIndex('incident-cascade'), demoLogsIndex()]) {
    const insights = detectInsights(index);
    const brief = buildInsightBrief(index, insights);
    const text = JSON.stringify(buildAnalysisRequest(brief));
    for (const id of index.table.ids) assert.ok(!text.includes(id), `span id ${id} is not sent`);
    assert.deepEqual(brief.data.findings.map((f) => f.id), brief.data.findings.map((_, i) => `r${i + 1}`));
    for (const [briefId, id] of brief.findingIds) assert.equal(insights[Number(briefId.slice(1)) - 1].id, id);
  }
});

test('brief: options that are not finite numbers fall back to the defaults', () => {
  const index = demoIndex('incident-cascade');
  const insights = detectInsights(index);
  assert.deepEqual(buildInsightBrief(index, insights, { maxSpans: Number.NaN, maxBytes: Number.NaN }).data, buildInsightBrief(index, insights).data);
});

test('brief: spans and events whose attribute lists are left out, as OTLP JSON does for empty lists, are read too', () => {
  const nano = (ms: number): string => String(1768471200000000000n + BigInt(ms) * 1000000n);
  const failed = (spanId: string, start: number, end: number): Record<string, unknown> => ({
    traceId: 't', spanId, parentSpanId: 'root', name: 'charge', kind: 3, status: { code: 2 },
    startTimeUnixNano: nano(start), endTimeUnixNano: nano(end),
    events: [{ name: 'exception', timeUnixNano: nano(start + 1) }],
  });
  const index = buildSpanIndex({
    resourceSpans: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: 'api' } }] },
      scopeSpans: [{ scope: { name: 'test' }, spans: [
        { traceId: 't', spanId: 'root', name: 'POST /pay', kind: 2, status: { code: 2, message: 'gave up' }, startTimeUnixNano: nano(0), endTimeUnixNano: nano(400) },
        failed('a1', 10, 100), failed('a2', 110, 200), failed('a3', 210, 300),
      ] }],
    }],
  } as never);
  const insights = detectInsights(index);
  assert.ok(insights.some((insight) => insight.kind === 'retry'), 'the repeated failing call is still a retry');
  const brief = buildInsightBrief(index, insights);
  assert.ok(brief.data.spans.length >= 4);
  assert.ok(brief.data.spans.every((entry) => entry.attributes === undefined && entry.exception === undefined));
});
