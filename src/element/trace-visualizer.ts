/**
 * The `<trace-visualizer>` element: the trace view.
 *
 * It owns what every view shares and hosts one view at a time. The shared part: the store (data,
 * selection, hover, collapse, filter result, time window), the filter bar and its controller, the
 * toolbar with the legend, the view tabs, the tooltip, the detail panel, the status message, the
 * live region, the configuration and the data loading. The view is whatever `view` names
 * (`waterfall`, `lanes`, `flame`, `service`, `sequence` or `stats` out of the box, anything registered with
 * `registerView`): it is mounted into one surface, reads and writes the store, and reports hovers
 * through its context. Only the active view is mounted; switching saves its state (`getState`) and
 * restores it when the tab is shown again.
 *
 * Data comes from `traceData`, `logData`, `data-url` (OTel trace data, or raw logs when the
 * transform attributes are given) or from external filters and `fetchCallback`. With `auto-mapping`,
 * raw logs without a complete mapping get one inferred from their contents (once; the "Mapping"
 * button shows what was chosen, and `mapping-applied` and `mapping` report it). Configuration is
 * the set of attributes and `<trace-filter>` and `<span-kind-rule>` children (whose `color` sets the
 * colour of its span kind), plus `theme` (`light`, `dark`, default follows the page), `wheel-zoom`,
 * `gutter-width`, and
 * `view` (the current view). The available views, their order, optional tab labels, initial
 * `active` tab, and per-view options are declared through `<trace-view>` children (with more
 * than one, tabs appear; with none, the primary `waterfall` view is shown).
 */

import componentCss from 'virtual:component-css';
import {
  API_ORIGIN,
  Slice,
  SpanKind,
  createTraceStore,
  describeSpan,
  spanKindName,
  touches,
  type ChangeSet,
  type FetchCallback,
  type LogEntry,
  type SpanId,
  type TimeWindow,
  type TraceData,
  type TraceStore,
  type TransformConfig,
} from '../core/index.ts';
import type { AiAnalysis, Insight } from '../core/insights/index.ts';
import type { MappingResult } from '../core/mapping/index.ts';
import type { SpanIndex } from '../core/span-index.ts';
import * as a11yStyles from '../kit/a11y.css.ts';
import { h } from '../kit/dom.ts';
import { getFrameScheduler } from '../kit/scheduler.ts';
import { KIND_TOKENS, cssVariableName } from '../kit/theme/theme.ts';
import { vars } from '../kit/theme/tokens.css.ts';
import {
  getView,
  listViews,
  registerView,
  resolveViews,
  type TraceView,
  type ViewContext,
  type ViewDefinition,
  type ViewHit,
  type ViewTab,
} from '../kit/view.ts';
import type { ViewOptions } from '../kit/view-options.ts';
import { DetailPanel } from '../shell/detail.ts';
import type { FilterBar } from '../shell/filter/filter-bar.ts';
import { createInsightsButton, type InsightsButton } from '../shell/insights-button.ts';
import type { InsightsPanel } from '../shell/insights/panel.ts';
import { createLegend } from '../shell/legend.ts';
import { wasInferred } from '../shell/mapping-model.ts';
import { createCopyAttributes, createMappingButton, type MappingButton } from '../shell/mapping-panel.ts';
import * as shellStyles from '../shell/shell.css.ts';
import { createToolbar, type Toolbar } from '../shell/toolbar.ts';
import { Tooltip } from '../shell/tooltip.ts';
import { createViewTabs, type ViewTabs } from '../shell/view-tabs.ts';
import type { WaterfallController } from '../views/waterfall/controller.ts';
import type { PainterStats, WaterfallPainter } from '../views/waterfall/paint/dom.ts';
import { WaterfallView, waterfallDefinition } from '../views/waterfall/view.ts';
import { isTransformReady, mergeConfig, readConfig, readKindColors, readViews, type TraceVisualizerConfig } from './config.ts';
import { fetchJson, indexLogs, indexPayload, needsMappingApi, payloadToIndex } from './data-source.ts';
import { FilterController } from './filter-controller.ts';
import { filterBarLoader } from './filter-loader.ts';
import type { AnalyzeCallback } from './insights-host.ts';
import { InsightsController } from './insights-controller.ts';
import { insightsLoader } from './insights-loader.ts';
import { MappingCodeError, mappingLoader } from './mapping-loader.ts';
import { MappingError, MappingState, TRANSFORM_KEYS, allRolesSet, mappingSource, missingMappingFallback, needsInference, type MappingChange } from './mapping-state.ts';
import * as styles from './element.css.ts';
import { flameLazy, lanesLazy, sequenceLazy, serviceLazy, statsLazy } from './lazy-views.ts';
import { createViewNotice } from './view-notice.ts';
import { createViewPrefetcher, ensureViewReady, isViewReady } from './view-loader.ts';

// The waterfall is in this file; the other views are files of their own that load when they are needed.
registerView(waterfallDefinition);
registerView(lanesLazy);
registerView(flameLazy);
registerView(serviceLazy);
registerView(sequenceLazy);
registerView(statsLazy);

const styleSheet = new CSSStyleSheet();
styleSheet.replaceSync(componentCss);

/** Raw logs and how to read them, as the `logData` setter takes them. */
export interface LogDataInput {
  /** Raw JSON log records to transform into OpenTelemetry spans. */
  readonly logs: LogEntry[];
  /**
   * Field mappings and classification rules used by `transformLogs`. Optional with `auto-mapping`: the
   * mapping is then inferred around the fields the attributes set.
   */
  readonly config?: TransformConfig;
}

/** Options of {@link TraceVisualizerElement.selectSpan}. */
export interface SelectSpanOptions {
  /** Bring the span into view in the active view. Default true. */
  readonly reveal?: boolean;
}

let instances = 0;

/** Attributes of `<trace-view>` reserved for the host rather than passed as view options. */
const RESERVED_VIEW_ATTRIBUTES = new Set(['type', 'label', 'active']);

/** The attributes the element reacts to. */
const OBSERVED = [
  'data-url', 'theme', 'wheel-zoom', 'view',
  'trace-id-field', 'span-group-fields', 'span-name-field', 'service-name-field', 'timestamp-field',
  'end-time-field', 'parent-span-id-field', 'parent-span-lookup-fields', 'span-id-field', 'status-code-field', 'default-span-kind',
  'height', 'span-height', 'span-padding', 'gutter-width', 'show-legend', 'full-width', 'detail-panel-width',
  'auto-fetch', 'auto-mapping', 'mapping-advisor', 'insights', 'insights-advisor',
];

/** The attributes that say how logs map to spans, and `auto-mapping`. */
const MAPPING_ATTRIBUTES = new Set([
  'auto-mapping', 'trace-id-field', 'span-group-fields', 'span-name-field', 'service-name-field', 'timestamp-field',
  'end-time-field', 'parent-span-id-field', 'parent-span-lookup-fields', 'span-id-field', 'status-code-field', 'default-span-kind',
]);

/** What the status message says, or nothing when the view is showing data. */
interface Status {
  readonly kind: 'loading' | 'required' | 'error' | 'empty' | 'no-match';
  readonly text: string;
  readonly spinner?: boolean;
  /** Lines to show below the text as code. */
  readonly detail?: string;
}

/** The view being shown. */
interface ActiveView {
  readonly definition: ViewDefinition;
  readonly view: TraceView;
}

/** Everything that exists only while the element is in a document. */
interface Connected {
  readonly cleanups: Array<() => void>;
}

/** Custom element backing the `<trace-visualizer>` tag. */
export class TraceVisualizerElement extends HTMLElement {
  /** HTML attribute names observed for reactive updates. */
  static get observedAttributes(): string[] {
    return OBSERVED;
  }

  private readonly shared: TraceStore;
  private readonly shadow: ShadowRoot;
  private readonly stage: HTMLElement;
  private readonly surface: HTMLElement;
  private readonly message: HTMLElement;
  private readonly live: HTMLElement;
  private readonly legend: HTMLElement;
  private readonly toolbarSlot: HTMLElement;
  private readonly tabs: ViewTabs;
  private readonly tooltip = new Tooltip();
  private readonly detail: DetailPanel;
  private readonly filters: FilterController<FilterBar>;
  private readonly mappingButton: MappingButton;
  private readonly insightsButton: InsightsButton;
  /** The row of the panels and the stage: the insights panel goes in it before the stage, when its code has arrived. */
  private readonly body: HTMLElement;
  private readonly insightsController: InsightsController<InsightsPanel>;
  /** The insights panel while it exists, and whether the page wants it showing (the button toggles it; it starts closed). */
  private insightsPanel: InsightsPanel | null = null;
  private insightsOpen = false;
  private insightsButtonShown = false;
  private analyzeCallbackValue: AnalyzeCallback | null = null;
  /** The line shown with the bar's notice while the insights code could not be loaded. */
  private insightsNotice: HTMLElement | null = null;
  /** The mapping inference chose for the logs on screen, and when to choose again. */
  private readonly mappingState = new MappingState(
    (result, change) => this.mappingChanged(result, change),
    // a model's answer that changes the mapping shows the same logs again with it
    {
      config: () => this.config,
      refined: (logs, config) => this.accept(indexLogs(logs, config)),
      // every answer is reported, also one that kept the mapping or could not be used
      advised: (result, { changed, error }) => {
        this.emit('mapping-advised', { changed, source: mappingSource(result), config: result.config, choices: result.choices, warnings: result.warnings, ...(error !== undefined ? { error } : {}) });
      },
    },
  );
  /** Whether the detail panel shows the mapping rather than the selected span. */
  private showingMapping = false;
  private mappingVersion = 0;
  private readonly instance = ++instances;
  private toolbar: Toolbar | null = null;
  private connected: Connected | null = null;
  private active: ActiveView | null = null;
  /** The line shown in the bar's place while the bar's code could not be loaded. */
  private barNotice: HTMLElement | null = null;
  /**
   * The view that was shown when another one, still loading, took its place; the `view-changed` event names it as previous.
   * The event reports views that were mounted: a view whose code never arrived (or that the page left before it did) is
   * neither a `view` nor a `previous`, so leaving it for the view that was shown before fires nothing.
   */
  private leftForLoading: string | null = null;
  /** The view whose code is on its way (or failed to come): its tab is active and the surface shows a notice. */
  private loading: ViewDefinition | null = null;
  private readonly prefetcher = createViewPrefetcher();
  private readonly viewStates = new Map<string, unknown>();
  private readonly selectionWhenHidden = new Map<string, SpanId | null>();
  private programmatic: TraceVisualizerConfig = {};
  /** `auto-mapping` and `mapping-advisor` as in effect when they were last looked at (see {@link mappingSettingChanged}). */
  private mappingSetting = { auto: false, advisor: '' };
  private fetchCallbackValue: FetchCallback | null = null;
  private statusKey = '';
  private loadToken = 0;
  /** Counts filter fetches, whose data replaces logs that are still waiting for the mapping code. */
  private filterFetches = 0;
  /**
   * How to load again the logs that failed for want of a mapping (`data-url` or `logData`), while that
   * load, or its reload, is still the latest one (`token`). A change of a mapping attribute runs it
   * again (see {@link reloadAfterMappingError}).
   */
  private mappingRecovery: { token: number; readonly run: () => void } | null = null;
  private recoveryScheduled = false;
  private apiSelecting = false;
  private appliedHeight: number | undefined;
  private appliedKindVars = new Map<string, string>();
  /** The duplicate span-kind colours last warned about, so the same warning is not repeated on every change. */
  private warnedKindDuplicates = '';
  private tabsKey = '';
  private pendingConfig = false;
  private pendingTabs = false;
  private pendingViewOptions: Set<string> | 'all' | null = null;
  private carrierFlushScheduled = false;

  constructor() {
    super();
    const scheduler = getFrameScheduler();
    this.shared = createTraceStore({ schedule: scheduler.schedule });

    this.shadow = this.attachShadow({ mode: 'open' });
    this.shadow.adoptedStyleSheets = [styleSheet];

    const panelId = `l2t-view-${this.instance}`;
    this.surface = h('div', { class: styles.surface });
    this.message = h('div', { class: styles.message, role: 'status', hidden: true });
    this.live = h('div', { class: a11yStyles.visuallyHidden, role: 'status', 'aria-live': 'polite' });
    this.stage = h('div', { class: styles.stage, id: panelId, role: 'tabpanel' }, this.surface, this.message, this.tooltip.element, this.live);
    this.detail = new DetailPanel({
      onClose: () => {
        if (this.showingMapping) this.closeMapping();
        else this.shared.setSelection([], { origin: 'shell' });
      },
      onReturn: () => this.active?.view.focus?.(),
    });
    this.mappingButton = createMappingButton(() => (this.showingMapping ? this.closeMapping() : this.openMapping()));
    this.insightsButton = createInsightsButton(() => this.toggleInsights());
    this.tabs = createViewTabs((id) => { this.view = id; }, panelId);
    this.toolbarSlot = h('div', { class: styles.toolbarSlot });

    const kinds = KIND_TOKENS.map((token, kind) => ({ token, kind })).filter(({ kind }) => kind !== SpanKind.Unspecified);
    this.legend = createLegend(kinds.map(({ token, kind }) => ({ token, label: spanKindName(kind) || 'Unknown' })));
    this.legend.hidden = true;

    this.filters = new FilterController(
      {
        store: this.shared,
        config: () => this.config,
        fetchCallback: () => this.fetchCallbackValue,
        dispatch: (type, detail) => this.emit(type, detail),
        statusChanged: () => this.renderStatus(),
        // filtered data replaces the logs a mapping error left behind: they are not loaded again
        fetchStarted: () => {
          this.mappingRecovery = null;
          this.filterFetches++; // logs still waiting for the mapping code are not shown over it
        },
        mapping: this.mappingState,
        // the bar is a file of its own: it goes in front of the tabs when it arrives
        barReady: (bar) => this.tabs.element.before(bar.element),
      },
      filterBarLoader(this.shadow),
    );

    this.insightsController = new InsightsController<InsightsPanel>(
      {
        store: this.shared,
        config: () => this.config,
        analyzeCallback: () => this.analyzeCallbackValue,
        dispatch: (type, detail) => this.emit(type, detail),
        // the panel is a file of its own: it goes in front of the stage when it arrives
        panelReady: (panel) => {
          this.insightsPanel = panel;
          this.body.insertBefore(panel.element, this.stage);
          this.syncInsightsPanel();
        },
        panelGone: () => {
          this.insightsPanel = null;
          this.insightsOpen = false; // the next time the feature turns on, the panel starts closed
        },
        buttonChanged: (count, severity, visible) => {
          this.insightsButton.set(count, severity);
          this.insightsButtonShown = visible;
          this.syncInsightsPanel();
        },
        reveal: (id) => this.active?.view.reveal?.(id),
        focusView: () => this.active?.view.focus?.(),
        // the page is not told (it hears `insight-selected`), but a screen reader is: the user chose this in the panel
        selecting: (run) => {
          this.apiSelecting = true;
          try {
            run();
          } finally {
            this.apiSelecting = false;
          }
          const primary = this.shared.state.selection.primary;
          const name = primary === null ? undefined : this.shared.state.data.index.spans.get(primary)?.span.name;
          if (name !== undefined) this.live.textContent = `Selected ${name}`;
        },
        statusChanged: () => this.renderStatus(),
      },
      insightsLoader(this.shadow),
    );

    this.body = h('div', { class: styles.body }, this.stage, this.detail.element);
    this.shadow.append(h('div', { class: styles.root, part: 'root' }, this.tabs.element, this.toolbarSlot, this.body));

    this.shared.subscribe((change) => this.onStoreChange(change));
    // Choosing the span that is selected already changes nothing in the store, but it brings back its details.
    this.shared.onReselect(() => {
      if (this.showingMapping) this.closeMapping();
    });
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /** Show a pre-built OTel trace. */
  set traceData(data: TraceData) {
    this.loadToken++;
    this.mappingRecovery = null;
    this.accept(payloadToIndex(data, {}, this.mappingState));
  }

  /**
   * Transform raw logs with a config and show the result. Without a `config` (with `auto-mapping`) the
   * mapping is inferred around the fields the attributes set; without `auto-mapping` the status says
   * which attributes to set.
   */
  set logData(input: LogDataInput) {
    this.mappingRecovery = null;
    this.loadLogs(input);
  }

  /** Index the logs of `logData`; also how they are loaded again after a mapping error. */
  private loadLogs(input: LogDataInput): void {
    this.loadToken++;
    const merged = { ...this.config, ...input.config };
    // A complete config is used as given, unless `auto-mapping` still has roles to fill in. With
    // `auto-mapping` the fields the element sets (attributes, span-kind rules) count with it, as they
    // do for the inference; without it the config is the whole mapping, as on main.
    if (input.config !== undefined && isTransformReady(input.config) && !needsInference(merged)) {
      this.mappingState.clear();
      this.accept(indexLogs(input.logs, merged.autoMapping === true ? merged as TransformConfig : input.config));
      return;
    }
    // New logs may have another shape: infer again, around the attributes plus any partial config given.
    this.mappingState.invalidate();
    const api = mappingLoader.loaded() ?? undefined;
    if (api === undefined && needsMappingApi(input.logs, merged)) {
      // the mapping code is a separate file: load it, then start over (with what the page has set by then)
      this.loadMappingThen(input, merged);
      return;
    }
    try {
      this.accept(payloadToIndex(input.logs, merged, this.mappingState, api));
    } catch (error) {
      if (!(error instanceof MappingError)) throw error;
      this.failForMapping(input, error.message);
    }
  }

  /** The logs of `logData` lack a mapping: show why, and load them again when the page changes the mapping. */
  private failForMapping(input: LogDataInput, message: string): void {
    this.mappingRecovery = { token: this.loadToken, run: () => { if (!this.filters.hasExternal()) this.loadLogs(input); } };
    this.shared.setPhase('error', message);
  }

  /**
   * Show the loading state while the mapping code is on its way, then load the logs again, unless
   * another load or a filter fetch started meanwhile. A failed load is an error and the next load tries
   * again; without `auto-mapping` the message still lists the attributes to set (without suggested
   * fields), and setting them loads the logs, which then need no mapping code.
   */
  private loadMappingThen(input: LogDataInput, config: TraceVisualizerConfig): void {
    const token = this.loadToken;
    const fetches = this.filterFetches;
    const current = (): boolean => token === this.loadToken && fetches === this.filterFetches;
    this.shared.setPhase('loading');
    mappingLoader.load().then(
      () => {
        if (!current()) return;
        try {
          this.loadLogs(input);
        } catch (error) {
          // the setter would have thrown this to the page; from a promise it would be an unhandled rejection
          this.shared.setPhase('error', error instanceof Error ? error.message : 'Failed to load the logs');
        }
      },
      (error: unknown) => {
        if (!current()) return;
        this.mappingState.clear(); // nothing on screen comes from an inferred mapping any more
        if (config.autoMapping !== true) this.failForMapping(input, missingMappingFallback(config));
        else this.shared.setPhase('error', error instanceof Error ? error.message : 'Failed to load the log mapping code');
      },
    );
  }

  /** Start loading the mapping code of `auto-mapping` before logs need it. A failure shows when a load needs it. */
  private preloadMapping(): void {
    if (this.connected !== null && this.config.autoMapping === true) mappingLoader.load().catch(() => undefined);
  }

  /** Whether logs without a (complete) mapping get one inferred from their contents. Reflects the `auto-mapping` attribute. */
  get autoMapping(): boolean {
    return this.config.autoMapping === true;
  }

  /** Turn `auto-mapping` on or off (the attribute follows). */
  set autoMapping(value: boolean) {
    this.toggleAttribute('auto-mapping', value);
  }

  /**
   * The mapping inference applied to the logs on screen: the config, the choice and reason for each
   * field, the quality of a trial run and the warnings. `null` when the page set the whole mapping or
   * the data is not raw logs. The same value `mapping-applied` carries.
   */
  get mapping(): MappingResult | null {
    return this.mappingState.result;
  }

  /**
   * The configuration: attributes and `<trace-filter>` and `<span-kind-rule>` children, with what
   * was assigned to the property on top. Assigning merges field by field; a field set to
   * `undefined` falls back to its attribute. (Declared views come from `<trace-view>` children.)
   */
  get config(): TraceVisualizerConfig {
    return mergeConfig(readConfig(this), this.programmatic);
  }

  /** Merge programmatic configuration fields over attribute-derived defaults (`undefined` restores the attribute value). */
  set config(config: TraceVisualizerConfig) {
    for (const key of Object.keys(config) as Array<keyof TraceVisualizerConfig>) {
      if (config[key] === undefined) delete this.programmatic[key];
      else (this.programmatic as Record<string, unknown>)[key] = config[key];
    }
    // Turning auto-mapping off and on again through the property starts over, as the attribute does;
    // so does a new advisor, as the `mapping-advisor` attribute does.
    this.mappingSettingChanged();
    this.configChanged();
    if ('autoMapping' in config || TRANSFORM_KEYS.some((key) => key in config)) this.reloadAfterMappingError();
  }

  /** Supplies the data for external filters, instead of fetching `data-url` with query parameters. */
  get fetchCallback(): FetchCallback | null {
    return this.fetchCallbackValue;
  }

  /** Set or clear (`null`) the external-filter data fetch callback. */
  set fetchCallback(callback: FetchCallback | null) {
    this.fetchCallbackValue = callback;
  }

  /** The findings about the loaded trace; empty while `insights` is off or its code has not loaded. Follows `insights-changed`. */
  get insights(): readonly Insight[] {
    return this.insightsController.insights;
  }

  /** The last answer of the model for the loaded trace (a failure included, see `error`), or `null`. Follows `trace-analyzed`. */
  get aiAnalysis(): AiAnalysis | null {
    return this.insightsController.aiAnalysis;
  }

  /**
   * Ask the model about the loaded trace, as the "AI analysis" button does (one at a time: a running analysis is
   * returned). Resolves with the answer, a failure included (`error` says why), or `null` when nothing was asked:
   * `insights` is off, there is no model or no trace, or the analysis was cancelled or the trace replaced. Never rejects.
   */
  analyzeTrace(): Promise<AiAnalysis | null> {
    return this.insightsController.analyze();
  }

  /**
   * Select the spans of a finding (a rule finding's id such as `retry:inc-att-1-c`, or the model's `ai:2`) and bring the
   * main one into view in the active view. Fires `insight-selected`.
   *
   * @returns `false` when there is no such finding.
   */
  focusInsight(id: string): boolean {
    return this.insightsController.focusInsight(id);
  }

  /** The model for the insights analysis, a function that takes the request and an abort signal and resolves with the answer. Overrides `insights-advisor`; no attribute. */
  get analyzeCallback(): AnalyzeCallback | null {
    return this.analyzeCallbackValue;
  }

  /** Set or clear (`null`) the model. A new one counts as another model: a running analysis is aborted and its answer dropped. */
  set analyzeCallback(callback: AnalyzeCallback | null) {
    this.analyzeCallbackValue = callback;
    if (this.connected !== null) this.insightsController.configure();
  }

  /** The shared store: selection, collapse and filter state, and the loaded trace. Experimental. */
  get store(): TraceStore {
    return this.shared;
  }

  /** The ids of the selected spans. */
  get selection(): readonly SpanId[] {
    return [...this.shared.state.selection.ids];
  }

  /** The id of the view being shown. Setting it switches the view (and the `view` attribute follows). */
  get view(): string {
    return this.active?.definition.id ?? this.wantedView();
  }

  /** Switch the active view by id (falling back to the default view when unknown) and synchronize the `view` attribute. */
  set view(id: string) {
    if (this.getAttribute('view') !== id) this.setAttribute('view', id);
    else this.showView(this.wantedView());
  }

  /** Select a span and, by default, bring it into view. Does not fire `span-selected`. */
  selectSpan(id: SpanId, options: SelectSpanOptions = {}): void {
    if (!this.shared.state.data.index.spans.has(id)) return;
    this.apiSelecting = true;
    try {
      this.shared.expandAncestors(id, { origin: API_ORIGIN });
      this.shared.setSelection([id], { origin: API_ORIGIN, primary: id });
      // the rows change when ancestors expand: bring the view up to date before it looks for the span
      this.shared.flushSync();
      if (options.reveal !== false) this.active?.view.reveal?.(id);
    } finally {
      this.apiSelecting = false;
    }
  }

  /** Expand every span. */
  expandAll(): void {
    this.shared.expandAll();
    this.shared.flushSync();
  }

  /** Collapse every span that has children. */
  collapseAll(): void {
    this.shared.collapseAll();
    this.shared.flushSync();
  }

  /** Show a stretch of time (ms after the start of the trace), or the whole trace with `null`. */
  setTimeWindow(window: TimeWindow | null): void {
    this.shared.setWindow(window);
    this.shared.flushSync();
  }

  /** Fetch a JSON file of OTel trace data and show it. Errors are shown in the view, not thrown. */
  async loadTraceData(url: string): Promise<void> {
    await this.loadFrom(url, undefined);
  }

  /** Fetch a JSON array of raw logs, transform it and show the result. Errors are shown in the view. */
  async loadAndTransform(url: string, config: TransformConfig): Promise<void> {
    await this.loadFrom(url, config);
  }

  /**
   * Parts of the active waterfall for tests and the performance harness; not a public API.
   * @internal
   */
  get internals(): { readonly controller: WaterfallController | null; readonly store: TraceStore; readonly painter: WaterfallPainter | null; readonly plot: HTMLElement | null } {
    const view = this.active?.view;
    const inner = view instanceof WaterfallView ? view.internals : null;
    return { controller: inner?.controller ?? null, store: this.shared, painter: inner?.painter ?? null, plot: inner?.plot ?? null };
  }

  /**
   * What the recent frames cost and how much the painter drew, for the performance harness.
   * @internal
   */
  frameStats(): { readonly frames: ReturnType<ReturnType<typeof getFrameScheduler>['stats']>; readonly painter: PainterStats | null } {
    const view = this.active?.view;
    return { frames: getFrameScheduler().stats(), painter: view instanceof WaterfallView ? view.painterStats : null };
  }

  /** Read the theme tokens again and repaint: after the host changed a `--l2t-*` property from script. */
  refreshTheme(): void {
    this.active?.view.themeChanged();
  }

  /**
   * Called by `<trace-filter>` and `<span-kind-rule>` children when their attributes or presence change.
   * @internal
   */
  _rerender(): void {
    if (this.connected === null) return;
    this.pendingConfig = true;
    this.scheduleCarrierFlush();
  }

  /**
   * Called by `<trace-view>` children when their attributes or presence change.
   * @internal
   */
  _viewsChanged(tabsAffected: boolean, viewType?: string | null): void {
    if (this.connected === null) return;
    if (!tabsAffected && viewType === null) return;
    if (tabsAffected) this.pendingTabs = true;
    if (viewType === undefined) {
      this.pendingViewOptions = 'all';
    } else if (viewType !== null && this.pendingViewOptions !== 'all') {
      this.pendingViewOptions ??= new Set();
      this.pendingViewOptions.add(viewType);
    }
    this.scheduleCarrierFlush();
  }

  private scheduleCarrierFlush(): void {
    if (this.carrierFlushScheduled) return;
    this.carrierFlushScheduled = true;
    queueMicrotask(() => this.flushCarrierChanges());
  }

  private flushCarrierChanges(): void {
    this.carrierFlushScheduled = false;
    const runConfig = this.pendingConfig;
    const runTabs = this.pendingTabs;
    const viewOpts = this.pendingViewOptions;
    this.pendingConfig = false;
    this.pendingTabs = false;
    this.pendingViewOptions = null;
    if (this.connected === null) return;

    const previousActive = this.active;
    if (runTabs) this.syncTabs();
    if (runConfig) {
      this.configChanged();
    } else if (viewOpts !== null && this.active !== null && this.active === previousActive) {
      if (viewOpts === 'all' || viewOpts.has(this.active.definition.id)) {
        this.active.view.optionsChanged();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /** Custom Element lifecycle hook invoked when `<trace-visualizer>` connects to a document. */
  connectedCallback(): void {
    this.mount();
    this.configChanged();
    this.preloadMapping();
    const { dataUrl } = this.config;
    if (dataUrl !== undefined && !this.filters.hasExternal() && this.shared.state.data.index.size === 0 && this.shared.state.data.phase !== 'loading') {
      void this.loadConfigured();
    }
  }

  /** Custom Element lifecycle hook invoked when `<trace-visualizer>` disconnects from a document. */
  disconnectedCallback(): void {
    // A removed element has no use for a model's answer, so the question is cancelled. A move (append
    // elsewhere, reorder) disconnects and reconnects in the same task, so wait a microtask and keep the
    // question when the element is back.
    queueMicrotask(() => {
      if (this.isConnected) return;
      this.mappingState.cancel();
      this.insightsController.dispose(); // the insights analysis too: its answer belongs to a trace that is no longer shown
    });
    this.unmount();
  }

  /** Custom Element lifecycle hook invoked when an observed HTML attribute changes. */
  attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void {
    if (oldValue === newValue) return;
    // another source of logs, or inference switched on or off: the next load maps the logs again
    if (name === 'auto-mapping' || name === 'mapping-advisor') this.mappingSettingChanged();
    else if (name === 'data-url') {
      this.mappingState.invalidate();
      this.mappingRecovery = null; // another dataset: what failed before is no longer the thing to load again
    }
    if (this.connected === null) return;
    switch (name) {
      case 'theme':
        this.refreshTheme();
        break;
      case 'wheel-zoom':
        this.active?.view.optionsChanged();
        break;
      case 'view':
        this.showView(this.wantedView());
        break;
      case 'data-url':
        this.configChanged();
        if (newValue !== null && !this.filters.hasExternal()) void this.loadConfigured();
        break;
      default:
        this.configChanged();
        if (MAPPING_ATTRIBUTES.has(name)) this.reloadAfterMappingError();
        break;
    }
  }

  /**
   * An attribute or the `config` property may have changed `auto-mapping` or `mapping-advisor`. Only a
   * change of what is in effect counts (the property wins over the attribute, and an advisor counts only
   * with `auto-mapping`), whichever of the two said it: so setting the value that already applies does
   * not start over, and a new advisor is not lost behind a change of `auto-mapping`.
   */
  private mappingSettingChanged(): void {
    const config = this.config;
    const auto = config.autoMapping === true;
    const advisor = auto ? config.mappingAdvisor?.trim() ?? '' : '';
    const before = this.mappingSetting;
    this.mappingSetting = { auto, advisor };
    if (auto !== before.auto) this.autoMappingChanged();
    if (auto && advisor !== before.advisor) this.advisorChanged();
  }

  /**
   * `auto-mapping` changed. Turned off: nothing on screen is attributable to an inferred mapping any
   * more, so `mapping` and the button go. Turned on: the next load infers.
   */
  private autoMappingChanged(): void {
    if (this.config.autoMapping === true) {
      this.mappingState.invalidate();
      this.preloadMapping();
    } else {
      this.mappingState.clear();
    }
  }

  /**
   * `mapping-advisor` changed while `auto-mapping` is on: a mapping inferred for the logs on screen is put
   * to the new advisor; in any other state the next load asks it. The question waits for a microtask and
   * is dropped when a load starts meanwhile (a page that sets the advisor and then new logs), so the
   * advisor is not asked about logs that are being replaced. With the advisor removed, the heuristic
   * mapping comes back at once (the logs are indexed again when the model had changed it).
   */
  private advisorChanged(): void {
    const advisor = this.config.mappingAdvisor?.trim() ?? '';
    if (this.connected === null || this.config.autoMapping !== true) {
      this.mappingState.invalidate();
      return;
    }
    if (advisor === '') {
      this.mappingState.restoreHeuristic();
      return;
    }
    const token = this.loadToken;
    queueMicrotask(() => {
      if (token === this.loadToken && this.connected !== null && this.config.autoMapping === true) this.mappingState.reconsult();
    });
  }

  /**
   * The logs (`data-url` or `logData`) failed for want of a mapping and the page has now changed the
   * mapping (an attribute, `auto-mapping`, the `config` property): load them again, as the error
   * message told the author to. Attributes set together cost one load (it waits for a microtask).
   * Without `auto-mapping` the reload stays armed until all 7 roles are set or something else is loaded
   * (a filter fetch included): the message lists several attributes, which may arrive over several
   * ticks, and each one takes effect. With it the
   * logs are inferred around what is set and later changes apply to the next load, as for any logs
   * on screen. Does nothing in any other state, so ordinary changes cost no fetch.
   */
  private reloadAfterMappingError(): void {
    const armed = this.mappingRecovery;
    if (this.connected === null || armed === null || armed.token !== this.loadToken || this.recoveryScheduled) return;
    this.recoveryScheduled = true;
    queueMicrotask(() => {
      this.recoveryScheduled = false;
      const recovery = this.mappingRecovery;
      if (this.connected === null || recovery === null || recovery.token !== this.loadToken) return;
      recovery.run();
      // Without auto-mapping the reload stays armed while the message's roles are still arriving.
      if (this.config.autoMapping !== true && !allRolesSet(this.config)) recovery.token = this.loadToken;
      else if (this.mappingRecovery === recovery) this.mappingRecovery = null;
    });
  }

  private mount(): void {
    if (this.connected !== null) return;
    const cleanups: Array<() => void> = [];

    const query = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
    if (query !== undefined) {
      const onScheme = (): void => this.refreshTheme();
      query.addEventListener('change', onScheme);
      cleanups.push(() => query.removeEventListener('change', onScheme));
    }

    // Enter or Space on a selected span moves the focus to its details, Ctrl/Cmd+F to the filter bar, and
    // Escape in a text filter back to the view; the page's own find still works when there is no bar
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.altKey) return;
      const target = event.target;
      const editing = target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLButtonElement;
      if ((event.key === 'Enter' || event.key === ' ') && !event.ctrlKey && !event.metaKey && !event.shiftKey && !editing && this.stage.contains(target as Node)
        && this.shared.state.selection.primary !== null) {
        // activating the selected span again brings back its details in place of the mapping
        if (this.showingMapping) this.closeMapping();
        if (this.detail.focus()) event.preventDefault();
      } else if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'f') {
        if (this.filters.bar?.focusFirst()) event.preventDefault();
      } else if (event.key === 'Escape' && target instanceof HTMLInputElement && target.type === 'text' && this.filters.bar?.element.contains(target)) {
        event.preventDefault();
        this.active?.view.focus?.();
      }
    };
    this.shadow.addEventListener('keydown', onKey as EventListener);
    cleanups.push(() => this.shadow.removeEventListener('keydown', onKey as EventListener));

    this.connected = { cleanups };
    this.syncTabs();
    this.renderStatus();
    this.renderSelection();
  }

  private unmount(): void {
    const connected = this.connected;
    if (connected === null) return;
    this.connected = null;
    this.pendingConfig = false;
    this.pendingTabs = false;
    this.pendingViewOptions = null;
    for (const cleanup of connected.cleanups) cleanup();
    this.leaveView();
    this.leftForLoading = null;
    this.loading = null;
    this.prefetcher.cancel();
    this.filters.dispose();
    this.tooltip.hide();
  }

  // ---------------------------------------------------------------------------
  // Views
  // ---------------------------------------------------------------------------

  /** The declared tabs and initial view, resolved against the registered views. */
  private resolvedViews(): { tabs: ViewTab[]; initial: string } {
    return resolveViews(readViews(this), listViews());
  }

  /** The view to show: `view` when it names a declared tab, else the initial view. */
  private wantedView(resolved = this.resolvedViews()): string {
    const asked = this.getAttribute('view');
    return asked !== null && resolved.tabs.some((tab) => tab.id === asked) ? asked : resolved.initial;
  }

  /** Draw the tabs when the tab list changed, and show the view that is wanted. */
  private syncTabs(): void {
    const resolved = this.resolvedViews();
    const asked = this.getAttribute('view');
    const wanted = this.wantedView(resolved);
    const staleViewAttr = asked !== null && wanted !== asked;
    const key = resolved.tabs.map((tab) => `${tab.id}\u0000${tab.label}`).join('\u0001');
    if (key !== this.tabsKey) {
      this.tabsKey = key;
      this.tabs.set(resolved.tabs, wanted);
    }
    const activeWasAsked = (this.active?.definition.id ?? this.loading?.id) === asked;
    this.showView(wanted);
    if (this.active !== null) this.prefetchViews();
    if (activeWasAsked && staleViewAttr) {
      if (wanted) this.setAttribute('view', wanted);
      else this.removeAttribute('view');
    }
  }

  /** The first `<trace-view>` child matching `id`, if any. */
  private viewCarrier(id: string): Element | null {
    for (let i = 0; i < this.children.length; i++) {
      const child = this.children[i];
      if (child.localName === 'trace-view' && child.getAttribute('type')?.trim() === id) return child;
    }
    return null;
  }

  /** The configuration as a particular view sees it; each view reads the options it knows. */
  private viewOptions(id: string): ViewOptions {
    const own = this.viewCarrier(id);
    return {
      config: { ...this.config },
      attribute: (name) => this.getAttribute(name),
      viewAttribute: (name) => (own === null || RESERVED_VIEW_ATTRIBUTES.has(name) ? null : own.getAttribute(name)),
    };
  }

  private viewContext(definition: ViewDefinition): ViewContext {
    return {
      origin: `${definition.id}-${this.instance}`,
      store: this.shared,
      options: () => this.viewOptions(definition.id),
      hover: (hit) => this.showHover(hit),
      refreshCommands: () => this.toolbar?.refresh(),
    };
  }

  /** Unmount the active view, keeping what it needs to come back as it was. */
  private leaveView(): void {
    const active = this.active;
    if (active === null) return;
    this.active = null;
    this.viewStates.set(active.definition.id, active.view.getState());
    this.selectionWhenHidden.set(active.definition.id, this.shared.state.selection.primary);
    active.view.unmount();
    this.surface.replaceChildren();
    this.tooltip.hide();
    this.toolbar = null;
    this.toolbarSlot.replaceChildren();
  }

  /** Show a view: the same one again does nothing, another one replaces the active view. */
  private showView(id: string): void {
    if (this.connected === null) return;
    const definition = getView(id);
    if (definition === undefined || this.active?.definition.id === id) return;
    this.filters.retryBar(); // a bar that failed to load gets another try when the page moves to another view
    if (!isViewReady(definition)) {
      this.loadViewThenShow(definition);
      return;
    }

    const previous = this.active?.definition.id ?? this.leftForLoading ?? undefined;
    this.leftForLoading = null;
    this.loading = null;
    this.leaveView();
    this.surface.replaceChildren(); // a notice may be there, for a view that was still loading

    const view = definition.create();
    this.active = { definition, view };
    view.mount(this.surface, this.viewContext(definition));
    this.toolbar = createToolbar(view.commands(), [this.legend, this.mappingButton.element, this.insightsButton.element]);
    this.toolbarSlot.replaceChildren(this.toolbar.element);
    this.tabs.setActive(id);
    this.syncLegend();

    const saved = this.viewStates.get(id);
    if (saved !== undefined && saved !== null) view.setState(saved);
    // a span selected while this view was away is brought into view; otherwise the view stays where it was left
    const primary = this.shared.state.selection.primary;
    if (primary !== null && this.selectionWhenHidden.has(id) && this.selectionWhenHidden.get(id) !== primary) view.reveal?.(primary);

    this.renderStatus();
    if (previous !== undefined && previous !== id) this.emit('view-changed', { view: id, previous });
    this.prefetchViews();
  }

  /**
   * Make the surface say that a view is on its way (its tab is active, the previous view is gone), and show
   * it when it has arrived, unless the page asked for another view meanwhile (a faster click wins). A view
   * that cannot be loaded leaves the error in the surface; asking for it again tries again.
   */
  private loadViewThenShow(definition: ViewDefinition): void {
    const id = definition.id;
    this.leftForLoading = this.active?.definition.id ?? this.leftForLoading;
    this.leaveView();
    this.loading = definition;
    // a span selected while the code is on its way is brought into view when the view arrives
    if (!this.selectionWhenHidden.has(id)) this.selectionWhenHidden.set(id, this.shared.state.selection.primary);
    this.surface.replaceChildren(createViewNotice({ kind: 'loading', text: 'Loading view…' }));
    // the toolbar row keeps its place (legend and Mapping button; the view's own buttons come with it)
    this.toolbar = createToolbar([], [this.legend, this.mappingButton.element, this.insightsButton.element]);
    this.toolbarSlot.replaceChildren(this.toolbar.element);
    this.tabs.setActive(id);
    this.syncLegend();
    const wanted = (): boolean => this.connected !== null && this.wantedView() === id;
    ensureViewReady(definition).then(
      () => {
        if (wanted()) this.showView(id);
      },
      (error: unknown) => {
        if (wanted() && this.active === null) this.surface.replaceChildren(createViewNotice({ kind: 'error', text: error instanceof Error ? error.message : `Could not load the ${definition.label} view` }));
      },
    );
  }

  /** Fetch the code of the other declared views when the browser is idle, so their tabs open at once. */
  private prefetchViews(): void {
    const views = this.resolvedViews().tabs.map((tab) => getView(tab.id));
    this.prefetcher.prefetch(views.filter((view): view is ViewDefinition => view !== undefined));
  }

  /** The legend shows when the configuration asks for it and the active view has colours to explain. */
  private syncLegend(): void {
    this.legend.hidden = !(this.config.showLegend === true && (this.active?.definition ?? this.loading)?.capabilities.legend === true);
  }

  private showHover(hit: ViewHit | null): void {
    const model = hit?.info() ?? null;
    if (hit === null || model === null) {
      this.tooltip.hide();
      return;
    }
    this.tooltip.show(hit.key, model, hit.anchor, hit.bounds);
  }

  // ---------------------------------------------------------------------------
  // Configuration
  // ---------------------------------------------------------------------------

  /** Apply the configuration to everything it touches. */
  private configChanged(): void {
    if (this.connected === null) return;
    const config = this.config;
    this.syncLegend();
    if (config.fullWidth !== undefined) this.classList.toggle('full-width', config.fullWidth);
    this.detail.setWidth(config.detailPanelWidth);
    this.applyHeight(config.height);
    this.applyKindColors();
    this.active?.view.optionsChanged();
    this.filters.configure();
    this.insightsController.configure();
  }

  private applyHeight(height: number | undefined): void {
    if (height === this.appliedHeight) return;
    this.appliedHeight = height;
    this.style.height = height !== undefined && height > 0 ? `${height}px` : '';
  }

  /**
   * Span-kind colours (the `color` of `<span-kind-rule>` children) become custom properties on the host,
   * which the theme tokens inherit. A kind coloured twice keeps its first colour, with a warning.
   */
  private applyKindColors(): void {
    const { overrides, duplicates } = readKindColors(this);
    const warning = duplicates.join(', ');
    if (warning !== '' && warning !== this.warnedKindDuplicates) {
      console.warn(`<span-kind-rule>: more than one color for span kind ${warning}; the first one is used.`);
    }
    this.warnedKindDuplicates = warning;
    const next = new Map<string, string>();
    for (const [token, color] of overrides) next.set(cssVariableName(vars.color[token]), color);
    const unchanged = next.size === this.appliedKindVars.size
      && [...next].every(([name, color]) => this.appliedKindVars.get(name) === color);
    if (unchanged) return;
    for (const name of this.appliedKindVars.keys()) if (!next.has(name)) this.style.removeProperty(name);
    for (const [name, color] of next) if (this.appliedKindVars.get(name) !== color) this.style.setProperty(name, color);
    this.appliedKindVars = next;
    this.refreshTheme();
  }

  // ---------------------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------------------

  /** Put an index into the store and tell the page. */
  private accept(index: SpanIndex): void {
    this.shared.setData(index);
    this.shared.flushSync();
    this.emit('trace-loaded', { spans: index.size, roots: index.roots.length, traceId: index.traceId });
  }

  /** Load `data-url` as logs or as trace data, whichever the transform attributes say. */
  private async loadConfigured(): Promise<void> {
    const config = this.config;
    if (config.dataUrl === undefined) return;
    await this.loadFrom(config.dataUrl, isTransformReady(config) ? (config as TransformConfig) : undefined, true);
  }

  private async loadFrom(url: string, transform: TransformConfig | undefined, fromDataUrl = false): Promise<void> {
    const token = ++this.loadToken;
    if (!fromDataUrl) this.mappingRecovery = null;
    // Another URL can bring logs of another shape, so an inferred mapping is worked out again; only
    // reloads through filters and `fetchCallback` reuse it.
    this.mappingState.invalidate();
    this.shared.setPhase('loading');
    try {
      const payload = await fetchJson<TraceData | LogEntry[]>(url);
      if (token === this.loadToken) {
        // logs that need inference wait for the mapping code (still the loading phase); a newer load drops the answer
        const index = await indexPayload(payload, () => this.loadConfig(payload, transform), this.mappingState, mappingLoader, () => token === this.loadToken);
        if (index !== null && token === this.loadToken) this.accept(index);
      }
    } catch (error) {
      if (token === this.loadToken) {
        // Nothing on screen comes from the previous dataset's mapping any more: no stale button, panel or `mapping`.
        this.mappingState.clear();
        // Without `auto-mapping` the mapping code only adds suggested fields to the message: when it could
        // not be loaded, the message lists the attributes to set, as for a mapping error.
        const unmapped = error instanceof MappingCodeError && this.config.autoMapping !== true;
        if (fromDataUrl && (error instanceof MappingError || unmapped)) this.mappingRecovery = { token, run: () => { if (!this.filters.hasExternal()) void this.loadConfigured(); } };
        const message = unmapped ? missingMappingFallback(this.config) : error instanceof Error ? error.message : 'Failed to load trace data';
        this.shared.setPhase('error', message);
      }
    }
  }

  /**
   * The configuration to index a payload with. A complete `transform` is used as given (with `auto-mapping`
   * the roles it leaves out are still inferred). Raw logs without one are mapped from the element's
   * configuration (inference with `auto-mapping`, else the message that lists the attributes to set),
   * with whatever fields `transform` has on top. Anything else is trace data.
   */
  private loadConfig(payload: TraceData | LogEntry[], transform: TransformConfig | undefined): TraceVisualizerConfig {
    const merged = Array.isArray(payload) ? { ...this.config, ...transform } : (transform ?? {});
    if (transform !== undefined && isTransformReady(transform) && !(Array.isArray(payload) && needsInference(merged))) {
      // with `auto-mapping` the element's own fields (attributes, span-kind rules) count with the transform
      return Array.isArray(payload) && this.config.autoMapping === true ? merged : transform;
    }
    return merged;
  }

  // ---------------------------------------------------------------------------
  // Mapping
  // ---------------------------------------------------------------------------

  /** The applied mapping changed: the button, the panel if it is open, and the page. */
  private mappingChanged(result: MappingResult | null, change: MappingChange): void {
    const inferred = result !== null && wasInferred(result);
    this.mappingButton.set(inferred ? result : null);
    if (inferred) this.mappingVersion++;
    if (this.showingMapping) {
      if (inferred) this.renderMapping(result);
      else this.closeMapping();
    }
    // a model that only added reasons or a warning is not news for the page: the config is the same
    if (inferred && change === 'applied') {
      this.emit('mapping-applied', { config: result.config, choices: result.choices, warnings: result.warnings, source: mappingSource(result) });
    }
  }

  /** Show the mapping in the detail panel, in place of the selected span. */
  private openMapping(): void {
    if (this.mappingState.result === null) return;
    this.showingMapping = true;
    this.mappingButton.setExpanded(true);
    this.renderMapping(this.mappingState.result);
    this.detail.focus();
  }

  /** Go back to the details of the selected span, or hide the panel when nothing is selected. */
  private closeMapping(): void {
    this.showingMapping = false;
    this.mappingButton.setExpanded(false);
    this.renderSelection();
  }

  private renderMapping(result: MappingResult): void {
    // the description is in the mapping file, which inferred this result, so it is loaded already
    const api = this.mappingState.api ?? mappingLoader.loaded();
    if (api === null) return;
    const actions = result.config === null ? [] : [createCopyAttributes(api.copyableMapping(result))];
    this.detail.show(`mapping:${this.mappingVersion}`, api.describeMapping(result), { label: 'Mapping', actions });
  }

  // ---------------------------------------------------------------------------
  // Insights
  // ---------------------------------------------------------------------------

  /** The Insights button: show the panel, or hide it. Showing it puts the keyboard focus in it. */
  private toggleInsights(): void {
    this.insightsOpen = !this.insightsOpen;
    this.syncInsightsPanel();
    if (this.insightsOpen) this.insightsController.focusPanel();
  }

  /** The panel and the button show what the controller says: the button when there is a trace to talk about, the panel when it is also open. */
  private syncInsightsPanel(): void {
    const shown = this.insightsButtonShown && this.insightsOpen;
    this.insightsButton.setVisible(this.insightsButtonShown);
    this.insightsButton.setExpanded(shown);
    if (this.insightsPanel !== null) this.insightsPanel.element.hidden = !shown;
  }

  private emit(type: string, detail: unknown): void {
    this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
  }

  // ---------------------------------------------------------------------------
  // Store
  // ---------------------------------------------------------------------------

  private onStoreChange(change: ChangeSet): void {
    this.active?.view.update(change);
    if (touches(change, Slice.Data)) this.filters.refresh();
    this.insightsController.storeChanged(change);
    if (touches(change, Slice.Data | Slice.Filter | Slice.Collapse)) {
      this.renderStatus();
      if (touches(change, Slice.Filter)) this.announceMatches();
    }
    if (touches(change, Slice.Selection)) {
      // selecting a span replaces the mapping panel; the Mapping button brings it back
      this.showingMapping = false;
      this.mappingButton.setExpanded(false);
      this.renderSelection();
      if (change.origin !== API_ORIGIN && !this.apiSelecting) this.announceSelection();
    } else if (touches(change, Slice.Data) && !this.showingMapping) {
      // The selection survived a new index (span ids are deterministic) but the span may read differently
      // now, e.g. a refined mapping gave it a kind: show it again.
      this.renderSelection();
    }
  }

  private announceSelection(): void {
    const { selection, data } = this.shared.state;
    const primary = selection.primary;
    if (primary === null) return;
    const indexed = data.index.spans.get(primary);
    if (indexed === undefined) return;
    this.live.textContent = `Selected ${indexed.span.name}`;
    this.emit('span-selected', { span: indexed.span, spanId: primary, spanIds: [...selection.ids], view: this.view });
  }

  private announceMatches(): void {
    const { matched, data } = this.shared.state;
    this.live.textContent = matched === null ? '' : `${matched.size} of ${data.index.size} spans match`;
  }

  // ---------------------------------------------------------------------------
  // Rendering of the parts around the view
  // ---------------------------------------------------------------------------

  /** What the status message says now. */
  private status(): Status | null {
    const { data, matched } = this.shared.state;
    if (this.filters.fetching) return { kind: 'loading', text: 'Loading traces...', spinner: true };
    // a required filter can only be filled in with its bar: say that the bar is missing, before asking to fill it in.
    // Otherwise the data stays visible and the bar's notice says it (see syncBarNotice)
    if (this.filters.barError !== null && this.filters.model.requiredUnfilled()) return { kind: 'error', text: this.filters.barError };
    if (this.filters.model.requiredUnfilled()) return { kind: 'required', text: 'Fill in required fields to load traces' };
    if (data.phase === 'loading') return { kind: 'loading', text: 'Loading trace data...', spinner: true };
    if (data.phase === 'error') {
      // the lines after the first (the attributes to set for logs without a mapping) are shown as code
      const [first, ...rest] = (data.error ?? 'Failed to load trace data').split('\n');
      return { kind: 'error', text: `Error: ${first}`, ...(rest.length > 0 && { detail: rest.join('\n') }) };
    }
    if (data.index.size === 0) return { kind: 'empty', text: 'No trace data loaded. Set the data-url attribute or use the traceData property.' };
    if (matched !== null && matched.size === 0) return { kind: 'no-match', text: 'No spans match current filters' };
    return null;
  }

  /** A line where the filter bar would be while its code is missing; the data and the local filters keep working. */
  private syncBarNotice(): void {
    const error = this.filters.barError;
    if (error === null) {
      this.barNotice?.remove();
      this.barNotice = null;
      return;
    }
    if (this.barNotice === null) {
      this.barNotice = h('div', { class: styles.barNotice, role: 'alert' });
      this.tabs.element.before(this.barNotice);
    }
    if (this.barNotice.textContent !== error) this.barNotice.textContent = error;
  }

  /** A line in front of the tabs while the insights code could not be loaded; the data and the views keep working. */
  private syncInsightsNotice(): void {
    const error = this.insightsController.loadError;
    if (error === null) {
      this.insightsNotice?.remove();
      this.insightsNotice = null;
      return;
    }
    if (this.insightsNotice === null) {
      this.insightsNotice = h('div', { class: styles.barNotice, role: 'alert', 'data-notice': 'insights' });
      this.tabs.element.before(this.insightsNotice);
    }
    if (this.insightsNotice.textContent !== error) this.insightsNotice.textContent = error;
  }

  private renderStatus(): void {
    this.syncBarNotice();
    this.syncInsightsNotice();
    const status = this.status();
    const key = status === null ? '' : `${status.kind}|${status.text}|${status.detail ?? ''}`;
    if (key === this.statusKey) return;
    this.statusKey = key;

    this.message.hidden = status === null;
    this.message.classList.toggle(styles.messageError, status?.kind === 'error');
    this.message.replaceChildren(...(status === null ? [] : [h('div', { class: styles.messageBody }, status.spinner === true && h('span', { class: shellStyles.spinner }), status.text, status.detail !== undefined && h('pre', { class: styles.messageDetail }, status.detail))]));
  }

  private renderSelection(): void {
    const { selection, data } = this.shared.state;
    const primary = selection.primary;
    this.detail.show(primary === null ? null : `${data.generation}:${primary}`, primary === null ? null : describeSpan(data.index, primary, 'full'));
  }
}

if (!customElements.get('trace-visualizer')) customElements.define('trace-visualizer', TraceVisualizerElement);
