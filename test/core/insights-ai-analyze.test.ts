/**
 * analyzeTrace: the whole round trip with a fake advisor, and every way it can fail.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeTrace, detectInsights, type AdvisorSignal, type AnalysisRequest, type ModelAdvisor,
} from '../../src/core/insights/index.ts';
import { demoIndex } from '../support/insights-data.ts';

const index = demoIndex('incident-cascade');
const insights = detectInsights(index);

const answer = {
  summary: 'The order failed in [s1].',
  findings: [{ title: 'Lock timeout', severity: 'error', explanation: 'See [s1].', spans: ['s1'], basedOn: 'r1' }],
};

/** An advisor the test settles by hand. */
function deferredAdvisor() {
  const received: { request?: AnalysisRequest; signal?: AdvisorSignal } = {};
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const advisor: ModelAdvisor<AnalysisRequest> = (request, signal) => {
    received.request = request;
    received.signal = signal;
    return new Promise((res, rej) => { resolve = res; reject = rej; });
  };
  return { advisor, received, resolve: (value: unknown) => resolve(value), reject: (error: unknown) => reject(error) };
}

test('analyze: an answer becomes a summary and findings, and sent is what the advisor received', async () => {
  const fake = deferredAdvisor();
  const pending = analyzeTrace(index, insights, fake.advisor);
  fake.resolve(answer);
  const analysis = await pending;
  assert.equal(analysis.error, undefined);
  assert.equal(analysis.summary, 'The order failed in [s1].');
  assert.equal(analysis.findings.length, 1);
  assert.equal(analysis.findings[0].primary, 'inc-att-1-db');
  assert.equal(analysis.findings[0].basedOn, insights[0].id);
  assert.equal(analysis.sent, fake.received.request);
  assert.deepEqual(Object.keys(analysis.sent as AnalysisRequest), ['prompt', 'schema', 'brief']);
  assert.equal(analysis.refs.get('s1'), 'inc-att-1-db');
  assert.equal(fake.received.signal?.aborted, false);
});

test('analyze: an answer in text is read too', async () => {
  const analysis = await analyzeTrace(index, insights, async () => `Sure!\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``);
  assert.equal(analysis.error, undefined);
  assert.equal(analysis.findings.length, 1);
});

test('analyze: the options of the brief are used', async () => {
  let sent: AnalysisRequest | undefined;
  await analyzeTrace(index, insights, async (request) => { sent = request; return answer; }, { maxSpans: 3 });
  assert.equal(sent?.brief.spans.length, 3);
});

test('analyze: an advisor that throws or rejects gives its message', async () => {
  const rejected = await analyzeTrace(index, insights, () => Promise.reject(new Error('the advisor answered 503: overloaded')));
  assert.equal(rejected.error, 'the advisor answered 503: overloaded');
  assert.deepEqual(rejected.findings, []);
  assert.equal(rejected.summary, '');
  assert.ok(rejected.sent !== null, 'the request that was sent is still reported');
  const thrown = await analyzeTrace(index, insights, () => { throw new Error('no model'); });
  assert.equal(thrown.error, 'no model');
  assert.ok(thrown.sent !== null);
  assert.equal((await analyzeTrace(index, insights, () => Promise.reject('plain text'))).error, 'plain text');
  assert.equal((await analyzeTrace(index, insights, () => Promise.reject(undefined))).error, 'the model failed');
});

test('analyze: an answer that cannot be read gives the message of readAnalysis', async () => {
  for (const bad of ['I cannot help with that.', {}, 17]) {
    const analysis = await analyzeTrace(index, insights, async () => bad);
    assert.equal(analysis.error, "the model's answer could not be read");
    assert.ok(analysis.sent !== null);
  }
});

test('analyze: no answer in time is an error, and the advisor is told to stop', async () => {
  const fake = deferredAdvisor();
  const started = Date.now();
  const analysis = await analyzeTrace(index, insights, fake.advisor, { timeoutMs: 30 });
  assert.ok(Date.now() - started < 2000);
  assert.equal(analysis.error, 'the model did not answer within 30 ms');
  assert.equal(fake.received.signal?.aborted, true);
  assert.ok(analysis.sent !== null);
  fake.resolve(answer); // a late answer changes nothing
  assert.equal((await analyzeTrace(index, insights, async () => answer, { timeoutMs: 60_000 })).error, undefined);
});

test('analyze: the timeout is told in seconds when it is long', async () => {
  const analysis = await analyzeTrace(index, insights, deferredAdvisor().advisor, { timeoutMs: 1100 });
  assert.equal(analysis.error, 'the model did not answer within 1 second');
});

test('analyze: a cancel by the caller is an error, and the advisor is told to stop', async () => {
  const controller = new AbortController();
  const fake = deferredAdvisor();
  const pending = analyzeTrace(index, insights, fake.advisor, { signal: controller.signal });
  assert.equal(fake.received.signal?.aborted, false);
  controller.abort();
  const analysis = await pending;
  assert.equal(analysis.error, 'the analysis was cancelled');
  assert.equal(fake.received.signal?.aborted, true);
  fake.reject(new Error('aborted by the advisor')); // the advisor's own failure after the cancel is not reported
  assert.equal(analysis.error, 'the analysis was cancelled');
});

test('analyze: a signal that is already aborted does not call the advisor', async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;
  const analysis = await analyzeTrace(index, insights, async () => { called = true; return answer; }, { signal: controller.signal });
  assert.equal(called, false);
  assert.equal(analysis.error, 'the analysis was cancelled');
  assert.equal(analysis.sent, null);
});

test('analyze: it never rejects, whatever the advisor or the options do', async () => {
  const results = await Promise.all([
    analyzeTrace(index, insights, (() => 42) as unknown as ModelAdvisor<AnalysisRequest>),
    analyzeTrace(index, insights, (() => { throw 'string'; }) as ModelAdvisor<AnalysisRequest>),
    analyzeTrace(index, insights, async () => answer, { redact: () => { throw new Error('bad hook'); } }),
    analyzeTrace(index, insights, async () => answer, { timeoutMs: Number.NaN }),
  ]);
  assert.equal(results[0].error, "the model's answer could not be read");
  assert.equal(results[1].error, 'string');
  assert.equal(results[2].error, 'bad hook');
  assert.equal(results[2].sent, null);
  assert.equal(results[3].error, undefined);
});

test('analyze: the timer and the listener of a finished analysis are gone', async () => {
  const controller = new AbortController();
  let listeners = 0;
  const signal: AdvisorSignal = {
    get aborted() { return controller.signal.aborted; },
    addEventListener: (type, listener, options) => { listeners++; controller.signal.addEventListener(type, listener, options); },
    removeEventListener: (type, listener) => { listeners--; controller.signal.removeEventListener(type, listener); },
  };
  // count the timers that are started and cleared, so a timer left behind fails the test
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const live = new Set<unknown>();
  globalThis.setTimeout = ((fn: () => void, ms?: number) => { const id = realSet(fn, ms); live.add(id); return id; }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: Parameters<typeof clearTimeout>[0]) => { live.delete(id); realClear(id); }) as typeof clearTimeout;
  try {
    const analysis = await analyzeTrace(index, insights, async () => answer, { signal, timeoutMs: 60_000 });
    assert.equal(analysis.error, undefined);
    assert.equal(listeners, 0);
    assert.equal(live.size, 0, 'the timeout timer was cleared');
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
});

test('analyze: a timeout longer than a timer holds is no limit, not an instant failure', async () => {
  const analysis = await analyzeTrace(index, insights, async () => answer, { timeoutMs: 3e9 });
  assert.equal(analysis.error, undefined);
});

test('analyze: a cancel while the brief is built is a cancel, not a timeout', async () => {
  const controller = new AbortController();
  let called = false;
  const analysis = await analyzeTrace(index, insights, async () => { called = true; return answer; }, {
    signal: controller.signal,
    timeoutMs: 60_000,
    redact: (span) => { controller.abort(); return span; },
  });
  assert.equal(analysis.error, 'the analysis was cancelled');
  assert.equal(called, false);
});
