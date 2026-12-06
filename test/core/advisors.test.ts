/**
 * The ready-made advisors (`urlAdvisor`, `chromeAdvisor`) and how `inferWithAdvisor` limits an
 * advisor: abort and timeout.
 *
 * No model and no network: `fetch` and `LanguageModel` are replaced.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  inferTransformConfig, inferWithAdvisor, urlAdvisor, chromeAdvisor, type Advisor,
} from '../../src/core/mapping/index.ts';
import { parseAdvice } from '../../src/core/mapping/answer.ts';
import { buildAdvisorRequest } from '../../src/core/mapping/request.ts';
import { profileData } from '../../src/core/mapping/profile.ts';
import { fintech } from '../support/advice-fixtures.ts';

// ---------------------------------------------------------------------------
// Advisors
// ---------------------------------------------------------------------------

test('urlAdvisor posts { prompt, schema, profile } as JSON and returns the parsed body', async () => {
  const request = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  const calls: Array<{ url: string; init: { method: string; headers: Record<string, string>; body: string } }> = [];
  const advisor = urlAdvisor('/api/mapping-advice', {
    fetchImpl: (url, init) => {
      calls.push({ url, init });
      return Promise.resolve({ status: 200, text: () => Promise.resolve('{"traceIdField":"trace.id"}') });
    },
  });
  assert.deepEqual(await advisor(request), { traceIdField: 'trace.id' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/mapping-advice');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), { prompt: request.prompt, schema: request.schema, profile: request.profile });
});

test('urlAdvisor: a non-200 answer, a body that is not JSON, and a refused request are errors', async () => {
  const request = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  const answering = (status: number, body: string) => urlAdvisor('/x', { fetchImpl: () => Promise.resolve({ status, text: () => Promise.resolve(body) }) });
  await assert.rejects(answering(501, 'claude is not installed on this server')(request), /answered 501: claude is not installed/);
  await assert.rejects(answering(204, '')(request), /answered 204$/);
  await assert.rejects(answering(200, '<html>login</html>')(request), /did not answer with JSON/);
  await assert.rejects(urlAdvisor('/x', { fetchImpl: () => Promise.reject(new TypeError('Failed to fetch')) })(request), /Failed to fetch/);
  const hung = urlAdvisor('/x', {
    timeoutMs: 20,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      (init.signal as AbortSignal).addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  await assert.rejects(hung(request), /did not answer within/);
});

test('an HTTP error from the URL ends with the heuristic and a warning', async () => {
  const heuristic = inferTransformConfig(fintech);
  const advisor = urlAdvisor('/api/mapping-advice', { fetchImpl: () => Promise.resolve({ status: 502, text: () => Promise.resolve('claude failed') }) });
  const result = await inferWithAdvisor(fintech, advisor);
  assert.deepEqual(result.config, heuristic.config);
  assert.match(result.warnings[result.warnings.length - 1], /the advisor answered 502: claude failed/);
});

test('chromeAdvisor uses LanguageModel with the schema as a response constraint', async () => {
  const request = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  const seen: Array<{ prompt: string; options: unknown }> = [];
  let destroyed = 0;
  const original = Reflect.get(globalThis, 'LanguageModel') as unknown;
  Reflect.set(globalThis, 'LanguageModel', {
    availability: () => Promise.resolve('available'),
    create: () => Promise.resolve({
      prompt: (prompt: string, options: unknown) => { seen.push({ prompt, options }); return Promise.resolve('```json\n{"traceIdField":"trace.id"}\n```'); },
      destroy: () => { destroyed++; },
    }),
  });
  try {
    const answer = await chromeAdvisor()(request);
    assert.equal(answer, '```json\n{"traceIdField":"trace.id"}\n```');
    assert.deepEqual(parseAdvice(answer), { traceIdField: 'trace.id' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].prompt, request.prompt);
    assert.deepEqual(seen[0].options, { responseConstraint: request.schema });
    assert.equal(destroyed, 1);
  } finally {
    if (original === undefined) Reflect.deleteProperty(globalThis, 'LanguageModel');
    else Reflect.set(globalThis, 'LanguageModel', original);
  }
});

test('chromeAdvisor says why when the model is missing, unavailable, too small or rejects the schema', async () => {
  const request = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  const original = Reflect.get(globalThis, 'LanguageModel') as unknown;
  try {
    Reflect.deleteProperty(globalThis, 'LanguageModel');
    await assert.rejects(chromeAdvisor()(request), /built-in Chrome model is not available here/);

    Reflect.set(globalThis, 'LanguageModel', { availability: () => Promise.resolve('unavailable'), create: () => Promise.reject(new Error('no')) });
    await assert.rejects(chromeAdvisor()(request), /unavailable on this device/);
    const heuristic = inferTransformConfig(fintech);
    const result = await inferWithAdvisor(fintech, chromeAdvisor());
    assert.deepEqual(result.config, heuristic.config);
    assert.match(result.warnings[result.warnings.length - 1], /unavailable on this device/);

    Reflect.set(globalThis, 'LanguageModel', {
      availability: () => Promise.resolve('available'),
      create: () => Promise.resolve({ inputQuota: 10, measureInputUsage: () => Promise.resolve(5000), prompt: () => Promise.resolve('{}') }),
    });
    await assert.rejects(chromeAdvisor()(request), /larger than what the built-in Chrome model accepts/);

    const options: unknown[] = [];
    Reflect.set(globalThis, 'LanguageModel', {
      availability: () => Promise.resolve('downloadable'),
      create: () => Promise.resolve({
        prompt: (_prompt: string, o?: unknown) => {
          options.push(o);
          return o === undefined ? Promise.resolve('{"traceIdField":"trace.id"}') : Promise.reject(Object.assign(new Error('bad schema'), { name: 'SyntaxError' }));
        },
      }),
    });
    assert.equal(await chromeAdvisor()(request), '{"traceIdField":"trace.id"}');
    assert.equal(options.length, 2, 'asked again without the constraint');
  } finally {
    if (original === undefined) Reflect.deleteProperty(globalThis, 'LanguageModel');
    else Reflect.set(globalThis, 'LanguageModel', original);
  }
});

test('urlAdvisor aborts its request when the signal aborts, and says it was cancelled rather than slow', async () => {
  const request = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  let seen: AbortSignal | undefined;
  const advisor = urlAdvisor('/x', {
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      seen = init.signal as AbortSignal;
      seen.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  const controller = new AbortController();
  const asked = advisor(request, controller.signal);
  const rejected = assert.rejects(asked, /the request was cancelled/);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(seen?.aborted, false);
  controller.abort();
  await rejected;
  assert.equal(seen?.aborted, true, 'the fetch itself was aborted');

  // already cancelled: nothing is sent
  let sent = 0;
  const idle = urlAdvisor('/x', { fetchImpl: () => { sent++; return Promise.reject(new Error('no')); } });
  await assert.rejects(idle(request, controller.signal), /cancelled/);
  assert.equal(sent, 0);
});

test('chromeAdvisor passes the signal to the model and destroys the session when it aborts', async () => {
  const request = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  const original = Reflect.get(globalThis, 'LanguageModel') as unknown;
  const controller = new AbortController();
  const seen: { create?: unknown; prompt?: unknown } = {};
  let destroyed = 0;
  Reflect.set(globalThis, 'LanguageModel', {
    availability: () => Promise.resolve('available'),
    create: (options: unknown) => {
      seen.create = options;
      return Promise.resolve({
        prompt: (_prompt: string, options: { signal: AbortSignal }) => {
          seen.prompt = options;
          // never answers, but stops when the signal aborts, as Chrome does
          return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted by the signal'))));
        },
        destroy: () => { destroyed++; },
      });
    },
  });
  try {
    const asked = chromeAdvisor()(request, controller.signal);
    const rejected = assert.rejects(asked, /aborted by the signal/);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((seen.create as { signal?: unknown }).signal, controller.signal);
    assert.equal((seen.prompt as { signal?: unknown }).signal, controller.signal);
    assert.equal(destroyed, 0);
    controller.abort();
    assert.equal(destroyed, 1, 'the session is destroyed as soon as the signal aborts');
    await rejected;

    // cancelled before it started: the model is not touched
    let created = 0;
    Reflect.set(globalThis, 'LanguageModel', { availability: () => Promise.resolve('available'), create: () => { created++; return Promise.reject(new Error('no')); } });
    await assert.rejects(chromeAdvisor()(request, controller.signal), /cancelled/);
    assert.equal(created, 0);
  } finally {
    if (original === undefined) Reflect.deleteProperty(globalThis, 'LanguageModel');
    else Reflect.set(globalThis, 'LanguageModel', original);
  }
});

test('inferWithAdvisor gives the advisor a signal, aborts it on cancel and on timeout, and keeps the heuristic', async () => {
  const heuristic = inferTransformConfig(fintech);
  const signals: Array<AbortSignal | undefined> = [];
  const hanging: Advisor = (_request, signal) => {
    signals.push(signal as AbortSignal | undefined);
    return new Promise(() => undefined); // ignores the signal
  };

  // cancelled while the advisor is working: returns at once, without waiting for it
  const controller = new AbortController();
  const pending = inferWithAdvisor(fintech, hanging, { timeoutMs: 60_000, signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(signals[0]?.aborted, false);
  controller.abort();
  const cancelled = await pending;
  assert.equal(signals[0]?.aborted, true, 'the advisor is told to stop');
  assert.deepEqual(cancelled.config, heuristic.config);
  assert.match(cancelled.warnings[cancelled.warnings.length - 1], /the request was cancelled/);
  assert.match(cancelled.advisorError ?? '', /cancelled/);

  // too slow: the same abort, with the timeout message (and no timer is left running)
  const slow = await inferWithAdvisor(fintech, hanging, { timeoutMs: 20 });
  assert.equal(signals[1]?.aborted, true);
  assert.match(slow.warnings[slow.warnings.length - 1], /no answer within/);

  // cancelled before it started: the advisor is not asked
  const before = await inferWithAdvisor(fintech, hanging, { signal: controller.signal });
  assert.equal(signals.length, 2);
  assert.match(before.warnings[before.warnings.length - 1], /not asked: the request was cancelled/);
});

