import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mark, measure, measureAsync } from '../../src/core/instrumentation.ts';

interface RecordedCall {
  readonly op: 'mark' | 'measure' | 'clearMarks';
  readonly name?: string;
  readonly arg?: unknown;
}

function withMockPerformance(run: (calls: RecordedCall[]) => void | Promise<void>): Promise<void> {
  const calls: RecordedCall[] = [];
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  const fakePerf = {
    mark(name: string, options?: { detail?: unknown }) {
      calls.push({ op: 'mark', name, arg: options });
    },
    measure(name: string, startMark?: string) {
      calls.push({ op: 'measure', name, arg: startMark });
    },
    clearMarks(name?: string) {
      calls.push({ op: 'clearMarks', name });
    },
  };
  Object.defineProperty(globalThis, 'performance', {
    value: fakePerf,
    configurable: true,
    writable: true,
  });

  const restore = (): void => {
    if (prevDesc !== undefined) Object.defineProperty(globalThis, 'performance', prevDesc);
    else Reflect.deleteProperty(globalThis, 'performance');
  };

  return Promise.resolve(run(calls)).finally(restore);
}

function withoutPerformance(run: () => void | Promise<void>): Promise<void> {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  Object.defineProperty(globalThis, 'performance', {
    value: undefined,
    configurable: true,
    writable: true,
  });

  const restore = (): void => {
    if (prevDesc !== undefined) Object.defineProperty(globalThis, 'performance', prevDesc);
    else Reflect.deleteProperty(globalThis, 'performance');
  };

  return Promise.resolve(run()).finally(restore);
}

test('mark records log2trace: marks with and without detail', async () => {
  await withMockPerformance((calls) => {
    mark('render');
    mark('transform', { count: 12 });

    assert.deepEqual(calls, [
      { op: 'mark', name: 'log2trace:render', arg: undefined },
      { op: 'mark', name: 'log2trace:transform', arg: { detail: { count: 12 } } },
    ]);
  });
});

test('measure records start mark, measure, and clears start mark', async () => {
  await withMockPerformance((calls) => {
    const out = measure('layout', () => 42);
    assert.equal(out, 42);
    assert.deepEqual(calls, [
      { op: 'mark', name: 'log2trace:layout:start', arg: undefined },
      { op: 'measure', name: 'log2trace:layout', arg: 'log2trace:layout:start' },
      { op: 'clearMarks', name: 'log2trace:layout:start' },
    ]);
  });
});

test('measureAsync awaits the work before measuring and clearing', async () => {
  await withMockPerformance(async (calls) => {
    const out = await measureAsync('fetch', async () => {
      await Promise.resolve();
      return 'done';
    });
    assert.equal(out, 'done');
    assert.deepEqual(calls, [
      { op: 'mark', name: 'log2trace:fetch:start', arg: undefined },
      { op: 'measure', name: 'log2trace:fetch', arg: 'log2trace:fetch:start' },
      { op: 'clearMarks', name: 'log2trace:fetch:start' },
    ]);
  });
});

test('mark, measure, and measureAsync degrade cleanly when performance is unavailable', async () => {
  await withoutPerformance(async () => {
    mark('noop');
    assert.equal(measure('sync', () => 7), 7);
    assert.equal(await measureAsync('async', async () => 'ok'), 'ok');
  });
});
