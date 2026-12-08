/**
 * The mapping code is loaded on demand: when the element asks for it, once, with a failure that is
 * reported and not remembered; and only for the payloads and configurations that need inference.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LogEntry } from '../../src/core/config.ts';
import type { TraceData } from '../../src/core/otel/trace.ts';
import type { TraceVisualizerConfig } from '../../src/element/config.ts';
import { indexPayload, needsMappingApi, payloadToIndex } from '../../src/element/data-source.ts';
import { createMappingLoader, mappingLoader } from '../../src/element/mapping-loader.ts';
import { MappingState, type MappingApi } from '../../src/element/mapping-state.ts';
import { MAPPING_API } from '../support/mapping-api.ts';
import { readDemoJson } from '../support/demo-data.ts';

const fintech = (): LogEntry[] => readDemoJson('data/fintech-logs.json') as LogEntry[];
const trace = (): TraceData => readDemoJson('data/checkout-trace.json') as TraceData;
const required: TraceVisualizerConfig = { traceIdField: 'trace.id', serviceNameField: 'service.name', spanNameField: 'operation', timestampField: 'ts' };

/** A loader over an import that the test settles by hand, and how often it was started. */
function gated(): { loader: ReturnType<typeof createMappingLoader>; started: () => number; resolve: () => void; reject: (error: Error) => void } {
  let started = 0;
  let resolve: (api: MappingApi) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const loader = createMappingLoader(() => {
    started++;
    return new Promise<MappingApi>((res, rej) => { resolve = res; reject = rej; });
  });
  return { loader, started: () => started, resolve: () => resolve(MAPPING_API), reject: (error) => reject(error) };
}

test('the loader imports once, however often it is asked, and then has the code at hand', async () => {
  const g = gated();
  assert.equal(g.loader.loaded(), null);
  const first = g.loader.load();
  const second = g.loader.load();
  assert.equal(first, second, 'calls while loading share the request');
  assert.equal(g.started(), 1);
  g.resolve();
  assert.equal(await first, MAPPING_API);
  assert.equal(g.loader.loaded(), MAPPING_API);
  await g.loader.load();
  assert.equal(g.started(), 1, 'loaded once and kept');
});

test('a failed load says what failed, is not remembered, and the next call tries again', async () => {
  const g = gated();
  const failed = g.loader.load();
  g.reject(new Error('Failed to fetch'));
  await assert.rejects(failed, /Could not load the log mapping code: Failed to fetch/);
  assert.equal(g.loader.loaded(), null);
  const again = g.loader.load();
  assert.equal(g.started(), 2);
  g.resolve();
  assert.equal(await again, MAPPING_API);
});

test("the element's loader imports the chunk entry, which has what the element calls", async () => {
  const api = await mappingLoader.load();
  for (const name of ['inferTransformConfig', 'inferWithAdvisor', 'chromeAdvisor', 'urlAdvisor'] as const) assert.equal(typeof api[name], 'function', name);
  assert.equal(mappingLoader.loaded(), api);
});

test('needsMappingApi: only logs without a complete mapping, or with roles left for auto-mapping', () => {
  assert.equal(needsMappingApi(trace(), {}), false, 'trace data');
  assert.equal(needsMappingApi(trace(), { autoMapping: true }), false, 'trace data, also with auto-mapping');
  assert.equal(needsMappingApi(fintech(), required), false, 'a complete mapping is used as it is');
  assert.equal(needsMappingApi(fintech(), { ...required, autoMapping: true }), true, 'auto-mapping fills in the other roles');
  assert.equal(needsMappingApi(fintech(), { autoMapping: true }), true);
  assert.equal(needsMappingApi(fintech(), {}), true, 'the message about the missing mapping suggests attributes');
  assert.equal(needsMappingApi([], { autoMapping: true }), false, 'no records are an empty result');
  assert.equal(needsMappingApi([], {}), true, 'no records without a mapping still get the message');
});

test('payloadToIndex says so when it needs the mapping code and does not have it', () => {
  assert.throws(() => payloadToIndex(fintech(), { autoMapping: true }), /mapping code is not loaded/);
  assert.throws(() => payloadToIndex(fintech(), {}), /mapping code is not loaded/);
  assert.ok(payloadToIndex(fintech(), required).size > 0, 'a complete mapping needs none');
});

test('indexPayload does not touch the loader for what needs no inference', async () => {
  const g = gated();
  assert.equal((await indexPayload(trace(), () => ({}), new MappingState(), g.loader))?.size, payloadToIndex(trace(), {}).size);
  assert.equal((await indexPayload(fintech(), () => required, new MappingState(), g.loader))?.size, payloadToIndex(fintech(), required).size);
  assert.equal(g.started(), 0);
});

test('indexPayload waits for the mapping code, then infers; a newer load makes it drop the answer', async () => {
  const state = new MappingState();
  const g = gated();
  const waiting = indexPayload(fintech(), () => ({ autoMapping: true }), state, g.loader);
  assert.equal(g.started(), 1);
  assert.equal(state.result, null, 'nothing is inferred before the code is there');
  g.resolve();
  assert.equal((await waiting)?.size, 21);
  assert.notEqual(state.result, null);

  const late = new MappingState();
  let current = true;
  const dropped = indexPayload(fintech(), () => ({ autoMapping: true }), late, createMappingLoader(() => Promise.resolve(MAPPING_API)), () => current);
  current = false;
  assert.equal(await dropped, null);
  assert.equal(late.result, null, 'a dropped answer inferred nothing');
});

test('indexPayload stays quick once the code is loaded, and passes on a failed load', async () => {
  const ready = createMappingLoader(() => Promise.resolve(MAPPING_API));
  await ready.load();
  assert.equal((await indexPayload(fintech(), () => ({ autoMapping: true }), new MappingState(), ready))?.size, 21);

  const failing = createMappingLoader(() => Promise.reject(new Error('offline')));
  await assert.rejects(indexPayload(fintech(), () => ({ autoMapping: true }), new MappingState(), failing), /Could not load the log mapping code: offline/);
});
