/**
 * The filter controller against a real store, a fake bar and a fake data source.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTraceStore } from '../../src/core/store.ts';
import type { FetchCallback, FilterFieldConfig, FilterSource, FilterValue, LogEntry } from '../../src/core/config.ts';
import type { TraceData } from '../../src/core/otel/trace.ts';
import type { FilterModel } from '../../src/core/filter-model.ts';
import type { TraceVisualizerConfig } from '../../src/element/config.ts';
import { FilterController, type FilterBarEvents, type FilterBarLike } from '../../src/element/filter-controller.ts';
import { createMappingLoader, type MappingLoader } from '../../src/element/mapping-loader.ts';
import { MappingState, type MappingApi } from '../../src/element/mapping-state.ts';
import { demoOtelIndex, readDemoJson } from '../support/demo-data.ts';
import { MAPPING_API } from '../support/mapping-api.ts';

function filter(partial: Partial<FilterFieldConfig> & Pick<FilterFieldConfig, 'field' | 'type' | 'source'>): FilterFieldConfig {
  return {
    label: partial.field, target: 'span', required: false, options: [], optionsSource: 'static',
    placeholder: '', debounce: 0, width: 0, autoRange: false, ...partial,
  };
}

class FakeBar implements FilterBarLike {
  updates = 0;
  hosted = false;
  disposed = false;
  lastAutoFetch: boolean | null = null;
  constructor(readonly events: FilterBarEvents) {}
  update(_model: FilterModel, autoFetch: boolean): void {
    this.updates++;
    this.lastAutoFetch = autoFetch;
  }
  dispose(): void {
    this.disposed = true;
  }
}

interface Rig {
  readonly controller: FilterController<FakeBar>;
  /** The bar, once its code has arrived; throws before. */
  readonly bar: FakeBar;
  /** How many times the bar's code was requested. */
  loads: number;
  readonly store: ReturnType<typeof createTraceStore>;
  readonly config: TraceVisualizerConfig;
  readonly events: Array<{ type: string; detail: unknown }>;
  readonly calls: Array<{ url: string | undefined; params: Record<string, string | string[]> }>;
  statusChanges: number;
  callback: FetchCallback | null;
  /** The timers the controller started, in order; `stopped` once it stopped one. */
  readonly timers: Array<{ ms: number; run: () => void; stopped: boolean }>;
}

/** A loader that has the mapping code at once (the element's own would import the chunk, which takes a real wait). */
const readyLoader = (): MappingLoader => createMappingLoader(() => Promise.resolve(MAPPING_API));

/** What the controller asks for the bar's code: how it answers is up to the test, by default at once. */
type BarCode = () => Promise<(events: FilterBarEvents) => FakeBar>;

function rig(config: TraceVisualizerConfig, mapping?: MappingState, mappingLoader: MappingLoader = readyLoader(), barCode?: BarCode): Rig {
  const store = createTraceStore({ schedule: () => undefined });
  store.setData(demoOtelIndex());
  const payload = readDemoJson('data/checkout-trace.json') as TraceData;
  const r = {
    store, config, events: [] as Rig['events'], calls: [] as Rig['calls'], statusChanges: 0, loads: 0,
    callback: null as FetchCallback | null, timers: [] as Rig['timers'],
  } as Rig;
  r.callback = async (url, params) => {
    r.calls.push({ url, params });
    return payload;
  };
  let bar: FakeBar | undefined;
  const controller = new FilterController<FakeBar>(
    {
      store,
      config: () => r.config,
      fetchCallback: () => r.callback,
      dispatch: (type, detail) => r.events.push({ type, detail }),
      statusChanged: () => {
        r.statusChanges++;
      },
      mapping,
      mappingLoader,
      barReady: (ready) => {
        ready.hosted = true;
      },
      setTimer: (run, ms) => {
        const timer = { ms, run, stopped: false };
        r.timers.push(timer);
        return () => {
          timer.stopped = true;
        };
      },
    },
    () => {
      r.loads++;
      return (barCode ?? (() => Promise.resolve((events) => new FakeBar(events))))().then((make) => (events) => {
        bar = make(events);
        return bar;
      });
    },
  );
  return Object.defineProperty(Object.assign(r, { controller }), 'bar', {
    get: () => {
      if (bar === undefined) throw new Error('the bar has not arrived');
      return bar;
    },
  });
}

const user = (r: Rig, field: string, source: FilterSource, value: FilterValue): void => r.bar.events.onChange(field, source, value);
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
/** The timers still waiting: started, and neither run nor stopped. */
const waiting = (r: Rig): Rig['timers'] => r.timers.filter((timer) => !timer.stopped);
/** Run the one waiting timer, as if its time had come, and let what it started settle. */
const fireTimer = async (r: Rig): Promise<void> => {
  const [timer, ...more] = waiting(r);
  assert.ok(timer !== undefined && more.length === 0, 'one timer waits');
  timer.stopped = true;
  timer.run();
  await settle();
};
/** Configure, and let the bar's code arrive. */
const configure = async (r: Rig): Promise<void> => {
  r.controller.configure();
  await settle();
};

test('configure takes the configs and draws the bar', async () => {
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] });
  await configure(r);
  assert.equal(r.controller.model.configs.length, 1);
  assert.ok(r.bar.updates > 0);
  assert.equal(r.bar.lastAutoFetch, true);
  assert.equal(r.store.state.matched, null, 'no value yet: no filter');
});

test('a local filter puts its result into the store, and reports the change', async () => {
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] });
  await configure(r);

  user(r, 'spanName', 'local', 'PaymentService');
  const matched = r.store.state.matched;
  assert.ok(matched !== null && matched.size > 0 && matched.size < r.store.state.data.index.size);
  assert.deepEqual(r.events, [{ type: 'filter-changed', detail: { field: 'spanName', source: 'local', value: 'PaymentService', allFilters: { spanName: 'PaymentService' } } }]);
  assert.equal(r.calls.length, 0, 'a local filter never fetches');
});

test('clearing the local filters empties them and lifts the mask', async () => {
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] });
  await configure(r);
  user(r, 'spanName', 'local', 'PaymentService');
  r.bar.events.onClear();
  assert.equal(r.controller.model.get('spanName', 'local'), '');
  assert.equal(r.store.state.matched, null);
});

test('an external filter fetches at once with its parameters, and the answer replaces the data', async () => {
  const r = rig({ dataUrl: '/api', filterConfigs: [filter({ field: 'q', type: 'text', source: 'external' })] });
  await configure(r);
  const before = r.store.state.data.index;

  user(r, 'q', 'external', 'abc');
  assert.equal(r.controller.fetching, true);
  await settle();

  assert.deepEqual(r.calls, [{ url: '/api', params: { q: 'abc' } }]);
  assert.equal(r.controller.fetching, false);
  assert.notEqual(r.store.state.data.index, before);
  assert.ok(r.statusChanges >= 2, 'status told about the start and the end');
});

test('with auto-fetch off an external change waits for Search', async () => {
  const r = rig({ dataUrl: '/api', autoFetch: false, filterConfigs: [filter({ field: 'q', type: 'text', source: 'external' })] });
  await configure(r);
  assert.equal(r.bar.lastAutoFetch, false);

  user(r, 'q', 'external', 'abc');
  await settle();
  assert.equal(r.calls.length, 0);

  r.bar.events.onSearch();
  await settle();
  assert.equal(r.calls.length, 1);
});

test('a required external filter without a value empties the data and fetches nothing', async () => {
  const r = rig({ dataUrl: '/api', filterConfigs: [filter({ field: 'id', type: 'text', source: 'external', required: true })] });
  await configure(r);
  user(r, 'id', 'external', '');
  await settle();
  assert.equal(r.calls.length, 0);
  assert.equal(r.store.state.data.index.size, 0);
  assert.equal(r.controller.model.requiredUnfilled(), true);
});

test('a failed fetch leaves no data and no spinner, and reports the error', async () => {
  const r = rig({ dataUrl: '/api', filterConfigs: [filter({ field: 'q', type: 'text', source: 'external' })] });
  r.callback = async () => {
    throw new Error('boom');
  };
  await configure(r);
  user(r, 'q', 'external', 'x');
  await settle();
  assert.equal(r.store.state.data.index.size, 0);
  assert.equal(r.controller.fetching, false);
  assert.equal(r.store.state.data.phase, 'error');
  assert.equal(r.store.state.data.error, 'boom');
});

test('a later successful fetch clears the error', async () => {
  const r = rig({ dataUrl: '/api', filterConfigs: [filter({ field: 'q', type: 'text', source: 'external' })] });
  const answer = r.callback;
  r.callback = async () => {
    throw new Error('boom');
  };
  await configure(r);
  user(r, 'q', 'external', 'x');
  await settle();
  assert.equal(r.store.state.data.phase, 'error');

  r.callback = answer;
  user(r, 'q', 'external', 'y');
  await settle();
  assert.equal(r.store.state.data.phase, 'ready');
  assert.equal(r.store.state.data.error, undefined);
});

test('the answer of a superseded fetch is dropped', async () => {
  const r = rig({ dataUrl: '/api', filterConfigs: [filter({ field: 'q', type: 'text', source: 'external' })] });
  const payload = readDemoJson('data/checkout-trace.json') as TraceData;
  const releases: Array<() => void> = [];
  r.callback = (_url, params) => new Promise((resolve) => {
    r.calls.push({ url: undefined, params });
    releases.push(() => resolve(params.q === 'first' ? { resourceSpans: [] } : payload));
  });
  await configure(r);

  user(r, 'q', 'external', 'first');
  user(r, 'q', 'external', 'second');
  releases[1]();
  await settle();
  const afterSecond = r.store.state.data.index;
  releases[0]();
  await settle();

  assert.equal(r.store.state.data.index, afterSecond, 'the first answer arrived late and changed nothing');
  assert.ok(afterSecond.size > 0);
});

test('new data fills auto dropdown options and re-applies the local filter', async () => {
  const service = filter({ field: 'serviceName', type: 'dropdown', source: 'local', optionsSource: 'auto' });
  const r = rig({ filterConfigs: [service] });
  await configure(r);
  assert.ok(r.controller.model.configs[0].options.length > 1);

  user(r, 'serviceName', 'local', r.controller.model.configs[0].options[0].value);
  assert.ok(r.store.state.matched !== null);
  r.store.setData(demoOtelIndex());
  r.controller.refresh();
  assert.ok(r.store.state.matched !== null, 'the filter is still applied to the new data');
});

test('logs from a fetch are mapped once with auto-mapping: later fetches reuse the mapping', async () => {
  const logs = readDemoJson('data/fintech-logs.json') as LogEntry[];
  const applied: unknown[] = [];
  const mapping = new MappingState((result) => applied.push(result));
  const r = rig({ dataUrl: '/api', autoMapping: true, filterConfigs: [filter({ field: 'q', type: 'text', source: 'external' })] }, mapping);
  r.callback = async () => logs;
  await configure(r);

  user(r, 'q', 'external', 'a');
  await settle();
  assert.equal(r.store.state.data.index.size, 21);
  assert.equal(applied.length, 1);
  assert.equal(mapping.result, applied[0]);

  user(r, 'q', 'external', 'b');
  await settle();
  assert.equal(r.store.state.data.index.size, 21);
  assert.equal(applied.length, 1, 'the second fetch inferred nothing');
});

test('logs from a fetch without a mapping show the message that names auto-mapping, not "not iterable"', async () => {
  const logs = readDemoJson('data/fintech-logs.json') as LogEntry[];
  const r = rig({ dataUrl: '/api', filterConfigs: [filter({ field: 'q', type: 'text', source: 'external' })] });
  r.callback = async () => logs;
  await configure(r);

  user(r, 'q', 'external', 'a');
  await settle();
  assert.equal(r.store.state.data.phase, 'error');
  assert.match(r.store.state.data.error ?? '', /auto-mapping/);
  assert.match(r.store.state.data.error ?? '', /trace-id-field="trace\.id"/);
});

test('an answer that waits for the mapping code is dropped when another fetch started meanwhile', async () => {
  const logs = readDemoJson('data/fintech-logs.json') as LogEntry[];
  const applied: unknown[] = [];
  const mapping = new MappingState((result) => applied.push(result));
  let release: (api: MappingApi) => void = () => undefined;
  const loader = createMappingLoader(() => new Promise<MappingApi>((resolve) => { release = resolve; }));
  const r = rig({ dataUrl: '/api', autoMapping: true, filterConfigs: [filter({ field: 'q', type: 'text', source: 'external' })] }, mapping, loader);
  r.callback = async () => logs;
  await configure(r);
  const before = r.store.state.data.index;

  user(r, 'q', 'external', 'a');
  user(r, 'q', 'external', 'b');
  await settle();
  assert.equal(r.store.state.data.index, before, 'nothing is shown while the mapping code loads');
  assert.equal(r.controller.fetching, true);

  release(MAPPING_API);
  await settle();
  assert.equal(r.store.state.data.index.size, 21, 'the newest fetch is shown');
  assert.equal(applied.length, 1, 'the superseded one inferred nothing');
  assert.equal(r.controller.fetching, false);
});

test('a mapping code that cannot be loaded shows an error, and a later fetch tries again', async () => {
  const logs = readDemoJson('data/fintech-logs.json') as LogEntry[];
  let attempts = 0;
  const loader = createMappingLoader(() => (++attempts === 1 ? Promise.reject(new Error('network down')) : Promise.resolve(MAPPING_API)));
  const r = rig({ dataUrl: '/api', autoMapping: true, filterConfigs: [filter({ field: 'q', type: 'text', source: 'external' })] }, undefined, loader);
  r.callback = async () => logs;
  await configure(r);

  user(r, 'q', 'external', 'a');
  await settle();
  assert.equal(r.store.state.data.phase, 'error');
  assert.match(r.store.state.data.error ?? '', /Could not load the log mapping code: network down/);
  assert.equal(r.controller.fetching, false);

  user(r, 'q', 'external', 'b');
  await settle();
  assert.equal(r.store.state.data.phase, 'ready');
  assert.equal(r.store.state.data.index.size, 21);
});

test('answers that need no inference never ask for the mapping code', async () => {
  let requested = 0;
  const loader = createMappingLoader(() => { requested++; return Promise.resolve(MAPPING_API); });
  const logs = readDemoJson('data/fintech-logs.json') as LogEntry[];
  const mapped: TraceVisualizerConfig = { traceIdField: 'trace.id', serviceNameField: 'service.name', spanNameField: 'operation', timestampField: 'ts' };
  const r = rig({ dataUrl: '/api', filterConfigs: [filter({ field: 'q', type: 'text', source: 'external' })] }, undefined, loader);
  await configure(r);

  user(r, 'q', 'external', 'a'); // trace data
  await settle();
  r.callback = async () => logs;
  Object.assign(r, { config: { ...r.config, ...mapped } }); // logs with a complete mapping, auto-mapping off
  user(r, 'q', 'external', 'b');
  await settle();
  assert.equal(r.store.state.data.phase, 'ready');
  assert.equal(requested, 0);
});

test('without auto-mapping, an unavailable mapping file falls back to the missing-attributes message', async () => {
  const logs = readDemoJson('data/fintech-logs.json') as LogEntry[];
  const loader = createMappingLoader(() => Promise.reject(new Error('network down')));
  const r = rig({ dataUrl: '/api', traceIdField: 'trace.id', filterConfigs: [filter({ field: 'q', type: 'text', source: 'external' })] }, undefined, loader);
  r.callback = async () => logs;
  await configure(r);

  user(r, 'q', 'external', 'a');
  await settle();
  assert.equal(r.store.state.data.phase, 'error');
  assert.match(r.store.state.data.error ?? '', /Add the auto-mapping attribute, or set service-name-field, span-name-field, timestamp-field\./);
  assert.doesNotMatch(r.store.state.data.error ?? '', /Could not load/);
});

test('a fetch reads the current config after awaiting the response', async () => {
  const logs = readDemoJson('data/fintech-logs.json') as LogEntry[];
  let requested = 0;
  const loader = createMappingLoader(() => { requested++; return Promise.resolve(MAPPING_API); });
  let release: (data: LogEntry[]) => void = () => undefined;
  const r = rig({ dataUrl: '/api', filterConfigs: [filter({ field: 'q', type: 'text', source: 'external' })] }, undefined, loader);
  r.callback = () => new Promise((resolve) => { release = resolve; });
  await configure(r);

  user(r, 'q', 'external', 'a');
  // The page sets a complete mapping while the fetch is still in flight.
  Object.assign(r, {
    config: {
      ...r.config,
      traceIdField: 'trace.id',
      serviceNameField: 'service.name',
      spanNameField: 'operation',
      timestampField: 'ts',
    },
  });
  release(logs);
  await settle();
  assert.equal(r.store.state.data.phase, 'ready');
  assert.equal(r.store.state.data.index.size > 0, true);
  assert.equal(requested, 0, 'the complete mapping that arrived mid-fetch skipped the mapping code');
});

test('dispose stops the bar', async () => {
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] });
  await configure(r);
  r.controller.dispose();
  assert.equal(r.bar.disposed, true);
});

test('dispose without a bar is harmless', () => {
  const r = rig({});
  r.controller.dispose();
  assert.equal(r.controller.bar, null);
});

// The bar is a file of its own, loaded when there are filters; the rules do not wait for it.

/** Bar code that arrives when the test says so, or fails when it says so. */
function heldBarCode(): { code: BarCode; release(): void; fail(message: string): void } {
  let settleCode: { ok(): void; fail(error: Error): void } = { ok: () => undefined, fail: () => undefined };
  return {
    code: () => new Promise((resolve, reject) => {
      settleCode = { ok: () => resolve((events) => new FakeBar(events)), fail: reject };
    }),
    release: () => settleCode.ok(),
    fail: (message) => settleCode.fail(new Error(message)),
  };
}

test('without filters the bar is never requested', async () => {
  const r = rig({});
  await configure(r);
  r.controller.refresh();
  assert.equal(r.loads, 0);
  assert.equal(r.controller.bar, null);
  assert.equal(r.controller.barError, null);
});

test('with filters the bar is requested once, however often the configuration is applied', async () => {
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] });
  assert.equal(r.controller.bar, null, 'not before configure');
  r.controller.configure();
  r.controller.configure();
  assert.equal(r.loads, 1, 'asked at once, and once while it is on its way');
  await settle();
  assert.ok(r.controller.bar !== null);
  assert.equal(r.bar.hosted, true, 'the host was told to put it in the page');

  r.controller.configure();
  r.controller.refresh();
  await settle();
  assert.equal(r.loads, 1, 'never again once it is here');
});

test('the filters work while the bar is on its way, and the bar then shows the current state', async () => {
  const held = heldBarCode();
  const r = rig({ filterConfigs: [filter({ field: 'serviceName', type: 'dropdown', source: 'local', optionsSource: 'auto' }), filter({ field: 'q', type: 'text', source: 'external', required: true })] }, undefined, undefined, held.code);
  r.controller.configure();
  assert.equal(r.controller.bar, null);
  assert.equal(r.controller.hasExternal(), true);
  assert.equal(r.controller.model.requiredUnfilled(), true, 'the status can still say "required"');
  assert.ok(r.controller.model.configs[0].options.length > 1, 'auto options are learned without the bar');

  // the page sets a value through the model's own API while the bar is missing
  r.controller.model.set('serviceName', 'local', r.controller.model.configs[0].options[0].value);
  r.controller.refresh();
  assert.ok(r.store.state.matched !== null, 'local filtering applies without the bar');

  held.release();
  await settle();
  assert.equal(r.bar.updates, 1, 'the bar is drawn once on arrival');
  assert.equal(r.bar.lastAutoFetch, true);
  assert.equal(r.bar.hosted, true);
});

test('the bar that arrives takes events as before', async () => {
  const held = heldBarCode();
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined, held.code);
  r.controller.configure();
  held.release();
  await settle();
  user(r, 'spanName', 'local', 'PaymentService');
  assert.ok(r.store.state.matched !== null);
  assert.equal(r.events.length, 1);
});

test('a bar that cannot be loaded shows its error, and the next configure tries again', async () => {
  let attempts = 0;
  const r = rig(
    { filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined,
    () => (++attempts === 1 ? Promise.reject(new Error('network down')) : Promise.resolve((events) => new FakeBar(events))),
  );
  const before = r.statusChanges;
  await configure(r);
  assert.equal(r.controller.bar, null);
  assert.equal(r.controller.barError, 'network down');
  assert.ok(r.statusChanges > before + 1, 'the host was told, to show the status');

  // the local filtering rules are unharmed
  r.controller.model.set('spanName', 'local', 'PaymentService');
  r.controller.applyLocal();
  assert.ok(r.store.state.matched !== null);

  await configure(r);
  assert.equal(attempts, 2);
  assert.ok(r.controller.bar !== null);
  assert.equal(r.controller.barError, null, 'a later success clears it');
  assert.equal(r.bar.hosted, true);
});

test('a failure is forgotten when the filters are gone', async () => {
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined, () => Promise.reject(new Error('offline')));
  await configure(r);
  assert.equal(r.controller.barError, 'offline');
  Object.assign(r, { config: {} });
  await configure(r);
  assert.equal(r.controller.barError, null);
  assert.equal(r.loads, 1, 'and nothing is asked for');
});

test('new data tries again after a failure, but not while the bar is fine', async () => {
  let attempts = 0;
  const r = rig(
    { filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined,
    () => (++attempts === 1 ? Promise.reject(new Error('offline')) : Promise.resolve((events) => new FakeBar(events))),
  );
  await configure(r);
  assert.equal(r.controller.barError, 'offline');

  r.store.setData(demoOtelIndex());
  r.controller.refresh();
  await settle();
  assert.equal(attempts, 2);
  assert.equal(r.controller.barError, null);
  assert.ok(r.controller.bar !== null);
});

test('a bar that arrives after dispose is ignored, and a later configure asks again', async () => {
  const held = heldBarCode();
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined, held.code);
  r.controller.configure();
  r.controller.dispose();
  held.release();
  await settle();
  assert.equal(r.controller.bar, null);
  assert.equal(r.controller.barError, null);

  r.controller.configure();
  assert.equal(r.loads, 2);
  held.release();
  await settle();
  assert.ok(r.controller.bar !== null);
});

test('retryBar tries again after a failure, and only then', async () => {
  let attempts = 0;
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined, () => {
    attempts++;
    return attempts === 1 ? Promise.reject(new Error('offline')) : Promise.resolve((events) => new FakeBar(events));
  });
  r.controller.retryBar();
  assert.equal(r.loads, 0, 'nothing failed yet, so nothing is retried');
  await configure(r);
  assert.equal(r.controller.barError, 'offline');
  r.controller.retryBar();
  await settle();
  assert.equal(r.controller.barError, null, 'the retry brought the bar');
  assert.notEqual(r.controller.bar, null);
  r.controller.retryBar();
  assert.equal(attempts, 2, 'with the bar here a retry asks for nothing');
});

test('a failure that arrives after the filters were removed is not shown', async () => {
  const held = heldBarCode();
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined, held.code);
  r.controller.configure(); // the code is on its way
  Object.assign(r, { config: {} });
  r.controller.configure(); // the filters are gone before it arrives
  held.fail('offline');
  await settle();
  assert.equal(r.controller.barError, null, 'nobody waits for the bar any more');
  r.controller.refresh();
  assert.equal(r.loads, 1, 'and nothing asks for it again');
});

test('a failure that arrives after dispose is not shown', async () => {
  const held = heldBarCode();
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined, held.code);
  r.controller.configure();
  r.controller.dispose();
  held.fail('late');
  await settle();
  assert.equal(r.controller.barError, null);
});

test('with the filters gone the bar stays, drawn from an empty model', async () => {
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] });
  await configure(r);
  const bar = r.bar;
  Object.assign(r, { config: {} });
  await configure(r);
  assert.equal(r.controller.bar, bar);
  assert.equal(r.loads, 1);
  assert.equal(r.controller.model.configs.length, 0);
});

test('a bar that cannot be loaded is tried again on its own, waiting longer after each failure, until it loads', async () => {
  let attempts = 0;
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined, () =>
    ++attempts <= 6 ? Promise.reject(new Error('offline')) : Promise.resolve((events) => new FakeBar(events)));
  await configure(r);
  assert.equal(r.controller.barError, 'offline');
  for (let failures = 1; failures <= 6; failures++) {
    assert.equal(r.loads, failures);
    assert.equal(waiting(r)[0]?.ms, [1_000, 2_000, 5_000, 10_000, 30_000, 30_000][failures - 1], `the wait after ${failures} failures`);
    await fireTimer(r);
  }
  assert.equal(r.loads, 7);
  assert.notEqual(r.controller.bar, null);
  assert.equal(r.controller.barError, null);
  assert.deepEqual(waiting(r), [], 'nothing more is tried');
});

test('a try from new data while a retry waits does not start a second timer, and success stops the waiting one', async () => {
  let attempts = 0;
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined, () =>
    ++attempts <= 2 ? Promise.reject(new Error('offline')) : Promise.resolve((events) => new FakeBar(events)));
  await configure(r);
  r.controller.refresh(); // fails again
  await settle();
  assert.equal(r.loads, 2);
  assert.equal(waiting(r).length, 1, 'still one timer');
  r.controller.retryBar(); // succeeds
  await settle();
  assert.notEqual(r.controller.bar, null);
  assert.deepEqual(waiting(r), [], 'the waiting timer was stopped');

  // a later failure starts from the shortest wait again
  const again = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined, () => Promise.reject(new Error('offline')));
  await configure(again);
  await fireTimer(again);
  assert.equal(waiting(again)[0]?.ms, 2_000);
});

test('the automatic tries stop after 5 minutes of failures, and a data change or another view still tries', async () => {
  const r = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined, () => Promise.reject(new Error('offline')));
  await configure(r);
  while (waiting(r).length > 0) await fireTimer(r);
  const waited = r.timers.reduce((sum, timer) => sum + timer.ms, 0);
  assert.equal(waited, 1_000 + 2_000 + 5_000 + 10_000 + 9 * 30_000, 'every try that fits in 5 minutes, and no more');
  assert.equal(r.loads, 1 + r.timers.length);
  assert.equal(r.controller.barError, 'offline', 'the error stays');

  r.controller.retryBar();
  await settle();
  assert.equal(r.loads, 2 + r.timers.length, 'another view tries once more');
  assert.deepEqual(waiting(r), [], 'without starting the automatic tries again');
});

test('the automatic retry stops when the filters are gone or the controller is disposed', async () => {
  const failing = (): Promise<never> => Promise.reject(new Error('offline'));
  const removed = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined, failing);
  await configure(removed);
  assert.equal(waiting(removed).length, 1);
  Object.assign(removed, { config: {} });
  await configure(removed);
  assert.deepEqual(waiting(removed), []);

  const disposed = rig({ filterConfigs: [filter({ field: 'spanName', type: 'text', source: 'local' })] }, undefined, undefined, failing);
  await configure(disposed);
  disposed.controller.dispose();
  assert.deepEqual(waiting(disposed), []);
  assert.equal(disposed.loads, 1);
});
