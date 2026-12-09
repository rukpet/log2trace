/**
 * When the code of a view arrives: readiness, one shared request per view, a failure that can be retried,
 * and the idle prefetch of declared views (what it skips, and how it is cancelled).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TraceView, ViewDefinition } from '../../src/kit/view.ts';
import { createViewPrefetcher, ensureViewReady, isViewReady, type IdleScheduler } from '../../src/element/view-loader.ts';
import { flameLazy, lanesLazy, sequenceLazy, serviceLazy, statsLazy } from '../../src/element/lazy-views.ts';

/** A definition whose `load` is settled by hand; `started()` is how often `load` was called. */
function gated(id = 'x'): { definition: ViewDefinition; started: () => number; resolve: () => void; reject: (error: unknown) => void } {
  let started = 0;
  let resolve: () => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const definition: ViewDefinition = {
    id,
    label: id,
    capabilities: {},
    load: () => {
      started++;
      return new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    },
    create: () => ({}) as TraceView,
  };
  return { definition, started: () => started, resolve: () => resolve(), reject: (error) => reject(error) };
}

/** A definition without `load`, as a page registers its own view. */
const plainDefinition = (): ViewDefinition => ({ id: 'plain', label: 'Plain', capabilities: {}, create: () => ({}) as TraceView });

/** An idle scheduler that runs nothing until `flush()`, and counts what was cancelled. */
function manualIdle(): { idle: IdleScheduler; flush: () => void; queued: () => number; cancelled: () => number } {
  const queue = new Map<number, () => void>();
  let next = 0;
  let cancelled = 0;
  return {
    idle: (run) => {
      const key = next++;
      queue.set(key, run);
      return () => {
        if (queue.delete(key)) cancelled++;
      };
    },
    flush: () => {
      const runs = [...queue.values()];
      queue.clear();
      for (const run of runs) run();
    },
    queued: () => queue.size,
    cancelled: () => cancelled,
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test('a definition without load is ready, and ensure does nothing', async () => {
  const plain = plainDefinition();
  assert.equal(isViewReady(plain), true);
  await ensureViewReady(plain);
});

test('a definition with load is ready once its load has resolved, and stays ready', async () => {
  const g = gated();
  assert.equal(isViewReady(g.definition), false);
  const request = ensureViewReady(g.definition);
  assert.equal(isViewReady(g.definition), false, 'not while it loads');
  g.resolve();
  await request;
  assert.equal(isViewReady(g.definition), true);
  await ensureViewReady(g.definition);
  assert.equal(g.started(), 1, 'ready: load is not called again');
});

test('callers that ask while a view loads share the request', async () => {
  const g = gated();
  const first = ensureViewReady(g.definition);
  const second = ensureViewReady(g.definition);
  assert.equal(g.started(), 1);
  g.resolve();
  await Promise.all([first, second]);
  assert.equal(g.started(), 1);
});

test('a failed load rejects every waiting caller, is not remembered, and the next ensure loads again', async () => {
  const g = gated();
  const first = ensureViewReady(g.definition);
  const second = ensureViewReady(g.definition);
  const failures = Promise.all([assert.rejects(first, /offline/), assert.rejects(second, /offline/)]);
  g.reject(new Error('offline'));
  await failures;
  assert.equal(isViewReady(g.definition), false);

  const again = ensureViewReady(g.definition);
  assert.equal(g.started(), 2, 'a new request');
  g.resolve();
  await again;
  assert.equal(isViewReady(g.definition), true);
});

test('prefetch loads only the given views that are not ready, and only when the browser is idle', async () => {
  const idle = manualIdle();
  const prefetcher = createViewPrefetcher({ idle: idle.idle, saveData: () => false });
  const wanted = gated('wanted');
  const ready = gated('ready');
  const notGiven = gated('not-given');
  const opened = ensureViewReady(ready.definition);
  ready.resolve();
  await opened;

  prefetcher.prefetch([wanted.definition, ready.definition, plainDefinition()]);
  assert.equal(wanted.started(), 0, 'nothing loads before the browser is idle');
  assert.equal(idle.queued(), 1, 'only the view that is not ready is scheduled');
  idle.flush();
  assert.equal(wanted.started(), 1);
  assert.equal(ready.started(), 1, 'a ready view is not loaded again');
  assert.equal(notGiven.started(), 0, 'a view that was not given is never loaded');
});

test('a view that is scheduled already is not scheduled twice, and one that is loading is not loaded twice', () => {
  const idle = manualIdle();
  const prefetcher = createViewPrefetcher({ idle: idle.idle, saveData: () => false });
  const g = gated();
  prefetcher.prefetch([g.definition]);
  prefetcher.prefetch([g.definition]);
  assert.equal(idle.queued(), 1);
  idle.flush();
  prefetcher.prefetch([g.definition]);
  idle.flush();
  assert.equal(g.started(), 1, 'the second prefetch found the request in flight and shared it');
});

test('a failed prefetch is swallowed, opening the view loads it again, and a later prefetch tries again', async () => {
  const idle = manualIdle();
  const prefetcher = createViewPrefetcher({ idle: idle.idle, saveData: () => false });
  const g = gated();
  prefetcher.prefetch([g.definition]);
  idle.flush();
  g.reject(new Error('offline')); // an unhandled rejection would fail the test
  await settle();
  assert.equal(isViewReady(g.definition), false);

  prefetcher.prefetch([g.definition]);
  assert.equal(idle.queued(), 1, 'scheduled again');
  idle.flush();
  assert.equal(g.started(), 2);
  g.resolve();
  await settle();
  assert.equal(isViewReady(g.definition), true);
});

test('the data saver turns the prefetch off', () => {
  const idle = manualIdle();
  let saveData = true;
  const prefetcher = createViewPrefetcher({ idle: idle.idle, saveData: () => saveData });
  const g = gated();
  prefetcher.prefetch([g.definition]);
  assert.equal(idle.queued(), 0);
  assert.equal(g.started(), 0);
  saveData = false;
  prefetcher.prefetch([g.definition]);
  assert.equal(idle.queued(), 1, 'asked again with the saver off, it is scheduled');
});

test('cancel drops what has not started, and prefetching again afterwards works', () => {
  const idle = manualIdle();
  const prefetcher = createViewPrefetcher({ idle: idle.idle, saveData: () => false });
  const a = gated('a');
  const b = gated('b');
  prefetcher.prefetch([a.definition, b.definition]);
  assert.equal(idle.queued(), 2);
  prefetcher.cancel();
  assert.equal(idle.cancelled(), 2);
  idle.flush();
  assert.equal(a.started() + b.started(), 0);

  prefetcher.prefetch([a.definition]);
  assert.equal(idle.queued(), 1);
  idle.flush();
  assert.equal(a.started(), 1);
});

test('the default scheduler (a timer where there is no requestIdleCallback) can be cancelled', () => {
  const prefetcher = createViewPrefetcher({ saveData: () => false });
  const g = gated();
  prefetcher.prefetch([g.definition]);
  prefetcher.cancel(); // clears the timer, so the test process does not wait for it
  assert.equal(g.started(), 0);
});

test('the lazy views come in the order of the registry, each with a clear error before load()', () => {
  const lazy = [lanesLazy, flameLazy, serviceLazy, sequenceLazy, statsLazy];
  assert.deepEqual(lazy.map((view) => view.id), ['lanes', 'flame', 'service', 'sequence', 'stats']);
  assert.deepEqual(lazy.map((view) => view.label), ['Lanes', 'Flame graph', 'Service graph', 'Sequence', 'Stats']);
  assert.deepEqual(lazy.map((view) => view.capabilities.legend), [true, true, false, true, true]);
  for (const view of lazy) {
    assert.equal(typeof view.load, 'function');
    assert.equal(isViewReady(view), false);
    assert.throws(() => view.create(), new Error(`The ${view.id} view is not loaded yet; await load() first`));
  }
});
