/**
 * The advisor in the element's mapping state: it runs once per inferred mapping, after the heuristic one is
 * applied; an accepted answer replaces the mapping and rebuilds the trace, a failure adds a warning, and an
 * answer that arrives after anything changed is dropped.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { LogEntry, TransformConfig } from '../../src/core/index.ts';
import type { Advisor, AdvisorRequest, MappingResult } from '../../src/core/mapping/index.ts';
import { advisorFor, mappingSource, MappingState, type MappingChange } from '../../src/element/mapping-state.ts';
import type { TraceVisualizerConfig } from '../../src/element/config.ts';
import { payloadToIndex } from '../../src/element/data-source.ts';
import { copyableMapping } from '../../src/shell/mapping-model.ts';
import { describeMapping } from '../../src/core/mapping/index.ts';
import { MAPPING_API } from '../support/mapping-api.ts';

const fintech = JSON.parse(readFileSync(new URL('../../demo/site/data/fintech-logs.json', import.meta.url), 'utf8')) as LogEntry[];
const confirm = JSON.parse(readFileSync(new URL('../fixtures/advice/fintech-confirm.json', import.meta.url), 'utf8')) as unknown;
const same = JSON.parse(readFileSync(new URL('../fixtures/advice/fintech-improves.json', import.meta.url), 'utf8')) as unknown;

interface Deferred {
  readonly advisor: Advisor;
  readonly requests: AdvisorRequest[];
  answer(value: unknown): void;
  fail(message: string): void;
}

/** An advisor whose answer is given by the test, when the test wants it. */
function deferred(): Deferred {
  const requests: AdvisorRequest[] = [];
  let resolve: (value: unknown) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const advisor: Advisor = (request) => {
    requests.push(request);
    return new Promise((res, rej) => { resolve = res; reject = rej; });
  };
  return { advisor, requests, answer: (value) => resolve(value), fail: (message) => reject(new Error(message)) };
}

const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

interface Rig {
  readonly state: MappingState;
  readonly changes: Array<{ result: MappingResult | null; change: MappingChange }>;
  readonly refined: Array<{ logs: LogEntry[]; config: TransformConfig }>;
  readonly element: { config: TraceVisualizerConfig };
}

function rig(advisor: Advisor | undefined, config: TraceVisualizerConfig = { autoMapping: true, mappingAdvisor: '/api/mapping-advice' }): Rig {
  const changes: Rig['changes'] = [];
  const refined: Rig['refined'] = [];
  const element = { config };
  const state = new MappingState((result, change) => changes.push({ result, change }), {
    config: () => element.config,
    refined: (logs, refinedConfig) => refined.push({ logs, config: refinedConfig }),
    advisor: () => advisor,
  });
  return { state, changes, refined, element };
}

test('mapping-advisor counts only with auto-mapping; chrome is the built-in model, anything else a URL', () => {
  assert.equal(advisorFor({}, MAPPING_API), undefined);
  assert.equal(advisorFor({ mappingAdvisor: '/x' }, MAPPING_API), undefined);
  assert.equal(advisorFor({ autoMapping: true }, MAPPING_API), undefined);
  assert.equal(advisorFor({ autoMapping: true, mappingAdvisor: '  ' }, MAPPING_API), undefined);
  assert.equal(typeof advisorFor({ autoMapping: true, mappingAdvisor: 'chrome' }, MAPPING_API), 'function');
  assert.equal(typeof advisorFor({ autoMapping: true, mappingAdvisor: '/api/mapping-advice' }, MAPPING_API), 'function');
  assert.equal(advisorFor({ autoMapping: false, mappingAdvisor: 'chrome' }, MAPPING_API), undefined);
});

test('the heuristic mapping is applied at once; the advisor answer then re-applies it with source model', async () => {
  const fake = deferred();
  const { state, changes, refined } = rig(fake.advisor);
  const config = state.resolve(fintech, { autoMapping: true, mappingAdvisor: '/api/mapping-advice' }, MAPPING_API);
  assert.equal(config.spanKindRules, undefined);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].change, 'applied');
  assert.equal(mappingSource(changes[0].result as MappingResult), 'heuristic');
  assert.equal(refined.length, 0);

  await settled();
  assert.equal(fake.requests.length, 1);
  fake.answer(confirm);
  await settled();

  assert.equal(changes.length, 2);
  assert.equal(changes[1].change, 'applied');
  const applied = changes[1].result as MappingResult;
  assert.equal(mappingSource(applied), 'model');
  assert.equal(applied.config?.spanKindRules?.length, 7);
  assert.equal(state.result, applied);
  assert.equal(refined.length, 1);
  assert.equal(refined[0].logs, fintech);
  assert.deepEqual(refined[0].config, applied.config);

  // the panel shows the model's rules and the copied markup can carry them
  const sections = describeMapping(applied).sections.map((s) => s.title);
  assert.ok(sections.includes('Span kinds'));
  const markup = copyableMapping(applied).text;
  assert.match(markup, /^<trace-visualizer\n  trace-id-field="trace\.id"\n/);
  assert.match(markup, /\n  <span-kind-rule match-field="component" match-value="http-server" kind="Server"><\/span-kind-rule>\n/);
  assert.match(markup, /<\/trace-visualizer>$/);
  assert.equal(markup.match(/<span-kind-rule /g)?.length, 7);
});

test('an answer that confirms the mapping without changing the config updates the panel but does not rebuild or announce', async () => {
  const fake = deferred();
  const { state, changes, refined } = rig(fake.advisor);
  state.resolve(fintech, { autoMapping: true, mappingAdvisor: '/x' }, MAPPING_API);
  await settled();
  fake.answer(same);
  await settled();
  assert.equal(changes.length, 2);
  assert.equal(changes[1].change, 'updated');
  assert.equal(mappingSource(changes[1].result as MappingResult), 'model');
  assert.equal(refined.length, 0);
});

test('an advisor that fails keeps the heuristic mapping and adds a warning', async () => {
  const fake = deferred();
  const { state, changes, refined } = rig(fake.advisor);
  state.resolve(fintech, { autoMapping: true, mappingAdvisor: '/x' }, MAPPING_API);
  const before = state.result as MappingResult;
  await settled();
  fake.fail('the advisor answered 501: claude is not installed');
  await settled();
  assert.equal(changes.length, 2);
  assert.equal(changes[1].change, 'updated');
  assert.equal(refined.length, 0);
  const result = state.result as MappingResult;
  assert.deepEqual(result.config, before.config);
  assert.equal(mappingSource(result), 'heuristic');
  assert.match(result.warnings.join('\n'), /could not be used: the advisor answered 501: claude is not installed/);
});

test('the advisor runs once per inferred mapping, not on a reload that reuses it', async () => {
  const fake = deferred();
  const { state, refined } = rig(fake.advisor);
  const page: TraceVisualizerConfig = { autoMapping: true, mappingAdvisor: '/x' };
  state.resolve(fintech, page, MAPPING_API);
  state.resolve(fintech.slice(0, 40), page, MAPPING_API);
  state.resolve(fintech, page, MAPPING_API);
  await settled();
  assert.equal(fake.requests.length, 1);

  // the answer is applied to the newest logs
  const newest = fintech.slice(0, 50);
  state.resolve(newest, page, MAPPING_API);
  fake.answer(confirm);
  await settled();
  assert.equal(refined.length, 1);
  assert.equal(refined[0].logs, newest);
  // and later reloads reuse the refined mapping
  assert.equal(state.resolve(fintech, page, MAPPING_API).spanKindRules?.length, 7);
  await settled();
  assert.equal(fake.requests.length, 1);
});

test('a pending answer is dropped when anything made it stale', async () => {
  const page = { autoMapping: true, mappingAdvisor: '/x' };
  const cases: Array<[string, (r: Rig) => void]> = [
    ['a newer load of other data', (r) => { r.state.invalidate(); }],
    ['the data is no longer logs', (r) => { r.state.clear(); }],
    ['a mapping attribute changed', (r) => { r.element.config = { ...page, traceIdField: 'service.region' }; }],
    ['mapping-advisor changed', (r) => { r.element.config = { ...page, mappingAdvisor: '/other' }; }],
    ['auto-mapping was turned off', (r) => { r.element.config = { mappingAdvisor: '/x' }; }],
    ['a new inference', (r) => { r.state.invalidate(); r.state.resolve(fintech, page, MAPPING_API); }],
  ];
  for (const [name, change] of cases) {
    const fake = deferred();
    const r = rig(fake.advisor, page);
    r.state.resolve(fintech, page, MAPPING_API);
    await settled();
    const first = r.changes.length;
    const mapping = r.state.result;
    change(r);
    const afterChange = { count: r.changes.length, result: r.state.result };
    fake.answer(confirm);
    await settled();
    assert.equal(r.refined.length, 0, name);
    if (name === 'a new inference') {
      assert.equal(r.changes.length, afterChange.count, name);
      assert.equal(fake.requests.length, 2, name);
    } else {
      assert.equal(r.changes.length, afterChange.count, name);
      assert.equal(r.state.result, afterChange.result, name);
    }
    assert.ok(first >= 1 && mapping !== undefined, name);
    if (fake.requests.length === 2) { fake.fail('done'); await settled(); } // no timer may be left running
  }
});

test('without mapping-advisor or without auto-mapping nothing is asked', async () => {
  const fake = deferred();
  const none = rig(undefined);
  none.state.resolve(fintech, { autoMapping: true }, MAPPING_API);
  await settled();
  assert.equal(none.changes.length, 1);

  const plain = new MappingState();
  assert.ok(plain.resolve(fintech, { autoMapping: true, mappingAdvisor: '/x' }, MAPPING_API));
  assert.equal(fake.requests.length, 0);
});

test('payloadToIndex with a state that has an advisor still returns the heuristic trace first', async () => {
  const fake = deferred();
  const { state } = rig(fake.advisor);
  const index = payloadToIndex(fintech, { autoMapping: true, mappingAdvisor: '/x' }, state, MAPPING_API);
  assert.equal(index.size, 21);
  await settled();
  assert.equal(fake.requests.length, 1);
  fake.fail('done'); // no timer may be left running
  await settled();
});

test('the question to the advisor is aborted when the answer is stale: other data, no mapping, a new inference', async () => {
  const page = { autoMapping: true, mappingAdvisor: '/x' };
  const signals: AbortSignal[] = [];
  const advisor: Advisor = (_request, signal) => new Promise((_resolve, reject) => {
    signals.push(signal as AbortSignal);
    signal?.addEventListener('abort', () => reject(new Error('aborted')));
  });
  const ask = async (): Promise<MappingState> => {
    const { state } = rig(advisor, page);
    state.resolve(fintech, page, MAPPING_API);
    await settled();
    return state;
  };

  const first = await ask();
  assert.equal(signals.at(-1)?.aborted, false, 'asked and waiting');
  first.invalidate();
  await settled();
  assert.equal(signals.at(-1)?.aborted, true, 'invalidate aborts the request');

  const second = await ask();
  second.clear();
  await settled();
  assert.equal(signals.at(-1)?.aborted, true, 'clear aborts the request');

  const third = await ask();
  const abandoned = signals.at(-1);
  third.resolve(fintech, { ...page, traceIdField: 'trace.id' }, MAPPING_API); // other fields set by the page: a new inference asks again
  await settled();
  assert.equal(abandoned?.aborted, true, 'a new inference aborts the old question');
  assert.equal(signals.at(-1)?.aborted, false, 'the new question is live');
  third.clear();
  await settled();
  assert.equal(signals.at(-1)?.aborted, true);
});

test('an answer that settled is not aborted afterwards', async () => {
  const fake = deferred();
  let signal: AbortSignal | undefined;
  const { state } = rig((request, s) => { signal = s as AbortSignal; return fake.advisor(request); });
  state.resolve(fintech, { autoMapping: true, mappingAdvisor: '/x' }, MAPPING_API);
  await settled();
  fake.answer(confirm);
  await settled();
  state.invalidate();
  assert.equal(signal?.aborted, false);
});

test('clear() lets go of the logs of the last load, and an answer on its way is dropped', async () => {
  const fake = deferred();
  const { state, changes, refined } = rig(fake.advisor);
  state.resolve(fintech, { autoMapping: true, mappingAdvisor: '/api/mapping-advice' }, MAPPING_API);
  // `latest` is private and has no accessor; the test reads it to see that a large log array does not stay reachable.
  const held = (): LogEntry[] => (state as unknown as { latest: LogEntry[] }).latest;
  assert.equal(held(), fintech);
  state.clear();
  assert.equal(held().length, 0);
  fake.answer(same);
  await settled();
  assert.equal(refined.length, 0, 'the answer for the cleared logs is not applied');
  assert.equal(changes.at(-1)?.result, null);
  // a second clear, with no mapping applied, releases too
  state.resolve(fintech, { autoMapping: true, mappingAdvisor: '/api/mapping-advice' }, MAPPING_API);
  state.clear();
  state.clear();
  assert.equal(held().length, 0);
});
