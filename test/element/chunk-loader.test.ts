/**
 * The generic chunk loader: one request for concurrent calls, a failure that says what failed and is not
 * remembered, and the error classes that tell chunks apart.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChunkLoadError, createChunkLoader } from '../../src/element/chunk-loader.ts';
import { MappingCodeError, createMappingLoader } from '../../src/element/mapping-loader.ts';

/** A loader over an import that the test settles by hand, and how often it was started. */
function gated(what = 'thing'): { loader: ReturnType<typeof createChunkLoader<string>>; started: () => number; resolve: (value: string) => void; reject: (error: unknown) => void } {
  let started = 0;
  let resolve: (value: string) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const loader = createChunkLoader(() => {
    started++;
    return new Promise<string>((res, rej) => { resolve = res; reject = rej; });
  }, what);
  return { loader, started: () => started, resolve: (value) => resolve(value), reject: (error) => reject(error) };
}

test('concurrent calls share one request, and the result is kept', async () => {
  const g = gated();
  assert.equal(g.loader.loaded(), null);
  const first = g.loader.load();
  assert.equal(g.loader.load(), first);
  assert.equal(g.started(), 1);
  g.resolve('code');
  assert.equal(await first, 'code');
  assert.equal(g.loader.loaded(), 'code');
  assert.equal(await g.loader.load(), 'code');
  assert.equal(g.started(), 1, 'loaded once and kept');
});

test('a failure becomes a ChunkLoadError with the cause, is not remembered, and the next call retries', async () => {
  const g = gated('flame view');
  const cause = new Error('Failed to fetch');
  const failed = g.loader.load();
  g.reject(cause);
  await assert.rejects(failed, (error: unknown) => {
    assert.ok(error instanceof ChunkLoadError);
    assert.equal(error.name, 'ChunkLoadError');
    assert.equal(error.message, 'Could not load the flame view: Failed to fetch');
    assert.equal(error.cause, cause);
    return true;
  });
  assert.equal(g.loader.loaded(), null);
  const again = g.loader.load();
  assert.equal(g.started(), 2);
  g.resolve('code');
  assert.equal(await again, 'code');
});

test('a rejection without a message, or that is not an Error, leaves the message at the name', async () => {
  for (const reason of [new Error(''), 'offline', undefined]) {
    const g = gated('filter bar');
    const failed = g.loader.load();
    g.reject(reason);
    await assert.rejects(failed, (error: unknown) => error instanceof ChunkLoadError && error.message === 'Could not load the filter bar' && error.cause === reason);
  }
});

test('the mapping loader reports a MappingCodeError, which is a ChunkLoadError', async () => {
  const loader = createMappingLoader(() => Promise.reject(new Error('offline')));
  await assert.rejects(loader.load(), (error: unknown) => {
    assert.ok(error instanceof MappingCodeError);
    assert.ok(error instanceof ChunkLoadError);
    assert.equal(error.name, 'MappingCodeError');
    assert.equal(error.message, 'Could not load the log mapping code: offline');
    return true;
  });
});
