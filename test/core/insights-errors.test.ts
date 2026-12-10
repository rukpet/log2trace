/**
 * The errors detector: where an error started and how far it got.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectErrors } from '../../src/core/insights/detect-errors.ts';
import { SpanKind, type Span } from '../../src/core/otel/trace.ts';
import { buildSpanIndex } from '../../src/core/span-index.ts';
import { event, kv, span, trace, treeTrace } from '../support/trace-builder.ts';
import { demoIndex } from '../support/insights-data.ts';

const failed = (message?: string): Partial<Span> => ({ status: { code: 2, message } });

test('errors: a trace without error statuses has no findings', () => {
  const index = buildSpanIndex(treeTrace({ id: 'root', start: 0, end: 10, children: [{ id: 'a', start: 1, end: 5 }] }));
  assert.deepEqual(detectErrors(index), []);
  assert.deepEqual(detectErrors(buildSpanIndex({ resourceSpans: [] })), []);
});

test('errors: incident-cascade is one failure that reached the entry point, with four sources', () => {
  const [finding, ...rest] = detectErrors(demoIndex('incident-cascade'));
  assert.deepEqual(rest, []);
  assert.equal(finding.id, 'error:inc-00');
  assert.equal(finding.severity, 'error');
  assert.equal(finding.kind, 'error-source');
  assert.equal(finding.title, '`POST /orders/fulfill` failed');
  assert.deepEqual(finding.facts.slice(0, 3), [['Outcome', 'Reached the entry point'], ['Error spans', '13'], ['Sources', '4']]);
  assert.deepEqual(finding.facts.slice(3).map(([label, value]) => [label, value.split(' · ')[0]]), [
    ['SELECT FOR UPDATE inventory_slots (warehouse-svc)', '×3'],
    ['circuit_breaker.trip (fulfillment-svc)', '×1'],
  ]);
  assert.match(finding.summary, /^The error started in `SELECT FOR UPDATE inventory_slots` ×3 \(Row lock wait timeout \(500ms\) → Connection pool exhausted \(max=64\) → Circuit breaker OPEN on warehouse-db\) and `circuit_breaker\.trip` \(Failure rate 94% > threshold 50%\), and reached the entry point: 503 Service Unavailable — Warehouse reservation circuit open\.$/);
  assert.equal(finding.spans.length, 13);
  assert.equal(finding.primary, 'inc-att-1-db');
  assert.equal(finding.spans[0], finding.primary);
  assert.deepEqual(finding.window, { t0: 0, t1: 2840 });
  assert.equal(finding.impactMs, 2840);
});

test('errors: ai-search has one handled error, the failure of the LLM call that was retried', () => {
  const [finding, ...rest] = detectErrors(demoIndex('ai-search-trace'));
  assert.deepEqual(rest, []);
  assert.equal(finding.id, 'error:rag-llm-fail-c');
  assert.equal(finding.severity, 'info');
  assert.equal(finding.primary, 'rag-llm-fail-s');
  assert.deepEqual(finding.spans, ['rag-llm-fail-s', 'rag-llm-fail-c']);
  assert.equal(finding.title, 'Handled error in `LLMGateway/Generate`');
  assert.deepEqual(finding.facts[0], ['Outcome', 'Handled by `Orchestrator/RunHybridRAG`']);
  assert.match(finding.summary, /, but `Orchestrator\/RunHybridRAG` did not fail\.$/);
});

test('errors: worker-pool lost 3 of 40 failures at an async boundary while the root returned OK', () => {
  const [finding, ...rest] = detectErrors(demoIndex('worker-pool-trace'));
  assert.deepEqual(rest, []);
  assert.equal(finding.severity, 'warning');
  assert.equal(finding.title, '3 of 40 `process image` failed');
  assert.match(finding.summary, /^3 of 40 `process image` failed \(.+\), but the root `POST \/batches` returned OK\.$/);
  assert.deepEqual(finding.facts.slice(0, 3), [['Outcome', 'Lost at an async boundary'], ['Error spans', '6'], ['Sources', '3']]);
});

test('errors: checkout and edge-auth have none', () => {
  assert.deepEqual(detectErrors(demoIndex('checkout-trace')), []);
  assert.deepEqual(detectErrors(demoIndex('edge-auth-trace')), []);
});

test('errors: an error under a healthy parent is handled, and says which parent', () => {
  const index = buildSpanIndex(trace(['svc', [
    span('root', undefined, 0, 100),
    span('mid', 'root', 10, 90),
    span('a', 'mid', 20, 60, failed('top')),
    span('b', 'a', 30, 50, failed('deep')),
  ]]));
  const [finding] = detectErrors(index);
  assert.equal(finding.id, 'error:a');
  assert.equal(finding.severity, 'info');
  assert.deepEqual(finding.spans, ['b', 'a']);
  assert.equal(finding.primary, 'b');
  assert.match(finding.summary, /^The error started in `b` \(deep\), but `mid` did not fail\.$/);
  assert.deepEqual(finding.window, { t0: 20, t1: 60 });
});

test('errors: an error above a handled one is a failure of its own', () => {
  const index = buildSpanIndex(trace(['svc', [
    span('root', undefined, 0, 100, failed('outer')),
    span('ok', 'root', 10, 90, { status: { code: 1 } }),
    span('deep', 'ok', 20, 60, failed('inner')),
  ]]));
  const findings = detectErrors(index);
  assert.deepEqual(findings.map((f) => [f.id, f.severity, f.primary]), [['error:root', 'error', 'root'], ['error:deep', 'info', 'deep']]);
  assert.equal(findings[0].summary, '`root` failed at the entry point: outer.');
});

test('errors: a consumer that fails after its producer returned does not explain the producer failure', () => {
  const index = buildSpanIndex(trace(['svc', [
    span('root', undefined, 0, 100, failed('root bad')),
    span('pub', 'root', 10, 12, { kind: SpanKind.Producer, ...failed('publish bad') }),
    span('c', 'pub', 300, 400, { kind: SpanKind.Consumer, ...failed('late') }),
  ]]));
  const findings = detectErrors(index);
  assert.deepEqual(findings.map((f) => [f.id, f.severity, f.primary]), [['error:root', 'error', 'pub'], ['error:c', 'warning', 'c']]);
});

test('errors: handled failures of the same call under one parent are one finding', () => {
  const children = Array.from({ length: 20 }, (_, i) => span(`q${i}`, 'root', i * 5, i * 5 + 4, { name: 'query', ...(i % 4 === 0 ? {} : failed(`timeout ${i}`)) }));
  const findings = detectErrors(buildSpanIndex(trace(['svc', [span('root', undefined, 0, 100, { status: { code: 1 } }), ...children]])));
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, 'error:q1');
  assert.equal(findings[0].title, '15 of 20 `query` failed and were handled');
  assert.match(findings[0].summary, /\(timeout 1 → timeout 2 → timeout 3 …\), but `root` did not fail\.$/);
});

test('errors: a failing root with no failing children is its own source', () => {
  const index = buildSpanIndex(trace(['svc', [span('root', undefined, 0, 100, failed('bang'))]]));
  const [finding] = detectErrors(index);
  assert.equal(finding.severity, 'error');
  assert.equal(finding.summary, '`root` failed at the entry point: bang.');
});

test('errors: the message falls back to the exception event', () => {
  const index = buildSpanIndex(trace(['svc', [
    span('root', undefined, 0, 100, { status: { code: 2 }, events: [event('log', 5), event('exception', 6, [kv('exception.type', 'IOError'), kv('exception.message', 'disk full')])] }),
  ]]));
  assert.match(detectErrors(index)[0].summary, /IOError: disk full/);
});

test('errors: failures of different calls across an async edge are separate findings per (service, name)', () => {
  const spans = [
    span('root', undefined, 0, 100, { status: { code: 1 } }),
    span('pub', 'root', 5, 10, { kind: SpanKind.Producer }),
    span('c1', 'pub', 20, 30, { kind: SpanKind.Consumer, name: 'job', ...failed('x') }),
    span('c2', 'pub', 40, 50, { kind: SpanKind.Consumer, name: 'job', ...failed('y') }),
    span('c3', 'pub', 60, 70, { kind: SpanKind.Consumer, name: 'job' }),
    span('c4', 'pub', 75, 80, { kind: SpanKind.Consumer, name: 'other', ...failed('z') }),
  ];
  const findings = detectErrors(buildSpanIndex(trace(['svc', spans])));
  assert.deepEqual(findings.map((f) => [f.id, f.title]), [['error:c1', '2 of 3 `job` failed'], ['error:c4', '1 of 1 `other` failed']]);
  assert.match(findings[0].summary, /\(x → y\), but the root `root` returned OK\.$/);
});

test('errors: a chain of 50 000 failing spans is one finding with the list capped at 500', () => {
  const depth = 50_000;
  const spans = Array.from({ length: depth }, (_, i) => span(`s${i}`, i === 0 ? undefined : `s${i - 1}`, i, 2 * depth - i, failed()));
  const [finding, ...rest] = detectErrors(buildSpanIndex(trace(['svc', spans])));
  assert.deepEqual(rest, []);
  assert.equal(finding.id, 'error:s0');
  assert.equal(finding.severity, 'error');
  assert.equal(finding.spans.length, 500);
  assert.equal(finding.primary, `s${depth - 1}`);
  assert.equal(finding.spans[0], finding.primary);
  assert.deepEqual(finding.facts.slice(0, 3), [['Outcome', 'Reached the entry point'], ['Error spans', String(depth)], ['Sources', '1']]);
});
