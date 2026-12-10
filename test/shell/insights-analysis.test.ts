/**
 * The AI analysis session of the insights file, on its own (the controller tests run it through the element's
 * rules): one request at a time, cancel and clear, answers that are dropped, and how the model is made.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AiAnalysis, AnalysisRequest, Insight } from '../../src/core/insights/index.ts';
import { buildSpanIndex } from '../../src/core/span-index.ts';
import { createAnalysisSession, type AnalysisAdvisor, type AnalysisParts } from '../../src/shell/insights/analysis.ts';
import { incident } from '../support/insights-rig.ts';

const insights: readonly Insight[] = [];

/** What `analyzeTrace` would give for an answer, without a model. */
const answer = (summary: string, error?: string): AiAnalysis => ({ summary, findings: [], sent: null, refs: new Map(), ...(error === undefined ? {} : { error }) });

/** A stand-in for `analyzeTrace` that the test settles by hand. */
function rig(overrides: Partial<AnalysisParts> = {}) {
  const calls: Array<{ advisor: AnalysisAdvisor; signal: AbortSignal; resolve(value: AiAnalysis): void; reject(error: unknown): void }> = [];
  const answers: AiAnalysis[] = [];
  const advisor: AnalysisAdvisor = async (_request: AnalysisRequest) => ({});
  const session = createAnalysisSession((analysis) => answers.push(analysis), {
    analyzeTrace: (_index, _insights, model, options) => new Promise((resolve, reject) => {
      calls.push({ advisor: model, signal: options.signal, resolve, reject });
    }),
    ...overrides,
  });
  return { session, calls, answers, advisor };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

test('nothing is asked without a model or without a trace', async () => {
  const { session, calls, advisor } = rig();
  assert.equal(await session.analyze(incident, insights, null), null);
  assert.equal(await session.analyze(buildSpanIndex({ resourceSpans: [] }), insights, advisor), null);
  assert.equal(calls.length, 0);
  assert.equal(session.running, false);
});

test('a second analyze while one runs gets the running one', async () => {
  const { session, calls, answers, advisor } = rig();
  const first = session.analyze(incident, insights, advisor);
  assert.equal(session.running, true);
  assert.equal(session.analyze(incident, insights, advisor), first);
  assert.equal(calls.length, 1);

  const done = answer('Done.');
  calls[0].resolve(done);
  assert.equal(await first, done);
  assert.equal(session.running, false);
  assert.equal(session.result, done);
  assert.deepEqual(answers, [done], 'the answer is reported once, before analyze resolves');
});

test('a function is the model as it is; chrome and any other text are made when asked', async () => {
  const made: string[] = [];
  const { session, calls, advisor } = rig({
    urlAdvisor: (url) => {
      made.push(url);
      return advisor;
    },
    chromeAdvisor: () => {
      made.push('chrome');
      return advisor;
    },
  });
  const model: AnalysisAdvisor = async () => ({});
  void session.analyze(incident, insights, model);
  assert.equal(calls[0].advisor, model);
  session.cancel();
  void session.analyze(incident, insights, 'chrome');
  session.cancel();
  void session.analyze(incident, insights, '/api/advice');
  session.cancel();
  assert.deepEqual(made, ['chrome', '/api/advice']);
});

test('cancel aborts the request, keeps the answer from before, and drops a late answer', async () => {
  const { session, calls, answers, advisor } = rig();
  const first = session.analyze(incident, insights, advisor);
  calls[0].resolve(answer('First.'));
  const kept = await first;

  const second = session.analyze(incident, insights, advisor);
  session.cancel();
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(session.running, false);
  assert.equal(session.result, kept, 'what was answered before stays');
  calls[1].resolve(answer('Too late.')); // a model that ignores the signal answers anyway
  assert.equal(await second, null);
  assert.equal(session.result, kept);
  assert.deepEqual(answers, [kept]);
});

test('clear aborts the request and drops the answer', async () => {
  const { session, calls, answers, advisor } = rig();
  const first = session.analyze(incident, insights, advisor);
  calls[0].resolve(answer('First.'));
  await first;
  const second = session.analyze(incident, insights, advisor);
  session.clear();
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(session.result, null);
  calls[1].resolve(answer('Too late.'));
  assert.equal(await second, null);
  assert.equal(session.result, null);
  assert.equal(answers.length, 1);
});

test('a new request after a cancel is not taken for the cancelled one', async () => {
  const { session, calls, advisor } = rig();
  const cancelled = session.analyze(incident, insights, advisor);
  session.cancel();
  const next = session.analyze(incident, insights, advisor);
  calls[0].resolve(answer('Old.'));
  assert.equal(await cancelled, null);
  assert.equal(session.running, true, 'the old answer does not end the new request');
  const fresh = answer('New.');
  calls[1].resolve(fresh);
  assert.equal(await next, fresh);
});

test('an answer for a trace that has gone is dropped', async () => {
  const { session, calls, answers, advisor } = rig();
  let current = true;
  const pending = session.analyze(incident, insights, advisor, () => current);
  current = false;
  calls[0].resolve(answer('Old trace.'));
  assert.equal(await pending, null);
  assert.equal(session.running, false);
  assert.equal(session.result, null);
  assert.deepEqual(answers, []);
});

test('an analysis that rejects ends the request as a failed analysis', async () => {
  const { session, calls, answers, advisor } = rig();
  const pending = session.analyze(incident, insights, advisor);
  calls[0].reject(new Error('the chunk broke'));
  const failed = await pending;
  assert.equal(failed?.error, 'the chunk broke');
  assert.equal(session.running, false);
  assert.equal(session.result, failed);
  assert.deepEqual(answers, [failed]);

  const text = session.analyze(incident, insights, advisor);
  calls[1].reject('plain text');
  assert.equal((await text)?.error, 'plain text');
});

test('a failure the analysis reports is kept like an answer, and the next request starts clean', async () => {
  const { session, calls, advisor } = rig();
  const pending = session.analyze(incident, insights, advisor);
  calls[0].resolve(answer('', 'HTTP 500'));
  assert.equal((await pending)?.error, 'HTTP 500');
  assert.equal(session.result?.error, 'HTTP 500');
  void session.analyze(incident, insights, advisor);
  await settle();
  assert.equal(calls.length, 2, 'Retry asks again');
  assert.equal(session.running, true);
  session.clear();
});
