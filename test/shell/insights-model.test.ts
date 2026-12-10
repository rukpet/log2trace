/**
 * What the insights panel says: the line about the trace, the card captions, the order of the cards, the AI section's
 * texts per phase, text cut into code and links; and what the toolbar button needs (the worst severity, its words).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectInsights, type AiAnalysis, type Insight, type InsightSeverity } from '../../src/core/insights/index.ts';
import { highestSeverity, insightsButtonLabel } from '../../src/shell/insights-model.ts';
import { NO_MODEL_HINT, aiCaption, aiSection, insightCaption, isClean, orderBySeverity, textSegments, traceSummaryLine } from '../../src/shell/insights/model.ts';
import { demoIndex } from '../support/insights-data.ts';

const finding = (id: string, severity: InsightSeverity, extra: Partial<Insight> = {}): Insight => ({
  id, kind: 'retry', severity, title: id, summary: '', spans: [], primary: null, facts: [], ...extra,
});

test('the line about a trace has the duration, the span count and the errors, and leaves out zero errors', () => {
  const incident = demoIndex('incident-cascade');
  const errors = incident.table.status.reduce((sum, status) => sum + (status === 2 ? 1 : 0), 0);
  assert.ok(errors > 0);
  assert.match(traceSummaryLine(incident), new RegExp(`^[\\d.]+(µs|ms|s|min) · ${incident.size} spans · ${errors} errors?$`));
  const clean = demoIndex('worker-pool-trace');
  const line = traceSummaryLine(clean);
  assert.match(line, /^[\d.]+(µs|ms|s|min) · \d+ spans/);
  assert.equal(line.includes('error'), clean.table.status.some((status) => status === 2));
  assert.equal(traceSummaryLine(demoIndex('checkout-trace')).includes(' · 12 spans'), true);
});

test('a caption says how many spans and how long, and leaves out what the finding does not have', () => {
  assert.equal(insightCaption({ spans: ['a', 'b', 'c'], impactMs: 1560 }), '3 spans · 1.56s');
  assert.equal(insightCaption({ spans: ['a'], impactMs: 12.5 }), '1 span · 12.50ms');
  assert.equal(insightCaption({ spans: ['a', 'b'] }), '2 spans');
  assert.equal(insightCaption({ spans: [], impactMs: 0 }), '');
  assert.equal(aiCaption(2), '2 spans');
  assert.equal(aiCaption(0), '');
});

test('cards are ordered by severity and keep their order within one', () => {
  const items = [finding('i1', 'info'), finding('w1', 'warning'), finding('e1', 'error'), finding('i2', 'info'), finding('e2', 'error'), finding('w2', 'warning')];
  assert.deepEqual(orderBySeverity(items).map((item) => item.id), ['e1', 'e2', 'w1', 'w2', 'i1', 'i2']);
  assert.deepEqual(items.map((item) => item.id), ['i1', 'w1', 'e1', 'i2', 'e2', 'w2'], 'the list given is not changed');
});

test('the button takes the worst severity, and says the count when there is one', () => {
  assert.equal(highestSeverity([]), null);
  assert.equal(highestSeverity([finding('a', 'info'), finding('b', 'warning')]), 'warning');
  assert.equal(highestSeverity([finding('a', 'info'), finding('b', 'error'), finding('c', 'warning')]), 'error');
  assert.equal(insightsButtonLabel(0), 'Insights');
  assert.equal(insightsButtonLabel(4), 'Insights · 4');
});

test('a trace is clean when it has no findings or only the critical path', () => {
  assert.equal(isClean([]), true);
  assert.equal(isClean([finding('critical-path', 'info', { kind: 'critical-path' })]), true);
  assert.equal(isClean(detectInsights(demoIndex('incident-cascade'))), false);
  assert.equal(isClean([finding('critical-path', 'info', { kind: 'critical-path' }), finding('r', 'info')]), false);
});

test('the AI section says what each phase needs to say', () => {
  assert.deepEqual(aiSection({ phase: 'none', analysis: null }), { phase: 'none', text: NO_MODEL_HINT, analysis: null });
  assert.equal(aiSection({ phase: 'idle', analysis: null }).text, null);
  assert.equal(aiSection({ phase: 'running', analysis: null }).text, 'Analysing…');
  const failed: AiAnalysis = { summary: '', findings: [], sent: null, error: 'HTTP 500', refs: new Map() };
  assert.equal(aiSection({ phase: 'failed', analysis: failed }).text, 'HTTP 500');
  assert.equal(aiSection({ phase: 'failed', analysis: null }).text, 'The analysis failed');
  const done: AiAnalysis = { summary: 'Fine.', findings: [], sent: null, refs: new Map() };
  assert.equal(aiSection({ phase: 'done', analysis: done }).analysis, done);
  assert.equal(aiSection({ phase: 'done', analysis: failed }).phase, 'failed', 'an analysis with an error is a failure');
  assert.equal(aiSection({ phase: 'done', analysis: null }).phase, 'idle');
  assert.match(NO_MODEL_HINT, /`insights-advisor`/);
});

test('a text is cut into plain parts, code and links to spans', () => {
  const refs = new Map([['s6', 'span-six'], ['s1', 'span-one']]);
  assert.deepEqual(textSegments('The `db` call [s6] failed, see [s1, s9] and [s7].', refs), [
    { kind: 'text', text: 'The ' },
    { kind: 'code', text: 'db' },
    { kind: 'text', text: ' call ' },
    { kind: 'ref', text: '[s6]', spanId: 'span-six' },
    { kind: 'text', text: ' failed, see [' },
    { kind: 'ref', text: 's1', spanId: 'span-one' },
    { kind: 'text', text: ', s9] and [s7].' },
  ]);
  assert.deepEqual(textSegments('See [s6] and `x`'), [{ kind: 'text', text: 'See [s6] and ' }, { kind: 'code', text: 'x' }], 'without refs a ref is plain text');
  assert.deepEqual(textSegments(''), []);
});
