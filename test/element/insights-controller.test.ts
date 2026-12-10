/**
 * The insights controller against a real store and a fake panel: when the code loads, the findings, and choosing a finding.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INSIGHT_DETECTORS } from '../../src/core/insights/index.ts';
import { DETECTOR_NAMES } from '../../src/element/insights-controller.ts';
import { ANSWER, FakePanel, analysisOf, checkout, incident, load, ofType, rig, settle, start } from '../support/insights-rig.ts';

test('the code is loaded when insights is set, and not before', async () => {
  const r = rig({});
  load(r);
  await start(r);
  assert.equal(r.loads, 0);
  assert.equal(r.panel, null);

  r.config = { insights: true };
  await start(r);
  assert.equal(r.loads, 1);
  assert.ok(r.panel !== null);
  assert.ok(r.controller.insights.length > 0, 'the findings are computed once the code is here');
  assert.deepEqual(ofType(r, 'insights-changed'), [{ insights: r.controller.insights }]);
  assert.deepEqual(r.buttons.at(-1), { count: r.controller.insights.length, severity: 'error', visible: true });
  assert.equal((r.panel as FakePanel | null)?.last.current, null);
});

test('insights false is off: nothing is loaded, and setting it to false turns a running panel off', async () => {
  const r = rig({ insights: false });
  load(r);
  await start(r);
  assert.equal(r.loads, 0);
  assert.equal(r.panel, null);

  r.config = { insights: true };
  await start(r);
  const panel = r.panel as FakePanel | null;
  assert.ok(panel !== null);
  r.config = { insights: false };
  await start(r);
  assert.deepEqual(r.gone, [panel]);
  assert.deepEqual(r.controller.insights, []);
  assert.equal(r.buttons.at(-1)?.visible, false);
});

test('without data the button stays hidden, and the findings come with the data', async () => {
  const r = rig({ insights: true });
  await start(r);
  assert.deepEqual(r.controller.insights, []);
  assert.equal(r.buttons.at(-1)?.visible, false);
  load(r);
  assert.ok(r.controller.insights.length > 0);
  assert.equal(r.buttons.at(-1)?.visible, true);
});

test('a code that arrives after dispose is ignored', async () => {
  const r = rig({ insights: true }, { hold: true });
  load(r);
  r.controller.configure();
  r.controller.dispose();
  r.release();
  await settle();
  assert.equal(r.panel, null);
  assert.deepEqual(r.events, []);
  assert.deepEqual(r.controller.insights, []);
});

test('a code that arrives after insights was removed is ignored, and setting it again loads', async () => {
  const r = rig({ insights: true }, { hold: true });
  load(r);
  r.controller.configure();
  r.config = {};
  r.controller.configure();
  r.release();
  await settle();
  assert.equal(r.panel, null);

  r.config = { insights: true };
  r.controller.configure();
  assert.equal(r.loads, 2);
});

test('a failed load is reported, and the next data change tries again', async () => {
  const r = rig({ insights: true }, { failFirst: true });
  load(r);
  await start(r);
  assert.equal(r.controller.loadError, 'Could not load the insights code: offline');
  assert.ok(r.statusChanges > 0);
  assert.equal(r.panel, null);

  load(r, checkout);
  await settle();
  assert.equal(r.loads, 2);
  assert.equal(r.controller.loadError, null);
  assert.ok(r.panel !== null);
  assert.ok(r.controller.insights.length > 0);
});

test('the findings are computed again for new data, and reported', async () => {
  const r = rig({ insights: true });
  load(r);
  await start(r);
  const first = r.controller.insights;
  load(r, checkout);
  assert.notDeepEqual(r.controller.insights.map((insight) => insight.id), first.map((insight) => insight.id));
  assert.equal(ofType(r, 'insights-changed').length, 2);
  assert.equal(r.panel?.last.insights, r.controller.insights);
});

test('a list in insights runs only those detectors', async () => {
  const r = rig({ insights: ['retries'] });
  load(r);
  await start(r);
  assert.ok(r.controller.insights.length > 0);
  assert.ok(r.controller.insights.every((insight) => insight.kind === 'retry'));
  r.config = { insights: true };
  r.controller.configure();
  assert.ok(r.controller.insights.some((insight) => insight.kind === 'error-source'), 'a changed list is taken at once');
});


test('focusInsight selects the spans with the main one first, opens its ancestors and reveals it', async () => {
  const r = rig({ insights: true });
  load(r);
  await start(r);
  const finding = r.controller.insights.find((insight) => insight.kind === 'error-source' && insight.spans.length > 1);
  assert.ok(finding !== undefined && finding.primary !== null);
  r.store.collapseAll();
  r.store.flushSync();

  assert.equal(r.controller.focusInsight(finding.id), true);
  const { selection } = r.store.state;
  assert.equal(selection.primary, finding.primary);
  assert.deepEqual([...selection.ids].sort(), [...finding.spans].sort());
  const row = incident.spans.get(finding.primary)?.idx as number;
  const parent = incident.table.parent[row];
  assert.ok(parent >= 0 && !r.store.state.collapsed.hasRow(parent), 'the ancestors of the main span are open');
  assert.deepEqual(r.revealed, [finding.primary]);
  assert.equal(r.panel?.last.current, finding.id);
  assert.deepEqual(ofType(r, 'insight-selected'), [{ id: finding.id, spans: [finding.primary, ...finding.spans.filter((id) => id !== finding.primary)], primary: finding.primary }]);

  r.controller.focusInsight(finding.id);
  assert.deepEqual(r.revealed, [finding.primary, finding.primary], 'the same finding again reveals again');
  assert.equal(r.controller.focusInsight('no-such-finding'), false);
  assert.equal(ofType(r, 'insight-selected').length, 2);
});

test('a selection made elsewhere clears the current finding', async () => {
  const r = rig({ insights: true });
  load(r);
  await start(r);
  const finding = r.controller.insights.find((insight) => insight.primary !== null);
  assert.ok(finding !== undefined);
  r.controller.focusInsight(finding.id);
  assert.equal(r.controller.current, finding.id);

  r.store.setSelection([incident.roots[0]], { origin: 'waterfall-1' });
  r.store.flushSync();
  assert.equal(r.controller.current, null);
  assert.equal(r.panel?.last.current, null);
});

test('a finding of the model is focused by its id, and a link in a text selects one span', async () => {
  const r = rig({ insights: true, insightsAdvisor: '/x' });
  load(r);
  await start(r);
  assert.equal(r.controller.focusInsight('ai:1'), false, 'there is no such card yet');
  const pending = r.controller.analyze();
  r.model.calls[0].resolve(ANSWER);
  const analysis = analysisOf(await pending);
  const card = analysis.findings[0];
  assert.equal(r.controller.focusInsight('ai:1'), true);
  assert.equal(r.store.state.selection.primary, card.primary);
  assert.deepEqual(r.revealed, [card.primary]);

  const other = incident.roots[0];
  r.panel?.events.onFocusSpan(other);
  assert.deepEqual([...r.store.state.selection.ids], [other]);
  assert.equal(r.controller.current, null);
  assert.equal(r.revealed.at(-1), other);
});

test('a finding about the trace as a whole selects nothing, and still reports', async () => {
  const r = rig({ insights: true, insightsAdvisor: '/x' });
  load(r);
  await start(r);
  r.controller.focusInsight(r.controller.insights.find((insight) => insight.primary !== null)?.id as string);
  const before = r.store.state.selection;
  // a card of the model that names no span of the brief has no span either
  const pending = r.controller.analyze();
  r.model.calls[0].resolve({ summary: 's', findings: [{ title: 'About the whole trace', severity: 'info', explanation: '', spans: ['s999'], basedOn: null }] });
  await pending;
  assert.equal(r.controller.focusInsight('ai:1'), true);
  assert.equal(r.store.state.selection, before);
  assert.deepEqual(ofType(r, 'insight-selected').at(-1), { id: 'ai:1', spans: [], primary: null });
});

test('an insights list that names no detector runs them all, and the unknown names are warned about once', async () => {
  const warned: unknown[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => warned.push(args);
  try {
    const all = rig({ insights: true });
    load(all);
    await start(all);
    const r = rig({ insights: ['error'] });
    load(r);
    await start(r);
    assert.deepEqual(r.controller.insights.map((i) => i.id), all.controller.insights.map((i) => i.id), 'insights="error" is not a clean trace');
    r.controller.configure();
    assert.equal(warned.length, 1);
    assert.match(String((warned[0] as unknown[])[0]), /"error"/);
  } finally {
    console.warn = warn;
  }
});

test('the detector names the element knows are the ones detectInsights runs', () => {
  assert.deepEqual(DETECTOR_NAMES, INSIGHT_DETECTORS);
});

test('zoom shows the time range of a finding, escape returns to the view, the panel button focuses', async () => {
  const r = rig({ insights: true });
  load(r);
  await start(r);
  const finding = r.controller.insights.find((insight) => insight.window !== undefined);
  assert.ok(finding?.window !== undefined);
  r.panel?.events.onZoom(finding.id);
  assert.deepEqual(r.store.state.window, finding.window);
  assert.equal(r.store.state.selection.primary, null, 'zoom does not select');

  r.panel?.events.onEscape();
  assert.equal(r.focusView, 1);
  assert.equal(r.controller.focusPanel(), true);
  assert.equal(r.panel?.focused, 1);
});
