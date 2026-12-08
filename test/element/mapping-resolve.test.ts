/**
 * When `auto-mapping` keeps resolving: any role that is not set is inferred even when the four required
 * fields are, a `mapping-advisor` is still consulted, no records give an empty result, and a new advisor
 * is asked about the logs already on screen.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LogEntry, TransformConfig } from '../../src/core/config.ts';
import type { Advisor, AdvisorRequest, MappingResult } from '../../src/core/mapping/index.ts';
import { MAPPING_ROLES } from '../../src/core/mapping/index.ts';
import type { TraceVisualizerConfig } from '../../src/element/config.ts';
import { MappingError, MappingState, needsInference, payloadToIndex } from '../../src/element/data-source.ts';
import { mappingSource } from '../../src/element/mapping-state.ts';
import { wasInferred } from '../../src/shell/mapping-model.ts';
import { readFileSync } from 'node:fs';
import { readDemoJson } from '../support/demo-data.ts';
import { MAPPING_API } from '../support/mapping-api.ts';

const fintech = (): LogEntry[] => readDemoJson('data/fintech-logs.json') as LogEntry[];
const confirm = JSON.parse(readFileSync(new URL('../fixtures/advice/fintech-confirm.json', import.meta.url), 'utf8')) as unknown;

const required: TraceVisualizerConfig = { traceIdField: 'trace.id', serviceNameField: 'service.name', spanNameField: 'operation', timestampField: 'ts' };
/** The applied mapping, which the test expects to exist. */
function applied(state: MappingState): MappingResult {
  assert.ok(state.result !== null, 'a mapping is applied');
  return state.result;
}
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

test('needsInference: only with auto-mapping, while a role is unset or an advisor could still add span kinds', () => {
  assert.equal(needsInference({}), false);
  assert.equal(needsInference(required), false, 'without auto-mapping the four fields are the mapping');
  assert.equal(needsInference({ ...required, autoMapping: true }), true, 'the other roles are unset');
  assert.equal(needsInference({ autoMapping: true }), true);

  const all: TraceVisualizerConfig = { ...required, autoMapping: true, spanGroupFields: ['service.name'], parentSpanLookupFields: ['parent'], statusCodeField: 'status' };
  for (const role of MAPPING_ROLES) assert.notEqual(all[role], undefined, `${role} is set in the fixture`);
  assert.equal(needsInference(all), false, 'every role is set and there is no advisor');
  assert.equal(needsInference({ ...all, mappingAdvisor: '  ' }), false);
  assert.equal(needsInference({ ...all, mappingAdvisor: 'chrome' }), true, 'an advisor can still supply span kinds');
  assert.equal(needsInference({ ...all, mappingAdvisor: 'chrome', spanKindRules: [{ match: { a: 'b' }, kind: 'Server' }] }), false, 'span kind rules the page set are fixed');
  assert.equal(needsInference({ ...all, autoMapping: false, mappingAdvisor: 'chrome' }), false);
});

test('with the four required fields and auto-mapping the other roles are inferred, as without the required ones', () => {
  const state = new MappingState();
  const full = payloadToIndex(fintech(), { autoMapping: true }, new MappingState(), MAPPING_API);
  const index = payloadToIndex(fintech(), { ...required, autoMapping: true }, state, MAPPING_API);
  assert.equal(index.size, 21);
  assert.equal(index.roots.length, full.roots.length);
  assert.notEqual(state.result, null);
  assert.equal(state.result?.choices.traceIdField.source, 'fixed');
  assert.notEqual(state.result?.choices.parentSpanLookupFields.path, null);
  assert.equal(wasInferred(applied(state)), true);
});

test('without auto-mapping the four required fields are used exactly as they are', () => {
  const state = new MappingState();
  const index = payloadToIndex(fintech(), required, state, MAPPING_API);
  assert.equal(state.result, null);
  assert.equal(index.size, 61, 'one flat root span per record');
  assert.equal(index.roots.length, 61);
});

test('with every role set and an advisor, the advisor is consulted and its span kinds count as inferred', async () => {
  const bare = new MappingState();
  payloadToIndex(fintech(), { autoMapping: true }, bare, MAPPING_API);
  const config = applied(bare).config as TransformConfig;
  const fixed: TraceVisualizerConfig = { ...config, autoMapping: true, mappingAdvisor: '/api/mapping-advice' };
  delete fixed.spanKindRules;

  const requests: AdvisorRequest[] = [];
  const advisor: Advisor = (request) => { requests.push(request); return Promise.resolve(confirm); };
  const changes: unknown[] = [];
  const state = new MappingState((result) => changes.push(result), { config: () => fixed, refined: () => undefined, advisor: () => advisor });
  payloadToIndex(fintech(), fixed, state, MAPPING_API);
  assert.equal(wasInferred(applied(state)), false, 'every field was set by the page');
  await settled();
  assert.equal(requests.length, 1, 'the advisor was asked although nothing had to be inferred');
  assert.equal(mappingSource(applied(state)), 'model');
  assert.equal(wasInferred(applied(state)), true, 'span kinds from a model show the Mapping button');
});

test('no log records with auto-mapping is an empty result, not a mapping error', () => {
  const state = new MappingState();
  payloadToIndex(fintech(), { autoMapping: true }, state, MAPPING_API);
  assert.notEqual(state.result, null);

  for (const config of [{ autoMapping: true }, { ...required, autoMapping: true }]) {
    const index = payloadToIndex([], config, state, MAPPING_API);
    assert.equal(index.size, 0);
    assert.equal(index.roots.length, 0);
    assert.equal(state.result, null, 'no inferred mapping is on screen');
  }
  assert.equal(payloadToIndex([], required, state, MAPPING_API).size, 0, 'as with a mapping set by the page');
  assert.throws(() => payloadToIndex([], {}, state, MAPPING_API), MappingError, 'without auto-mapping and without a mapping the attributes are still asked for');
});

test('a new advisor is asked about the logs on screen, around the mapping applied already', async () => {
  const requests: AdvisorRequest[] = [];
  const advisor: Advisor = (request) => { requests.push(request); return Promise.resolve(confirm); };
  let current: TraceVisualizerConfig = { autoMapping: true };
  const refined: unknown[] = [];
  const state = new MappingState(undefined, { config: () => current, refined: (_logs, config) => refined.push(config), advisor: (config) => (config.mappingAdvisor === undefined ? undefined : advisor) });

  state.reconsult();
  await settled();
  assert.equal(requests.length, 0, 'nothing loaded yet: the next load will ask');

  payloadToIndex(fintech(), current, state, MAPPING_API);
  const before = state.result;
  await settled();
  assert.equal(requests.length, 0, 'no advisor');

  current = { autoMapping: true, mappingAdvisor: '/api/mapping-advice' };
  state.reconsult();
  await settled();
  assert.equal(requests.length, 1);
  assert.equal(mappingSource(applied(state)), 'model');
  assert.notEqual(state.result, before);
  assert.equal(refined.length, 1, 'the logs on screen are shown again with the span kinds');
});
