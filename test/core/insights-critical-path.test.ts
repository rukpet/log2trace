/**
 * The critical path: which spans decided the duration of the trace. Small hand-built traces for
 * each rule, the invariants on every demo trace, and the figures recorded on the demo traces.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeCriticalPath } from '../../src/core/insights/critical-path.ts';
import { detectInsights } from '../../src/core/insights/detect.ts';
import { SpanKind, type Span } from '../../src/core/otel/trace.ts';
import { buildSpanIndex } from '../../src/core/span-index.ts';
import { span, trace, treeTrace } from '../support/trace-builder.ts';
import { demoLogsIndex } from '../support/demo-data.ts';
import { demoIndex, OTEL_DEMOS, pathMs, pathProblems, perfIndex } from '../support/insights-data.ts';

/** The path of a one-service trace as `id from–to` strings, with `~` marking a wait. */
function describePath(spans: Span[]): string[] {
  const index = buildSpanIndex(trace(['svc', spans]));
  return computeCriticalPath(index).segments.map((s) => `${s.wait ? '~' : ''}${s.spanId} ${s.from}–${s.to}`);
}

test('critical path: sequential children split the root into self time and child time', () => {
  const index = buildSpanIndex(treeTrace({ id: 'root', start: 0, end: 100, children: [
    { id: 'a', start: 10, end: 40 },
    { id: 'b', start: 50, end: 90 },
  ] }));
  const path = computeCriticalPath(index);
  assert.deepEqual(path.segments.map((s) => `${s.spanId} ${s.from}–${s.to}`), ['root 0–10', 'a 10–40', 'root 40–50', 'b 50–90', 'root 90–100']);
  assert.equal(path.totalMs, 100);
  assert.deepEqual(pathProblems(index, path), []);
});

test('critical path: an overlapping child is clipped to the cursor and wins by its end', () => {
  assert.deepEqual(describePath([
    span('root', undefined, 0, 100),
    span('x', 'root', 10, 80),
    span('y', 'root', 60, 100),
  ]), ['root 0–10', 'x 10–60', 'y 60–100']);
});

test('critical path: a producer is reached through its consumer, and the wait before the consumer is its own segment', () => {
  const spans = [
    span('root', undefined, 0, 200, { kind: SpanKind.Server }),
    span('sched', 'root', 0, 195),
    span('pub', 'sched', 10, 20, { kind: SpanKind.Producer }),
    span('consumer', 'pub', 150, 190, { kind: SpanKind.Consumer }),
    span('work', 'consumer', 160, 185),
  ];
  assert.deepEqual(describePath(spans), [
    'sched 0–10', 'pub 10–20', '~consumer 20–150', 'consumer 150–160', 'work 160–185', 'consumer 185–190', 'sched 190–195', 'root 195–200',
  ]);
  const index = buildSpanIndex(trace(['svc', spans]));
  assert.equal(pathMs(index).get('queue wait before consumer'), 130);
  assert.deepEqual(pathProblems(index, computeCriticalPath(index)), []);
});

test('critical path: an async consumer that ends after the cursor is not on the path', () => {
  assert.deepEqual(describePath([
    span('root', undefined, 0, 100, { kind: SpanKind.Server }),
    span('w', 'root', 0, 70),
    span('pub', 'root', 80, 90, { kind: SpanKind.Producer }),
    span('late', 'pub', 95, 130, { kind: SpanKind.Consumer }),
  ]), ['w 0–70', 'root 70–80', 'pub 80–90', 'root 90–100']);
});

test('critical path: a span that ends before it starts has no duration, and a negative child is ignored', () => {
  const alone = buildSpanIndex(trace(['svc', [span('a', undefined, 30, 20)]]));
  assert.deepEqual(computeCriticalPath(alone), { root: 0, segments: [], totalMs: 0 });

  const index = buildSpanIndex(trace(['svc', [span('root', undefined, 0, 50), span('neg', 'root', 30, 20)]]));
  const path = computeCriticalPath(index);
  assert.deepEqual(path.segments.map((s) => `${s.spanId} ${s.from}–${s.to}`), ['root 0–50']);
  assert.deepEqual(pathProblems(index, path), []);
});

test('critical path: a child that starts before its parent is clipped to the parent', () => {
  // the times are relative to the earliest start, which is the child's: the root starts at 30
  const index = buildSpanIndex(trace(['svc', [span('root', undefined, 50, 100), span('c', 'root', 20, 80)]]));
  const path = computeCriticalPath(index);
  assert.deepEqual(path.segments.map((s) => `${s.spanId} ${s.from}–${s.to}`), ['c 30–60', 'root 60–80']);
  assert.equal(path.totalMs, 50);
  assert.deepEqual(pathProblems(index, path), []);
});

test('critical path: the main root is the longest one, the earlier on a tie', () => {
  const index = buildSpanIndex(trace(['svc', [span('first', undefined, 0, 40), span('second', undefined, 10, 50), span('long', undefined, 20, 90)]]));
  assert.equal(index.table.ids[computeCriticalPath(index).root], 'long');
  const tie = buildSpanIndex(trace(['svc', [span('first', undefined, 0, 40), span('second', undefined, 100, 140)]]));
  assert.equal(tie.table.ids[computeCriticalPath(tie).root], 'first');
});

test('critical path: an empty index has no path', () => {
  assert.deepEqual(computeCriticalPath(buildSpanIndex({ resourceSpans: [] })), { root: -1, segments: [], totalMs: 0 });
});

test('critical path: a chain of 50 000 nested spans does not overflow the stack', () => {
  const depth = 50_000;
  const spans = Array.from({ length: depth }, (_, i) => span(`s${i}`, i === 0 ? undefined : `s${i - 1}`, i, 2 * depth - i));
  const index = buildSpanIndex(trace(['svc', spans]));
  const path = computeCriticalPath(index);
  assert.equal(path.totalMs, 2 * depth);
  assert.equal(path.segments.length, 2 * depth - 1);
  assert.deepEqual(pathProblems(index, path), []);
  assert.ok(detectInsights(index).some((insight) => insight.id === 'critical-path'));
});

test('critical path: the invariants hold on every demo trace, the legacy logs and generated traces', () => {
  const indexes = [...OTEL_DEMOS.map((name) => demoIndex(name)), demoLogsIndex(), perfIndex(50_000), perfIndex(2_000)];
  for (const index of indexes) {
    const path = computeCriticalPath(index);
    assert.ok(path.segments.length > 0);
    assert.deepEqual(pathProblems(index, path), [], `${index.size} spans`);
  }
});

/** The recorded figures: the milliseconds the path spends in a (service, name) group of the demo traces. */
const FIGURES: ReadonlyArray<readonly [trace: (typeof OTEL_DEMOS)[number], group: string, ms: number, share: number]> = [
  ['incident-cascade', 'SELECT FOR UPDATE inventory_slots (warehouse-svc)', 1788, 63],
  ['incident-cascade', 'Fulfillment/ReserveStock (fulfillment-svc)', 496, 17],
  ['ai-search-trace', 'LLMGateway/Generate (llm-gateway)', 519, 37],
  ['ai-search-trace', 'POST /docs_v4/_search (lexical-search)', 188, 13],
  ['worker-pool-trace', 'queue wait before process image', 337.7, 44],
  ['worker-pool-trace', 'transform (image-worker)', 145.3, 19],
  ['worker-pool-trace', 'image-tasks publish (job-scheduler)', 30.8, 4],
  ['checkout-trace', 'stripe_api_call (payment-service)', 750, 31],
  ['edge-auth-trace', 'SELECT entitlements FROM grants (policy-engine)', 45, 24],
];

for (const [name, group, ms, share] of FIGURES) {
  test(`critical path figures: ${name} spends ${ms}ms in ${group}`, () => {
    const index = demoIndex(name);
    const path = computeCriticalPath(index);
    const actual = pathMs(index, path).get(group);
    assert.ok(actual !== undefined, `${group} is on the path`);
    assert.ok(Math.abs(actual - ms) < 0.1, `${group}: ${actual} ≈ ${ms}`);
    assert.equal(Math.round((actual / path.totalMs) * 100), share);
  });
}

test('critical path finding: names the biggest groups, with the facts a host shows', () => {
  const finding = detectInsights(demoIndex('worker-pool-trace'), { detectors: ['critical-path'] })[0];
  assert.equal(finding.id, 'critical-path');
  assert.equal(finding.severity, 'info');
  assert.equal(finding.title, 'Where the time went');
  assert.match(finding.summary, /queue wait before `process image`: 337\.69ms \(44%\)/);
  assert.deepEqual(finding.facts[0], ['queue wait before process image', '337.69ms · 44%']);
  assert.ok(finding.facts.some(([label]) => label === 'Waiting in queues'));
  assert.equal(finding.impactMs, undefined);
  assert.equal(finding.window?.t0, 0);
  assert.ok(finding.spans.length <= 500);
  assert.ok(finding.primary !== null && finding.spans.includes(finding.primary));
});

test('critical path finding: a trace with no measurable duration still gets a finding', () => {
  const index = buildSpanIndex(trace(['svc', [span('only', undefined, 10, 10)]]));
  const [finding] = detectInsights(index, { detectors: ['critical-path'] });
  assert.equal(finding.id, 'critical-path');
  assert.equal(finding.primary, 'only');
});
