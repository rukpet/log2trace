/**
 * Filter controller: joins the filter bar, the filter model, the store and the data source.
 *
 * - A local filter narrows the spans that are loaded: the model matches them and the result goes
 *   into the store as the filter mask, which every view honours.
 * - An external filter asks the data source for other data: the controller fetches (at once, or when
 *   Search is pressed), indexes the answer and puts it into the store. A required external filter
 *   without a value holds the data back.
 * - Every change a user makes is reported as a `filter-changed` event.
 *
 * It draws nothing itself, and the bar is not part of it: the bar's code is a file of its own that is
 * requested when there is something to filter (see `shell/filter/chunk.ts`), and everything here works
 * while it is on its way. It is tested in Node with a fake bar.
 */

import type { FetchCallback, FilterSource, FilterValue } from '../core/config.ts';
import { FilterModel } from '../core/filter-model.ts';
import type { TraceStore } from '../core/store.ts';
import type { TraceVisualizerConfig } from './config.ts';
import { emptyIndex, fetchFiltered, indexPayload, type FetchLike } from './data-source.ts';
import { MappingCodeError, mappingLoader, type MappingLoader } from './mapping-loader.ts';
import { MappingState, missingMappingFallback } from './mapping-state.ts';

/** What the controller needs of the filter bar. */
export interface FilterBarLike {
  update(model: FilterModel, autoFetch: boolean): void;
  dispose(): void;
}

/** What the bar tells the controller; the real bar and a fake both take these. */
export interface FilterBarEvents {
  onChange(field: string, source: FilterSource, value: FilterValue): void;
  onSearch(): void;
  onClear(): void;
}

/** What the controller needs of the element. */
export interface FilterHost<B extends FilterBarLike = FilterBarLike> {
  readonly store: TraceStore;
  config(): TraceVisualizerConfig;
  fetchCallback(): FetchCallback | null;
  /** Dispatch a bubbling, composed custom event. */
  dispatch(type: string, detail: unknown): void;
  /** The state the status message depends on (fetching, required fields) changed. */
  statusChanged(): void;
  /** The bar's code arrived and the bar was made: put its element in the page. It has been drawn from the current model already. */
  barReady?(bar: B): void;
  /** A fetch through the filters starts: what it shows replaces what was loaded before. */
  fetchStarted?(): void;
  readonly fetchImpl?: FetchLike;
  /** The applied mapping, so that a fetch reuses what inference chose for the first load. */
  readonly mapping?: MappingState;
  /** Where the mapping code comes from when an answer needs inference; the element's own loader by default. */
  readonly mappingLoader?: MappingLoader;
  /** Starts a timer and gives the function that stops it; `setTimeout` by default (a test passes its own). */
  readonly setTimer?: (run: () => void, ms: number) => () => void;
}

/**
 * How long to wait before the bar's code is tried again on its own after a failure: longer after each
 * failure in a row, then every 30 s, for up to {@link BAR_RETRY_FOR_MS} in all. A page that waits for a
 * required filter has no other way back once the file is reachable again: its data does not change and
 * it may have no other view to open.
 */
const BAR_RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
/** How long the automatic tries go on: a file still missing after that is unlikely to come back, so only a data change or another view tries again. */
const BAR_RETRY_FOR_MS = 5 * 60_000;

const startTimer = (run: () => void, ms: number): (() => void) => {
  const id = setTimeout(run, ms);
  return () => clearTimeout(id);
};

/** The controller of one element's filters. */
export class FilterController<B extends FilterBarLike = FilterBarLike> {
  readonly model = new FilterModel();
  private readonly host: FilterHost<B>;
  private readonly loadBar: () => Promise<(events: FilterBarEvents) => B>;
  private current: B | null = null;
  private failure: string | null = null;
  /** Whether the bar's code is being loaded. */
  private barPending = false;
  /** Counts disposals: a bar that arrives after one is not wanted any more. */
  private barEpoch = 0;
  /** Stops the timer of the next automatic try of the bar's code, while one is waiting. */
  private stopRetry: (() => void) | null = null;
  /** How many tries of the bar's code in a row failed: the next automatic try waits longer. */
  private failuresInARow = 0;
  /** How long the automatic tries since the first failure in a row have waited, in all. */
  private retriedForMs = 0;
  private isFetching = false;
  private fetchToken = 0;

  /**
   * @param host - The element.
   * @param loadBar - Loads the bar's code and gives the function that makes the bar from the handlers it must call.
   *   Called when the configuration has filters; a rejection is shown as {@link barError} and tried again on its
   *   own (after 1 s, then longer, for up to 5 minutes), and also when the data changes or another view opens.
   */
  constructor(host: FilterHost<B>, loadBar: () => Promise<(events: FilterBarEvents) => B>) {
    this.host = host;
    this.loadBar = loadBar;
  }

  /** The bar once its code has arrived, else `null` (the filters still work, they are just not drawn). */
  get bar(): B | null {
    return this.current;
  }

  /** Why the bar could not be loaded, until a later try succeeds; `null` when it loaded or is not wanted. */
  get barError(): string | null {
    return this.failure;
  }

  /** Whether an external fetch is running. */
  get fetching(): boolean {
    return this.isFetching;
  }

  hasExternal(): boolean {
    return this.model.hasExternal();
  }

  /** The configuration changed: take the filter configs, ask for the bar if there are any, and draw them. */
  configure(): void {
    this.model.configure(this.host.config().filterConfigs ?? []);
    if (this.model.configs.length === 0) {
      // nothing to draw: the bar's failure is of no interest any more, and nothing is tried again
      this.setFailure(null);
      this.cancelRetry();
    }
    this.requestBar();
    this.refresh();
    this.host.statusChanged();
  }

  /** The data changed: learn `auto` options from it, draw the bar and apply the local filters to it. */
  refresh(): void {
    this.model.fillFromData(this.host.store.state.data.index);
    this.current?.update(this.model, this.host.config().autoFetch !== false);
    this.applyLocal();
    if (this.failure !== null) this.requestBar();
  }

  /**
   * Try the bar's code again if the last try failed (the element calls it when the page moves to another view,
   * so a page whose data never changes can recover too). Does nothing while the bar is here or on its way.
   */
  retryBar(): void {
    if (this.failure !== null) this.requestBar();
  }

  /** Load the bar's code, unless it is here, on its way, or there are no filters to draw. */
  private requestBar(): void {
    if (this.current !== null || this.barPending || this.model.configs.length === 0) return;
    this.barPending = true;
    const epoch = this.barEpoch;
    this.loadBar().then(
      (make) => {
        if (epoch !== this.barEpoch) return;
        this.barPending = false;
        const bar = make({
          onChange: (field, source, value) => this.change(field, source, value),
          onSearch: () => void this.fetch(),
          onClear: () => this.clear(),
        });
        this.current = bar;
        bar.update(this.model, this.host.config().autoFetch !== false);
        this.host.barReady?.(bar);
        this.cancelRetry();
        this.setFailure(null);
      },
      (error: unknown) => {
        if (epoch !== this.barEpoch) return;
        this.barPending = false;
        if (this.model.configs.length === 0) return; // the filters were removed while the code was on its way: nobody waits for the bar
        this.setFailure(error instanceof Error ? error.message : 'Could not load the filter bar');
        this.scheduleRetry();
      },
    );
  }

  /** Try the bar's code again after a while, unless a try is already waiting or the tries have gone on long enough. */
  private scheduleRetry(): void {
    if (this.stopRetry !== null) return;
    const delay = BAR_RETRY_MS[Math.min(this.failuresInARow, BAR_RETRY_MS.length - 1)];
    if (this.retriedForMs + delay > BAR_RETRY_FOR_MS) return;
    this.failuresInARow++;
    this.retriedForMs += delay;
    this.stopRetry = (this.host.setTimer ?? startTimer)(() => {
      this.stopRetry = null;
      this.retryBar();
    }, delay);
  }

  private cancelRetry(): void {
    this.stopRetry?.();
    this.stopRetry = null;
    this.failuresInARow = 0;
    this.retriedForMs = 0;
  }

  private setFailure(message: string | null): void {
    if (message === this.failure) return;
    this.failure = message;
    this.host.statusChanged();
  }

  /** Put the local filters' result into the store. */
  applyLocal(): void {
    const { index } = this.host.store.state.data;
    this.host.store.setMatched(index.size === 0 ? null : this.model.match(index));
  }

  private change(field: string, source: FilterSource, value: FilterValue): void {
    this.model.set(field, source, value);
    this.current?.update(this.model, this.host.config().autoFetch !== false);
    this.host.dispatch('filter-changed', { field, source, value, allFilters: this.model.allValues() });
    if (source === 'external') {
      if (this.host.config().autoFetch !== false) void this.fetch();
      else this.host.statusChanged();
    } else {
      this.applyLocal();
    }
  }

  private clear(): void {
    this.model.clearLocal();
    this.current?.update(this.model, this.host.config().autoFetch !== false);
    this.applyLocal();
  }

  /** Ask the data source for the data the external filters describe. */
  async fetch(): Promise<void> {
    const token = ++this.fetchToken;
    this.host.fetchStarted?.();
    if (this.model.requiredUnfilled()) {
      this.host.store.setData(emptyIndex());
      // Nothing on screen comes from the inferred mapping now; this also drops a model answer still on its way.
      this.host.mapping?.clear();
      this.host.statusChanged();
      return;
    }

    const config = this.host.config();
    this.isFetching = true;
    this.host.statusChanged();
    try {
      const payload = await fetchFiltered({
        url: config.dataUrl,
        params: this.model.queryParams(),
        callback: this.host.fetchCallback(),
        fetchImpl: this.host.fetchImpl,
      });
      if (payload !== null && token === this.fetchToken) {
        // logs that need inference wait for the mapping code, and are dropped if another fetch started meanwhile
        const index = await indexPayload(payload, () => this.host.config(), this.host.mapping ?? new MappingState(), this.host.mappingLoader ?? mappingLoader, () => token === this.fetchToken);
        if (index !== null) this.host.store.setData(index);
      }
    } catch (error) {
      if (token === this.fetchToken) {
        // Same as a failed `data-url` load: the status message shows the error, not "No trace data loaded".
        this.host.store.setData(emptyIndex());
        this.host.mapping?.clear();
        // Without `auto-mapping` the mapping code only adds suggested fields to the message: when it could
        // not be loaded, the message lists the attributes to set, as for `data-url` and `logData`.
        const current = this.host.config();
        const message = error instanceof MappingCodeError && current.autoMapping !== true
          ? missingMappingFallback(current)
          : error instanceof Error ? error.message : 'Failed to load trace data';
        this.host.store.setPhase('error', message);
      }
    } finally {
      if (token === this.fetchToken) {
        this.isFetching = false;
        this.host.statusChanged();
      }
    }
  }

  dispose(): void {
    this.fetchToken++;
    this.barEpoch++;
    this.barPending = false;
    this.cancelRetry();
    this.current?.dispose();
  }
}
