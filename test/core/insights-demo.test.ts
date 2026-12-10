/**
 * Insights on the demo data: what `detectInsights` says about each demo trace (a characterisation:
 * a failure here means a detector changed behaviour; update the list on purpose), how the findings
 * are ranked, the detector option, the selector, and the time it takes on a 50K-span trace.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInsightsSelector, detectInsights, INSIGHT_DETECTORS, type InsightDetector } from '../../src/core/insights/index.ts';
import { buildSpanIndex } from '../../src/core/span-index.ts';
import { createTraceStore } from '../../src/core/store.ts';
import type { TraceData } from '../../src/core/otel/trace.ts';
import { demoLogsIndex, readDemoJson } from '../support/demo-data.ts';
import { OTEL_DEMOS, demoIndex, perfIndex } from '../support/insights-data.ts';

/** `severity id` of the findings, sorted. */
const summarised = (insights: ReturnType<typeof detectInsights>): string[] => insights.map((i) => `${i.severity} ${i.id}`).sort();

test('insights: the findings of each demo trace', () => {
  assert.deepEqual(summarised(detectInsights(demoIndex('incident-cascade'))), [
    'error error:inc-00', 'info critical-path', 'warning retry:inc-att-1-c',
  ]);
  assert.deepEqual(summarised(detectInsights(demoIndex('ai-search-trace'))), [
    'info critical-path', 'info error:rag-llm-fail-c', 'info retry:rag-llm-fail-c',
  ]);
  assert.deepEqual(summarised(detectInsights(demoIndex('worker-pool-trace'))), [
    'info critical-path', 'warning error:122540943ab7e809',
  ]);
  assert.deepEqual(summarised(detectInsights(demoIndex('checkout-trace'))), ['info critical-path']);
  assert.deepEqual(summarised(detectInsights(demoIndex('edge-auth-trace'))), ['info critical-path']);
  assert.deepEqual(summarised(detectInsights(demoLogsIndex())), [
    'error error:3a3f24de298ab89f',
    'info critical-path',
    'info error:403a0455d0bd1d76',
    'info error:72dab00e13c0ed4f',
    'warning quality:glued:1d7249376e21adb8',
    'warning quality:glued:29b90d147a687195',
    'warning quality:glued:3c677b88e35669a9',
    'warning quality:glued:b918dd9d533c06fe',
    'warning quality:outside-parent',
    'warning quality:roots',
  ]);
});

test('insights: edge-auth and checkout have no error or warning findings', () => {
  for (const name of ['edge-auth-trace', 'checkout-trace'] as const) {
    assert.deepEqual(detectInsights(demoIndex(name)).filter((i) => i.severity !== 'info'), [], name);
  }
});

test('insights: findings are ranked by severity, then impact, then id', () => {
  const found = detectInsights(demoLogsIndex());
  const rank = { error: 0, warning: 1, info: 2 };
  for (let k = 1; k < found.length; k++) {
    const [a, b] = [found[k - 1], found[k]];
    assert.ok(rank[a.severity] <= rank[b.severity], `${a.id} before ${b.id}`);
    if (a.severity === b.severity) {
      assert.ok((a.impactMs ?? 0) >= (b.impactMs ?? 0), `${a.id} (${a.impactMs}) before ${b.id} (${b.impactMs})`);
    }
  }
  assert.equal(found[0].id, 'error:3a3f24de298ab89f');
});

test('insights: the same data gives the same findings, with the same ids, twice', () => {
  for (const index of [...OTEL_DEMOS.map((name) => demoIndex(name)), demoLogsIndex()]) {
    assert.deepEqual(detectInsights(index), detectInsights(index));
  }
  // and from a freshly built index of the same data
  const data = readDemoJson('data/incident-cascade.json') as TraceData;
  assert.deepEqual(detectInsights(buildSpanIndex(data)), detectInsights(buildSpanIndex(data)));
});

test('insights: the detectors option runs only the named detectors and ignores unknown names', () => {
  const index = demoIndex('incident-cascade');
  const ids = (detectors: readonly string[]): string[] => detectInsights(index, { detectors: detectors as InsightDetector[] }).map((i) => i.id);
  assert.deepEqual(ids(['errors']), ['error:inc-00']);
  assert.deepEqual(ids(['retries']), ['retry:inc-att-1-c']);
  assert.deepEqual(ids(['critical-path']), ['critical-path']);
  assert.deepEqual(ids(['data-quality']), []);
  assert.deepEqual(ids(['retries', 'nonsense']), ['retry:inc-att-1-c']);
  assert.deepEqual(ids([]), []);
  assert.deepEqual(summarised(detectInsights(index, { detectors: INSIGHT_DETECTORS })), summarised(detectInsights(index)));
});

test('insights: duplicate ids are reported only when the caller says how many spans the source had', () => {
  const index = demoIndex('checkout-trace');
  assert.deepEqual(detectInsights(index).map((i) => i.id), ['critical-path']);
  const ids = detectInsights(index, { sourceSpanCount: index.size + 3 }).map((i) => i.id);
  assert.deepEqual(ids, ['quality:duplicates', 'critical-path']);
});

test('insights: an empty index has no findings, and every finding has its documented shape', () => {
  assert.deepEqual(detectInsights(buildSpanIndex({ resourceSpans: [] })), []);
  for (const finding of detectInsights(demoLogsIndex())) {
    assert.ok(finding.title.length > 0 && finding.summary.length > 0);
    assert.ok(finding.spans.length <= 500);
    assert.ok(finding.primary === null || demoLogsIndex().spans.has(finding.primary));
    for (const id of finding.spans) assert.ok(demoLogsIndex().spans.has(id), id);
    for (const row of finding.facts) assert.equal(row.length, 2);
    assert.doesNotThrow(() => JSON.stringify(finding));
  }
});

test('insights: the selector keeps its result while the same index is loaded and recomputes for a new one', () => {
  const store = createTraceStore();
  const selector = createInsightsSelector();
  assert.deepEqual(store.derive(selector), []);
  store.setData(demoIndex('incident-cascade'));
  const first = store.derive(selector);
  assert.deepEqual(first.map((i) => i.id).sort(), ['critical-path', 'error:inc-00', 'retry:inc-att-1-c']);
  assert.equal(store.derive(selector), first);
  store.setSelection(['inc-00']);
  assert.equal(store.derive(selector), first, 'a selection change does not recompute');
  store.setData(demoIndex('checkout-trace'));
  assert.deepEqual(store.derive(selector).map((i) => i.id), ['critical-path']);

  const onlyErrors = createInsightsSelector({ detectors: ['errors'] });
  assert.deepEqual(store.derive(onlyErrors), []);
});

test('insights: detectInsights on a 50K-span trace finishes well under a second', () => {
  const index = perfIndex(50_000);
  detectInsights(index); // warm up
  const started = performance.now();
  const found = detectInsights(index);
  const elapsed = performance.now() - started;
  assert.ok(found.some((i) => i.id === 'critical-path'));
  assert.ok(elapsed < 1000, `took ${elapsed.toFixed(1)}ms`);
});
