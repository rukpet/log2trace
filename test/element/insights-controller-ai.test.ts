/**
 * The insights controller's AI analysis against a fake model that the test answers by hand: its phases, what aborts it,
 * and which model is asked.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANSWER, analysisOf, checkout, load, ofType, rig, settle, start } from '../support/insights-rig.ts';

test('without a model there is no AI phase, and analyzeTrace resolves null', async () => {
  const r = rig({ insights: true });
  load(r);
  await start(r);
  assert.equal(r.controller.aiPhase, 'none');
  assert.equal(r.panel?.last.ai.phase, 'none');
  assert.equal(await r.controller.analyze(), null);
  assert.equal(r.model.calls.length, 0);
  assert.deepEqual(ofType(r, 'trace-analyzed'), []);
});

test('analyzeTrace resolves null while insights is off', async () => {
  const r = rig({});
  load(r);
  assert.equal(await r.controller.analyze(), null);
  assert.equal(r.loads, 0);
});

test('the AI analysis goes idle, running, done, and reports the answer', async () => {
  const r = rig({ insights: true, insightsAdvisor: '/api/insights-advice' });
  load(r);
  await start(r);
  assert.deepEqual(r.urls, [], 'the model is made when it is asked');
  assert.equal(r.controller.aiPhase, 'idle');

  const pending = r.controller.analyze();
  assert.equal(r.controller.aiPhase, 'running');
  assert.equal(r.panel?.last.ai.phase, 'running');
  const again = r.controller.analyze();
  assert.equal(r.controller.analyze(), again, 'a second ask joins the running analysis');
  assert.equal(r.model.calls.length, 1);
  assert.deepEqual(r.urls, ['/api/insights-advice']);

  r.model.calls[0].resolve(ANSWER);
  const analysis = analysisOf(await pending);
  assert.equal(await again, analysis, 'and gets the same answer');
  assert.equal(analysis.error, undefined);
  assert.equal(r.controller.aiPhase, 'done');
  assert.equal(r.controller.aiAnalysis, analysis);
  assert.equal(r.panel?.last.ai.analysis, analysis);
  assert.deepEqual(ofType(r, 'trace-analyzed'), [{ analysis }]);
  assert.equal(analysis.sent, r.model.calls[0].request);
});

test('chrome is the model built into the browser', async () => {
  const r = rig({ insights: true, insightsAdvisor: ' chrome ' });
  load(r);
  await start(r);
  const pending = r.controller.analyze();
  assert.equal(r.chromeAdvisors, 1);
  assert.deepEqual(r.urls, []);
  r.controller.cancel();
  await pending;
});

test('a failed analysis is a failed phase with the error, and is reported', async () => {
  const r = rig({ insights: true, insightsAdvisor: '/x' });
  load(r);
  await start(r);
  const pending = r.controller.analyze();
  r.model.calls[0].reject(new Error('HTTP 500'));
  const analysis = analysisOf(await pending);
  assert.equal(analysis.error, 'HTTP 500');
  assert.equal(r.controller.aiPhase, 'failed');
  assert.equal(r.panel?.last.ai.phase, 'failed');
  assert.deepEqual(ofType(r, 'trace-analyzed'), [{ analysis }]);

  const again = r.controller.analyze();
  assert.equal(r.controller.aiPhase, 'running', 'Retry asks again');
  r.model.calls[1].resolve(ANSWER);
  assert.equal(analysisOf(await again).error, undefined);
});

test('new data aborts a running analysis, clears the answer and drops a late one', async () => {
  const r = rig({ insights: true, insightsAdvisor: '/x' });
  load(r);
  await start(r);
  const pending = r.controller.analyze();
  load(r, checkout);
  assert.equal(r.model.calls[0].signal?.aborted, true);
  assert.equal(r.controller.aiPhase, 'idle');
  assert.equal(await pending, null);
  r.model.calls[0].resolve(ANSWER); // a model that ignores the signal answers anyway
  await settle();
  assert.equal(r.controller.aiAnalysis, null);
  assert.deepEqual(ofType(r, 'trace-analyzed'), []);

  const done = r.controller.analyze();
  r.model.calls[1].resolve({ summary: 'Fine.', findings: [] });
  assert.ok((await done) !== null);
  load(r);
  assert.equal(r.controller.aiAnalysis, null, 'an answer belongs to the trace it was asked about');
  assert.equal(r.controller.aiPhase, 'idle');
});

test('another model aborts and clears, whether it comes from the attribute or the callback', async () => {
  const r = rig({ insights: true, insightsAdvisor: '/one' });
  load(r);
  await start(r);
  const first = r.controller.analyze();
  r.config = { insights: true, insightsAdvisor: '/two' };
  r.controller.configure();
  assert.equal(r.model.calls[0].signal?.aborted, true);
  assert.equal(await first, null);

  const second = r.controller.analyze();
  r.model.calls[1].resolve(ANSWER);
  await second;
  assert.equal(r.controller.aiPhase, 'done');
  r.config = { insights: true, insightsAdvisor: '/two' }; // the same model again changes nothing
  r.controller.configure();
  assert.equal(r.controller.aiPhase, 'done');

  r.callback = async () => ANSWER;
  r.controller.configure();
  assert.equal(r.controller.aiPhase, 'idle', 'a callback is another model');
  assert.equal(r.controller.aiAnalysis, null);

  r.callback = null;
  r.config = { insights: true };
  r.controller.configure();
  assert.equal(r.controller.aiPhase, 'none');
});

test('analyzeCallback is used instead of insights-advisor', async () => {
  const r = rig({ insights: true, insightsAdvisor: '/x' });
  r.callback = (request, signal) => r.model.advisor(request, signal);
  load(r);
  await start(r);
  const pending = r.controller.analyze();
  assert.deepEqual(r.urls, []);
  assert.equal(r.model.calls.length, 1);
  r.model.calls[0].resolve(ANSWER);
  assert.equal(analysisOf(await pending).error, undefined);

  r.callback = null;
  r.config = { insights: true };
  r.controller.configure();
  assert.equal(r.controller.aiPhase, 'none', 'with the callback gone and no attribute there is no model');
});

test('a callback alone makes a model, and the analysis waits for the code to load', async () => {
  const r = rig({ insights: true }, { hold: true });
  r.callback = r.model.advisor;
  load(r);
  r.controller.configure();
  const pending = r.controller.analyze();
  r.release();
  await settle();
  assert.equal(r.model.calls.length, 1);
  r.model.calls[0].resolve(ANSWER);
  assert.equal(analysisOf(await pending).error, undefined);
});

test('cancel stops the request and reports nothing; dispose also drops the panel and the answer', async () => {
  const r = rig({ insights: true, insightsAdvisor: '/x' });
  load(r);
  await start(r);
  const pending = r.controller.analyze();
  r.controller.cancel();
  assert.equal(r.model.calls[0].signal?.aborted, true);
  assert.equal(await pending, null);
  assert.equal(r.controller.aiPhase, 'idle');
  assert.deepEqual(ofType(r, 'trace-analyzed'), []);

  const next = r.controller.analyze();
  r.model.calls[1].resolve(ANSWER);
  await next;
  const panel = r.panel;
  r.controller.dispose();
  assert.equal(r.controller.aiAnalysis, null);
  assert.deepEqual(r.controller.insights, []);
  assert.equal(panel?.disposed, true);
  assert.deepEqual(r.gone, [panel]);
  assert.equal(r.buttons.at(-1)?.visible, false);
  assert.deepEqual(ofType(r, 'insights-changed').at(-1), { insights: [] });

  load(r, checkout);
  assert.deepEqual(r.controller.insights, [], 'a disposed controller ignores data');
  assert.equal(await r.controller.analyze(), null);
});

test('removing insights while the analysis runs aborts it', async () => {
  const r = rig({ insights: true, insightsAdvisor: '/x' });
  load(r);
  await start(r);
  const pending = r.controller.analyze();
  r.config = { insightsAdvisor: '/x' };
  r.controller.configure();
  assert.equal(r.model.calls[0].signal?.aborted, true);
  assert.equal(await pending, null);
  assert.equal(r.controller.aiAnalysis, null);
});

test('a card of the model that was chosen is not the current one once its answer is replaced or dropped', async () => {
  const r = rig({ insights: true, insightsAdvisor: '/x' });
  load(r);
  await start(r);
  let pending = r.controller.analyze();
  r.model.calls[0].resolve(ANSWER);
  await pending;
  assert.equal(r.controller.focusInsight('ai:1'), true);
  assert.equal(r.controller.current, 'ai:1');
  pending = r.controller.analyze(); // Re-run: the new `ai:1` is another card
  r.model.calls[1].resolve(ANSWER);
  await pending;
  assert.equal(r.controller.current, null);
  assert.equal(r.panel?.last.current, null);

  const rule = r.controller.insights[0].id;
  r.controller.focusInsight(rule);
  r.config = { insights: true, insightsAdvisor: '/y' }; // another model drops the answer, not the rule card
  r.controller.configure();
  assert.equal(r.controller.aiAnalysis, null);
  assert.equal(r.controller.current, rule);
});

for (const phase of ['loading', 'error'] as const) {
  test(`a new load (${phase}) puts the old trace's findings and answer away; a ready trace brings findings back`, async () => {
    const r = rig({ insights: true, insightsAdvisor: '/api/insights-advice' });
    load(r);
    await start(r);
    assert.ok(r.controller.insights.length > 0);
    const pending = r.controller.analyze();
    assert.equal(r.model.calls.length, 1);
    r.events.length = 0;

    // a data-url that is still on its way, or failed: the store keeps the old index
    r.store.setPhase(phase, phase === 'error' ? 'Failed to load: Not Found' : undefined);
    r.store.flushSync();
    assert.equal(r.model.calls[0].signal?.aborted, true, 'the question about the old trace is given up');
    assert.deepEqual(r.controller.insights, []);
    assert.equal(r.buttons.at(-1)?.visible, false, 'no button beside the loading or the error');
    assert.deepEqual(ofType(r, 'insights-changed'), [{ insights: [] }]);
    assert.equal(await r.controller.analyze(), null, 'nothing is asked about a trace that is not on screen');
    assert.equal(r.model.calls.length, 1);

    // the old model answers anyway
    r.model.calls[0].resolve(ANSWER);
    assert.equal(await pending, null);
    assert.equal(r.controller.aiAnalysis, null);
    assert.deepEqual(ofType(r, 'trace-analyzed'), []);

    // the same trace back on screen (the store only sets the phase), or another one: the findings are computed again
    load(r, phase === 'error' ? checkout : r.store.state.data.index);
    assert.ok(r.controller.insights.length > 0);
    assert.equal(r.buttons.at(-1)?.visible, true);
    assert.equal(r.controller.aiPhase, 'idle');
  });
}
