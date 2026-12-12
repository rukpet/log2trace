/**
 * Data source: fetching, filter parameters, and turning payloads into a span index.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TraceData } from '../../src/core/otel/trace.ts';
import type { LogEntry } from '../../src/core/config.ts';
import { fetchFiltered, fetchJson, MappingError, MappingState, payloadToIndex, urlWithParams, type FetchLike } from '../../src/element/data-source.ts';
import { demoLogs, demoOtelIndex, DEMO_CONFIG, readDemoJson } from '../support/demo-data.ts';
import { MAPPING_API } from '../support/mapping-api.ts';

function respond(body: unknown, init: { ok?: boolean; statusText?: string } = {}): { fetch: FetchLike; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: async (url) => {
      urls.push(url);
      return { ok: init.ok ?? true, statusText: init.statusText ?? 'OK', json: async () => body };
    },
  };
}

test('fetchJson returns the document and fails with the status text', async () => {
  assert.deepEqual(await fetchJson('/a', respond({ a: 1 }).fetch), { a: 1 });
  await assert.rejects(fetchJson('/a', respond({}, { ok: false, statusText: 'Not Found' }).fetch), /Failed to load: Not Found/);
});

test('filter parameters are appended; arrays repeat the key', () => {
  assert.equal(urlWithParams('/api', {}), '/api');
  assert.equal(urlWithParams('/api', { q: 'a b', tag: ['x', 'y'] }), '/api?q=a+b&tag=x&tag=y');
  assert.equal(urlWithParams('/api?env=prod', { q: '1' }), '/api?env=prod&q=1');
  assert.equal(urlWithParams('/api?', { q: '1' }), '/api?q=1');
  assert.equal(urlWithParams('/api?env=prod&', { q: '1' }), '/api?env=prod&q=1');
  assert.equal(urlWithParams('/api#top', { q: '1' }), '/api?q=1#top');
  assert.equal(urlWithParams('/api?env=prod#top', { q: '1' }), '/api?env=prod&q=1#top');
  assert.equal(urlWithParams('https://example.com/api?env=prod#top', { q: '1' }), 'https://example.com/api?env=prod&q=1#top');
});

test('fetchFiltered prefers the callback, else asks the URL, else does nothing', async () => {
  const calls: unknown[] = [];
  const viaCallback = await fetchFiltered({ url: '/api', params: { q: '1' }, callback: async (url, params) => { calls.push([url, params]); return []; } });
  assert.deepEqual(viaCallback, []);
  assert.deepEqual(calls, [['/api', { q: '1' }]]);

  const server = respond([{ a: 1 }]);
  assert.deepEqual(await fetchFiltered({ url: '/api', params: { q: '1' }, callback: null, fetchImpl: server.fetch }), [{ a: 1 }]);
  assert.deepEqual(server.urls, ['/api?q=1']);

  assert.equal(await fetchFiltered({ url: undefined, params: {}, callback: null }), null);
});

test('trace data is indexed as it is', () => {
  const index = payloadToIndex(readDemoJson('data/checkout-trace.json') as TraceData, {});
  assert.equal(index.size, demoOtelIndex().size);
});

test('raw logs are transformed first when the transform fields are configured', () => {
  const index = payloadToIndex(demoLogs(), DEMO_CONFIG);
  assert.ok(index.size > 10);
});

// ---- Logs without a (complete) mapping ----

const fintechLogs = (): LogEntry[] => readDemoJson('data/fintech-logs.json') as LogEntry[];

test('with autoMapping, logs without any mapping are inferred and indexed: fintech has 21 spans, logs.json 94', () => {
  const state = new MappingState();
  assert.equal(payloadToIndex(fintechLogs(), { autoMapping: true }, state, MAPPING_API).size, 21);
  assert.equal(state.result?.config?.traceIdField, 'trace.id');
  assert.equal(payloadToIndex(demoLogs(), { autoMapping: true }, new MappingState(), MAPPING_API).size, 94);
});

test('without autoMapping, logs without a mapping are refused with the attributes to copy', () => {
  assert.throws(() => payloadToIndex(fintechLogs(), {}, new MappingState(), MAPPING_API), (error: unknown) => {
    assert.ok(error instanceof MappingError);
    assert.match(error.message, /plain logs without a complete mapping/);
    assert.match(error.message, /auto-mapping/);
    assert.match(error.message, /trace-id-field="trace\.id"/);
    assert.match(error.message, /service-name-field="service\.name"/);
    assert.match(error.message, /span-name-field="operation"/);
    assert.match(error.message, /timestamp-field="ts"/);
    assert.doesNotMatch(error.message, /not iterable/);
    return true;
  });
});

test('the message keeps what was set and infers around it', () => {
  assert.throws(() => payloadToIndex(fintechLogs(), { serviceNameField: 'component' }, new MappingState(), MAPPING_API), /service-name-field="component"/);
});

test('when nothing can be inferred the message names the missing attributes, with and without autoMapping', () => {
  const noise = [{ a: 1 }, { a: 1 }];
  assert.throws(() => payloadToIndex(noise, {}, new MappingState(), MAPPING_API), /could be inferred\. Set trace-id-field, service-name-field, span-name-field, timestamp-field\./);
  assert.throws(() => payloadToIndex(noise, { autoMapping: true }, new MappingState(), MAPPING_API), /No mapping could be inferred.* Set trace-id-field, service-name-field, span-name-field, timestamp-field/);
  assert.equal(payloadToIndex([], { autoMapping: true }, new MappingState(), MAPPING_API).size, 0, 'no records is an empty result, not a missing mapping');
});

test('a full mapping never infers: the result is what it was, and no mapping is applied', () => {
  const state = new MappingState();
  payloadToIndex(fintechLogs(), { autoMapping: true }, state, MAPPING_API);
  assert.notEqual(state.result, null);

  const index = payloadToIndex(demoLogs(), { ...DEMO_CONFIG, autoMapping: true }, state, MAPPING_API);
  assert.equal(index.size, 94);
  assert.equal(state.result, null, 'a full mapping is in use now, so the inferred one is gone');
  assert.deepEqual(index.table.names, payloadToIndex(demoLogs(), DEMO_CONFIG).table.names);
});

test('trace data is untouched by autoMapping', () => {
  const state = new MappingState();
  const index = payloadToIndex(readDemoJson('data/checkout-trace.json') as TraceData, { autoMapping: true }, state, MAPPING_API);
  assert.equal(index.size, demoOtelIndex().size);
  assert.equal(state.result, null);
});

test('a field that is set wins over inference and is passed as fixed', () => {
  const state = new MappingState();
  payloadToIndex(fintechLogs(), { autoMapping: true, serviceNameField: 'component' }, state, MAPPING_API);
  assert.equal(state.result?.config?.serviceNameField, 'component');
  assert.equal(state.result?.choices.serviceNameField.source, 'fixed');
  assert.equal(state.result?.choices.traceIdField.source, 'heuristic');
});

test('a load that ends in a mapping error drops the applied mapping (no stale button or getter)', () => {
  const state = new MappingState();
  payloadToIndex(fintechLogs(), { autoMapping: true }, state, MAPPING_API);
  assert.ok(state.result);
  assert.throws(() => payloadToIndex(fintechLogs(), {}, state, MAPPING_API), MappingError);
  assert.equal(state.result, null);

  payloadToIndex(fintechLogs(), { autoMapping: true }, state, MAPPING_API);
  assert.ok(state.result);
  // a failed inference: what is on screen no longer comes from the old mapping
  assert.throws(() => payloadToIndex([{ a: 1 }], { autoMapping: true, traceIdField: 'x' }, state, MAPPING_API), MappingError);
  assert.equal(state.result, null);
});

test('the mapping is inferred once: later loads reuse it until the fields that were set change', () => {
  const applied: unknown[] = [];
  const state = new MappingState((result) => applied.push(result));
  const config = { autoMapping: true };

  payloadToIndex(fintechLogs(), config, state, MAPPING_API);
  const first = state.result;
  assert.equal(applied.length, 1);

  // other logs would be mapped differently, but the applied mapping is reused as it is
  assert.doesNotThrow(() => payloadToIndex(demoLogs(), config, state, MAPPING_API));
  assert.equal(state.result, first);
  assert.equal(applied.length, 1);

  // a mapping field is set: infer again around it
  payloadToIndex(fintechLogs(), { ...config, traceIdField: 'trace.id' }, state, MAPPING_API);
  assert.notEqual(state.result, first);
  assert.equal(state.result?.choices.traceIdField.source, 'fixed');
  assert.equal(applied.length, 2);
});

test('invalidate makes the next load infer again; clear drops the mapping and says so', () => {
  const applied: unknown[] = [];
  const state = new MappingState((result) => applied.push(result));
  payloadToIndex(fintechLogs(), { autoMapping: true }, state, MAPPING_API);
  const first = state.result;

  state.invalidate();
  assert.equal(state.result, first, 'the mapping stays until a load replaces it');
  payloadToIndex(fintechLogs(), { autoMapping: true }, state, MAPPING_API);
  assert.notEqual(state.result, first);
  assert.equal(applied.length, 2);

  state.clear();
  assert.equal(state.result, null);
  assert.deepEqual(applied.slice(2), [null]);
  state.clear();
  assert.equal(applied.length, 3, 'clearing nothing says nothing');
});

