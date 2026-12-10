/**
 * The data-quality detector: signs that the trace itself is incomplete or malformed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectDataQuality } from '../../src/core/insights/detect-quality.ts';
import { detectInsights } from '../../src/core/insights/detect.ts';
import { SpanKind, type Span } from '../../src/core/otel/trace.ts';
import { buildSpanIndex } from '../../src/core/span-index.ts';
import { demoLogsIndex } from '../support/demo-data.ts';
import { event, span, trace } from '../support/trace-builder.ts';
import { OTEL_DEMOS, demoIndex, perfIndex } from '../support/insights-data.ts';

const qualityOf = (spans: Span[], sourceSpanCount?: number) => detectDataQuality(buildSpanIndex(trace(['svc', spans])), { sourceSpanCount });
const byId = (found: ReturnType<typeof qualityOf>) => Object.fromEntries(found.map((insight) => [insight.id, insight]));

test('data quality: the legacy logs have two roots, 24 children outside their parents and four glued spans', () => {
  const found = byId(detectDataQuality(demoLogsIndex()));
  assert.deepEqual(Object.keys(found).filter((id) => !id.startsWith('quality:glued:')).sort(), ['quality:outside-parent', 'quality:roots']);

  const roots = found['quality:roots'];
  assert.equal(roots.severity, 'warning');
  assert.deepEqual(roots.facts.slice(0, 2), [['Roots', '2'], ['Orphans', '0']]);
  assert.equal(roots.spans.length, 2);
  assert.equal(roots.primary, '3a3f24de298ab89f');

  const outside = found['quality:outside-parent'];
  assert.equal(outside.spans.length, 24);
  assert.ok(Math.abs((outside.impactMs ?? 0) - 124_396) < 1, `largest overshoot ${outside.impactMs}`);
  assert.match(outside.summary, /^In 24 places a child span ends after its parent \(by up to 2\.07min\)/);
  assert.equal(outside.primary, outside.spans[0]);
  assert.deepEqual(outside.facts.slice(0, 2), [['Ends after its parent', '24'], ['Starts before its parent', '0']]);

  const glued = Object.values(found).filter((insight) => insight.id.startsWith('quality:glued:'));
  assert.deepEqual(glued.map((insight) => insight.summary.match(/^Span `[^`]*\/(\w+)`/)?.[1]), [
    'GetUserDetails', 'GetUserAccountPauseStatus', 'GetActiveUserLimitations', 'GetUserAccountData',
  ]);
  const details = glued[0];
  assert.deepEqual(details.facts, [['Duration', '2.08min'], ['Log lines', '38'], ['Largest gap', '1.10min'], ['Groups', '3']]);
  assert.match(details.summary, /: 30 log lines fall in the first 1\.84s, then lines come at ~56–59 s and ~125 s\. Check how logs are grouped into spans \(span-group-fields\)\.$/);
  assert.equal(details.primary, details.spans[0]);
  assert.equal(details.impactMs, 66_056.0);
});

test('data quality: no OTel demo trace has a finding, and the generated trace only has glued spans', () => {
  for (const name of OTEL_DEMOS) assert.deepEqual(detectDataQuality(demoIndex(name)), [], name);
  // the generator spreads a few log lines of a span far apart, which is what a glued span looks like
  const generated = detectDataQuality(perfIndex(50_000)).map((insight) => insight.id);
  assert.deepEqual(generated.filter((id) => !id.startsWith('quality:glued:')), []);
});

test('data quality: a span that ends before it starts is reported, the most negative first', () => {
  const found = byId(qualityOf([
    span('root', undefined, 0, 100),
    span('a', 'root', 50, 40),
    span('b', 'root', 60, 20),
  ]));
  assert.deepEqual(Object.keys(found), ['quality:negative']);
  const negative = found['quality:negative'];
  assert.deepEqual(negative.spans, ['b', 'a']);
  assert.equal(negative.primary, 'b');
  assert.equal(negative.impactMs, 40);
  assert.deepEqual(negative.facts.slice(0, 2), [['Spans', '2'], ['Largest', '-40.00ms']]);
});

test('data quality: a single root that names a parent is a partial trace', () => {
  const found = byId(qualityOf([span('root', 'gone', 0, 100), span('a', 'root', 10, 20)]));
  assert.deepEqual(Object.keys(found), ['quality:orphan-root']);
  assert.equal(found['quality:orphan-root'].severity, 'info');
  assert.equal(found['quality:orphan-root'].primary, 'root');
});

test('data quality: a root cut out of a parent cycle is not an orphan', () => {
  assert.deepEqual(qualityOf([span('a', 'b', 0, 100), span('b', 'a', 10, 20)]), []);
  assert.deepEqual(qualityOf([span('a', 'a', 0, 100)]), []);
});

test('data quality: several roots count their orphans', () => {
  const found = byId(qualityOf([span('r1', undefined, 0, 100), span('r2', 'gone', 10, 20), span('r3', 'gone', 30, 40)]));
  assert.deepEqual(Object.keys(found), ['quality:roots']);
  assert.deepEqual(found['quality:roots'].facts.slice(0, 2), [['Roots', '3'], ['Orphans', '2']]);
  assert.match(found['quality:roots'].summary, /^There are 3 roots; 2 of them name a parent that is not in the data\./);
  assert.deepEqual(found['quality:roots'].spans, ['r1', 'r2', 'r3']);
  assert.equal(found['quality:roots'].primary, 'r1');
});

test('data quality: repeated span ids are reported from what the index read, and sourceSpanCount overrides it', () => {
  const spans = [span('a', undefined, 0, 10), span('a', undefined, 0, 20)];
  const index = buildSpanIndex(trace(['svc', spans]));
  assert.equal(index.size, 1);
  assert.equal(index.sourceSize, 2);
  const [finding] = detectDataQuality(index);
  assert.equal(finding.id, 'quality:duplicates');
  assert.equal(finding.primary, null);
  assert.deepEqual(finding.spans, []);
  assert.deepEqual(finding.facts, [['Spans in the data', '2'], ['Distinct span ids', '1'], ['Repeated', '1']]);
  assert.deepEqual(detectDataQuality(index, { sourceSpanCount: 2 }), [finding]);
  assert.deepEqual(detectDataQuality(index, { sourceSpanCount: 1 }), [], 'an explicit count wins');
  assert.deepEqual(detectDataQuality({ ...index, sourceSize: undefined }), [], 'an index made by hand cannot tell');
  assert.deepEqual(detectDataQuality({ ...index, sourceSize: undefined }, { sourceSpanCount: 2 }), [finding]);
});

test('data quality: the whole detector set reports repeated ids with no option, as the element calls it', () => {
  const index = buildSpanIndex(trace(['svc', [span('a', undefined, 0, 10), span('b', 'a', 1, 5), span('b', 'a', 2, 6)]]));
  assert.equal(index.size, 2);
  assert.deepEqual(detectInsights(index).filter((insight) => insight.id === 'quality:duplicates').map((insight) => insight.facts[2]), [['Repeated', '1']]);
  const clean = buildSpanIndex(trace(['svc', [span('a', undefined, 0, 10), span('b', 'a', 1, 5)]]));
  assert.equal(clean.sourceSize, 2);
  assert.deepEqual(detectInsights(clean).filter((insight) => insight.id === 'quality:duplicates'), []);
});

test('data quality: outside-parent covers both directions, and skips async edges', () => {
  const found = byId(qualityOf([
    span('root', undefined, 10, 100),
    span('late', 'root', 50, 130),
    span('early', 'root', 5, 40),
    span('inside', 'root', 20, 30),
    span('pub', 'root', 20, 30, { kind: SpanKind.Producer }),
    span('consumer', 'pub', 200, 300, { kind: SpanKind.Consumer }),
    span('orphan-consumer', 'root', 400, 500, { kind: SpanKind.Consumer }),
  ]));
  const outside = found['quality:outside-parent'];
  assert.deepEqual(Object.keys(found), ['quality:outside-parent']);
  assert.deepEqual(outside.spans, ['late', 'early']);
  assert.equal(outside.impactMs, 30);
  assert.deepEqual(outside.facts.slice(0, 2), [['Ends after its parent', '1'], ['Starts before its parent', '1']]);
  assert.deepEqual(outside.facts[2], ['`late` in `root`', '+30.00ms']);
  assert.equal(outside.summary.startsWith('In 2 places a child span ends after its parent (by up to 30.00ms) or starts before it.'), true);
});

test('data quality: events more than 10 s apart split a span into groups', () => {
  const lines = [0, 100, 200, 30_000, 31_000, 90_000].map((ms, k) => event(`line${k}`, ms));
  const [finding] = qualityOf([span('long', undefined, 0, 100_000, { events: lines })]);
  assert.equal(finding.id, 'quality:glued:long');
  assert.match(finding.summary, /: 3 log lines fall in the first 200\.00ms, then lines come at ~30–31 s and ~90 s\./);
  assert.deepEqual(finding.facts.at(-1), ['Groups', '3']);
  assert.deepEqual(finding.window, { t0: 0, t1: 100_000 });

  const tight = [0, 100, 5_000, 9_000].map((ms, k) => event(`line${k}`, ms));
  assert.deepEqual(qualityOf([span('tight', undefined, 0, 10_000, { events: tight })]), []);
});

test('data quality: more than four groups end the list with a count, and at most 20 spans are reported', () => {
  const lines = [0, 20_000, 40_000, 60_000, 80_000, 100_000].map((ms, k) => event(`line${k}`, ms));
  const [finding] = qualityOf([span('long', undefined, 0, 110_000, { events: lines })]);
  assert.match(finding.summary, /1 log line falls in the first 0µs, then lines come at ~20 s, ~40 s, ~60 s and 2 more groups\./);

  const many = Array.from({ length: 25 }, (_, i) => span(`s${i}`, undefined, i, i + 100_000, { events: [event('a', i), event('b', i + 50_000 + i)] }));
  const glued = qualityOf(many).filter((insight) => insight.id.startsWith('quality:glued:'));
  assert.equal(glued.length, 20);
  assert.equal(glued[0].id, 'quality:glued:s24', 'the largest gap comes first');
});

test('data quality: an empty trace has nothing to report', () => {
  assert.deepEqual(detectDataQuality(buildSpanIndex({ resourceSpans: [] }), { sourceSpanCount: 3 }), []);
});
