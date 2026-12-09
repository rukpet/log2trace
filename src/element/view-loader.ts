/**
 * When the code of a view arrives: which views are ready, loading one on demand, and fetching the
 * declared ones while the browser is idle.
 *
 * A view that is a file of its own has {@link ViewDefinition.load}; one without it (the waterfall, and
 * every view a page registers itself) is ready at once. Readiness is remembered per definition, so
 * every element on the page shares it.
 *
 * No DOM here (the idle callback and the data-saver check can be replaced), so the rules are tested in Node.
 */

import type { ViewDefinition } from '../kit/view.ts';

/** Definitions whose `load()` has resolved. */
const loaded = new WeakSet<ViewDefinition>();
/** Loads under way, so that callers share the request. */
const pending = new WeakMap<ViewDefinition, Promise<void>>();

/** Whether the definition can `create()` a view now: it has no `load`, or its `load()` has resolved. */
export function isViewReady(definition: ViewDefinition): boolean {
  return definition.load === undefined || loaded.has(definition);
}

/**
 * Make the definition ready. Calls while it loads share the request; a failure is not remembered, so the
 * next call tries again (the definition's own `load()` is expected to allow that).
 */
export function ensureViewReady(definition: ViewDefinition): Promise<void> {
  if (isViewReady(definition)) return Promise.resolve();
  let request = pending.get(definition);
  if (request === undefined) {
    // `load` is defined here: a definition without it is ready
    request = (definition.load as () => Promise<void>)().then(
      () => {
        pending.delete(definition);
        loaded.add(definition);
      },
      (error: unknown) => {
        pending.delete(definition);
        throw error;
      },
    );
    pending.set(definition, request);
  }
  return request;
}

/** Runs `run` when the browser is idle; returns a way to cancel it. */
export type IdleScheduler = (run: () => void) => () => void;

/** What can be replaced in a {@link ViewPrefetcher}, for tests. */
export interface ViewPrefetcherOptions {
  /** When to run a prefetch. Defaults to `requestIdleCallback`, or a timer of 200 ms where there is none. */
  readonly idle?: IdleScheduler;
  /** Whether the user asked for less data. Defaults to `navigator.connection.saveData`. */
  readonly saveData?: () => boolean;
}

/** Fetches the code of views before their tabs are clicked. */
export interface ViewPrefetcher {
  /**
   * Load the views that are not ready yet, each when the browser is idle. Only the definitions given are
   * fetched; one that is already scheduled is not scheduled again. Errors are ignored: opening the view
   * loads it again and shows the error. Does nothing when the user asked to save data.
   */
  prefetch(definitions: readonly ViewDefinition[]): void;
  /** Drop the loads that have not started (a load under way cannot be taken back). Prefetching again is fine. */
  cancel(): void;
}

/** The idle scheduler of the page. */
const pageIdle: IdleScheduler = (run) => {
  if (typeof globalThis.requestIdleCallback === 'function') {
    const handle = globalThis.requestIdleCallback(run);
    return () => globalThis.cancelIdleCallback(handle);
  }
  const handle = setTimeout(run, 200);
  return () => clearTimeout(handle);
};

/** The user's data-saver setting; not every browser has it. */
const pageSaveData = (): boolean => (globalThis.navigator as { connection?: { saveData?: boolean } } | undefined)?.connection?.saveData === true;

/** A prefetcher with a queue of its own; an element makes one and cancels it when it leaves the page. */
export function createViewPrefetcher({ idle = pageIdle, saveData = pageSaveData }: ViewPrefetcherOptions = {}): ViewPrefetcher {
  const scheduled = new Map<ViewDefinition, () => void>();
  return {
    prefetch(definitions) {
      if (saveData()) return;
      for (const definition of definitions) {
        if (isViewReady(definition) || scheduled.has(definition)) continue;
        let ran = false;
        const cancel = idle(() => {
          ran = true;
          scheduled.delete(definition);
          ensureViewReady(definition).catch(() => undefined);
        });
        if (!ran) scheduled.set(definition, cancel);
      }
    },
    cancel() {
      for (const cancel of scheduled.values()) cancel();
      scheduled.clear();
    },
  };
}
