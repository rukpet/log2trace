/**
 * Insights controller: joins the findings about the loaded trace, the AI analysis, the panel and the store.
 *
 * - With `insights` set it loads the panel's file (`log2trace-insights.js`, see `shell/insights/chunk.ts`),
 *   computes the findings with the detectors in it, and recomputes them whenever new data arrives.
 * - The AI analysis is asked for only by a call to {@link InsightsController.analyze} (the panel's button, or
 *   the page). It belongs to the trace that was on screen when it was asked for: new data, another model,
 *   `insights` removed or the element removed aborts it and drops the answer.
 * - Choosing a finding selects its spans in the store and has the active view bring them into view.
 *
 * It draws nothing itself: the panel is a file of its own, and the host (the element) puts it in the page.
 * It is tested in Node with a fake panel and a fake advisor.
 */

import { API_ORIGIN, Slice, touches, type ChangeSet, type SpanId } from '../core/index.ts';
import type { AiAnalysis, AiFinding, Insight, InsightDetector } from '../core/insights/index.ts';
import type { SpanIndex } from '../core/span-index.ts';
import { highestSeverity } from '../shell/insights-model.ts';
import type { AiPhase, InsightsPanelState } from '../shell/insights/model.ts';
import type { AnalyzeCallback, InsightsApi, InsightsHost, InsightsPanelLike } from './insights-host.ts';
import { advisorOf, advisorSettingOf, DETECTOR_NAMES, detectorsOf, failedAnalysis, MAX_EXPANDED } from './insights-settings.ts';

export type { AnalyzeCallback, InsightsApi, InsightsHost, InsightsPanelLike } from './insights-host.ts';
export { DETECTOR_NAMES } from './insights-settings.ts';

/** A running analysis. */
interface Run {
  readonly promise: Promise<AiAnalysis | null>;
  readonly abort: AbortController;
}

/** The controller of one element's insights. */
export class InsightsController<P extends InsightsPanelLike = InsightsPanelLike> {
  private readonly host: InsightsHost<P>;
  private readonly loadApi: () => Promise<InsightsApi<P>>;
  private api: InsightsApi<P> | null = null;
  private panel: P | null = null;
  private findings: readonly Insight[] = [];
  private result: AiAnalysis | null = null;
  private run: Run | null = null;
  private failure: string | null = null;
  /** The code is being loaded; settles (never rejects) when the try is over. */
  private loading: Promise<void> | null = null;
  /** Counts shutdowns: code that arrives after one is not wanted any more. */
  private epoch = 0;
  /** Whether {@link configure} found the feature on and nothing has shut it down since: a data change before that, or after, is none of its business. */
  private started = false;
  /** The index the findings were computed for, and the detectors they were computed with. */
  private computedFor: SpanIndex | null = null;
  private computedWith = '';
  /** The `generation` of the data the result and the run belong to. */
  private generation = -1;
  /** The model in effect when it was last looked at: the callback, or else the attribute's text. */
  private advisorKey: AnalyzeCallback | string | null = null;
  /** The finding whose spans the controller selected, while that selection stands. */
  private focused: string | null = null;
  /** Whether the controller is making a selection itself (the change it causes is not the user's). */
  private selectingNow = false;
  /** The unknown detector names last warned about, so a list is warned about once. */
  private warnedAbout = '';

  /**
   * @param host - The element.
   * @param loadApi - Loads the panel's file and gives what the controller takes from it. Called when `insights` is set; a
   *   rejection is shown as {@link loadError} and tried again at the next data change or when the attribute is set again.
   */
  constructor(host: InsightsHost<P>, loadApi: () => Promise<InsightsApi<P>>) {
    this.host = host;
    this.loadApi = loadApi;
  }

  /** The findings of the loaded trace; empty while the feature is off or the code has not arrived. */
  get insights(): readonly Insight[] {
    return this.findings;
  }

  /** The last answer of the model (a failure included) for the trace on screen, or `null`. */
  get aiAnalysis(): AiAnalysis | null {
    return this.result;
  }

  /** Where the AI analysis stands. */
  get aiPhase(): AiPhase {
    if (this.advisorSetting() === null) return 'none';
    if (this.run !== null) return 'running';
    if (this.result === null) return 'idle';
    return this.result.error === undefined ? 'done' : 'failed';
  }

  /** Why the panel's code could not be loaded, until a later try succeeds; `null` when it loaded or is not wanted. */
  get loadError(): string | null {
    return this.failure;
  }

  /** The finding that is selected through the panel, if any. */
  get current(): string | null {
    return this.focused;
  }

  /** `insights` or the model changed (an attribute, the `config` property, `analyzeCallback`): take the new settings. Also what starts the controller. */
  configure(): void {
    if (!this.enabled()) {
      if (this.started) this.shutdown(); // a page that never set `insights` costs nothing here
      return;
    }
    this.started = true;
    this.syncAdvisor();
    if (this.api === null) {
      this.requestApi();
      return;
    }
    this.ensurePanel();
    if (this.computedFor !== this.host.store.state.data.index || this.computedWith !== this.detectorKey()) this.compute();
    else this.updatePanel();
  }

  /** The store changed: new data recomputes the findings and drops the answer, a selection by someone else clears the mark. */
  storeChanged(change: ChangeSet): void {
    if (touches(change, Slice.Data)) this.dataChanged();
    if (touches(change, Slice.Selection) && !this.selectingNow && this.focused !== null) {
      this.focused = null;
      this.updatePanel();
    }
  }

  /**
   * Ask the model about the trace on screen, like pressing the button. Starts nothing while an analysis is
   * running (the running one is returned), and nothing without a model or a trace.
   *
   * @returns The answer, a failure included (`error` says why), or `null` when nothing was asked: the feature
   *   is off, there is no model or no trace, or the analysis was cancelled or outdated before it finished. Never rejects.
   */
  analyze(): Promise<AiAnalysis | null> {
    return this.run?.promise ?? this.begin();
  }

  /** Start an analysis: wait for the code if it is on its way, then ask the model. */
  private async begin(): Promise<AiAnalysis | null> {
    if (!this.started || !this.enabled()) return null;
    if (this.api === null) {
      this.requestApi();
      await this.loading;
      const started = this.running();
      if (started !== null) return started.promise;
    }
    const api = this.api;
    const advisor = this.advisor();
    const { index, generation } = this.host.store.state.data;
    if (api === null || advisor === null || index.size === 0 || !this.started || !this.enabled()) return null;

    const abort = new AbortController();
    const run: Run = {
      abort,
      // `analyzeTrace` never rejects; a chunk of another build or a fake might, and the run must end all the same
      promise: api.analyzeTrace(index, this.findings, advisor, { signal: abort.signal }).then(
        (analysis) => this.finish(run, analysis, generation),
        (error: unknown) => this.finish(run, failedAnalysis(error), generation),
      ),
    };
    this.run = run;
    this.updatePanel();
    return run.promise;
  }

  /** The analysis that is running now; a method so that the type checker does not keep what it knew before an await. */
  private running(): Run | null {
    return this.run;
  }

  /** Stop the analysis that is running, if any; what was answered before stays. Nothing is reported for it. */
  cancel(): void {
    const run = this.run;
    if (run === null) return;
    this.run = null; // first, so that the cancelled answer that follows is not taken for a result
    run.abort.abort();
    this.updatePanel();
  }

  /**
   * Select the spans of a finding (a rule's, or the model's: `ai:2`), the main one first, and bring the main one into
   * view. A finding about the trace as a whole has no span: nothing is selected, and the event still fires.
   *
   * @returns `false` when there is no such finding.
   */
  focusInsight(id: string): boolean {
    const found = this.findFinding(id);
    if (found === undefined) return false;
    const { index } = this.host.store.state.data;
    const known = found.spans.filter((span) => index.spans.has(span));
    const primary = found.primary !== null && index.spans.has(found.primary) ? found.primary : known[0] ?? null;
    const spans = primary === null ? [] : [primary, ...known.filter((span) => span !== primary)];
    if (primary !== null) this.select(spans, primary);
    this.focused = id;
    this.updatePanel();
    this.host.dispatch('insight-selected', { id, spans, primary });
    return true;
  }

  /** Show the time range of a rule finding; nothing for an unknown finding or one without a range. */
  zoom(id: string): void {
    const window = this.findings.find((insight) => insight.id === id)?.window;
    if (window === undefined) return;
    this.host.store.setWindow(window);
    this.host.store.flushSync();
  }

  /** Put the keyboard focus in the panel (what opening it by the button does). */
  focusPanel(): boolean {
    return this.panel?.focus() ?? false;
  }

  /** Everything is over: abort the analysis and drop its answer, the findings and the panel. A code that arrives later is ignored. */
  dispose(): void {
    this.shutdown();
  }

  // ---------------------------------------------------------------------------

  private enabled(): boolean {
    return this.host.config().insights !== undefined;
  }

  /**
   * The detectors the `insights` list names: all when it is just present, says none, or names none that exist
   * (`insights="error"` must not report a clean trace), with a warning for the names that are not detectors.
   */
  private detectors(): readonly InsightDetector[] | undefined {
    const { detectors, unknown } = detectorsOf(this.host.config().insights);
    const key = unknown.join(',');
    if (unknown.length > 0 && key !== this.warnedAbout) {
      this.warnedAbout = key;
      console.warn(`<trace-visualizer>: insights names no detector "${unknown.join('", "')}" (known: ${DETECTOR_NAMES.join(', ')})`);
    }
    return detectors;
  }

  private detectorKey(): string {
    return this.detectors()?.join(',') ?? '*';
  }

  /** The model that is asked: the callback, else the attribute's text; `null` for none. */
  private advisorSetting(): AnalyzeCallback | string | null {
    return advisorSettingOf(this.host.analyzeCallback(), this.host.config());
  }

  /** The model as a function; `null` when there is none or the code that makes it has not arrived. */
  private advisor(): AnalyzeCallback | null {
    return advisorOf(this.advisorSetting(), this.api);
  }

  /** Another model than before: what was asked of the old one is aborted and its answer dropped. */
  private syncAdvisor(): void {
    const setting = this.advisorSetting();
    if (setting === this.advisorKey) return;
    this.advisorKey = setting;
    this.abortAndClear();
  }

  private abortAndClear(): void {
    const run = this.run;
    this.run = null;
    this.result = null;
    this.forgetAiFocus();
    run?.abort.abort();
    this.updatePanel();
  }

  private requestApi(): void {
    if (this.api !== null || this.loading !== null) return;
    const epoch = this.epoch;
    const loading: Promise<void> = this.loadApi().then(
      (api) => {
        if (epoch !== this.epoch) return;
        this.loading = null;
        this.api = api;
        this.setFailure(null);
        this.ensurePanel();
        this.compute();
      },
      (error: unknown) => {
        if (epoch !== this.epoch) return;
        this.loading = null;
        this.setFailure(error instanceof Error ? error.message : 'Could not load the insights code');
      },
    );
    this.loading = loading;
  }

  private ensurePanel(): void {
    if (this.panel !== null || this.api === null) return;
    const store = this.host.store;
    this.panel = this.api.createPanel({
      onFocusInsight: (id) => void this.focusInsight(id),
      onZoom: (id) => this.zoom(id),
      onFocusSpan: (spanId) => this.focusSpan(spanId),
      onAnalyze: () => void this.analyze(),
      onCancel: () => this.cancel(),
      onEscape: () => this.host.focusView(),
    });
    this.generation = store.state.data.generation;
    this.panel.update(this.panelState());
    this.host.panelReady(this.panel);
  }

  /** Compute the findings for the trace on screen, and tell the button, the panel and the page. */
  private compute(): void {
    const api = this.api;
    if (api === null || !this.enabled()) return;
    const { index, generation } = this.host.store.state.data;
    const detectors = this.detectors();
    this.findings = api.detectInsights(index, detectors === undefined ? {} : { detectors });
    this.computedFor = index;
    this.computedWith = this.detectorKey();
    this.generation = generation;
    if (this.focused !== null && this.findFinding(this.focused) === undefined) this.focused = null;
    this.updatePanel();
    this.host.dispatch('insights-changed', { insights: this.findings });
  }

  private dataChanged(): void {
    if (!this.started || !this.enabled()) return;
    if (this.api === null) {
      if (this.failure !== null) this.requestApi(); // a data change tries the file again
      return;
    }
    const { index, generation } = this.host.store.state.data;
    if (generation !== this.generation) {
      // another trace: what the model said belongs to the one before
      this.generation = generation;
      this.abortAndClear();
    }
    if (index !== this.computedFor) this.compute();
  }

  /** An answer arrived: keep it unless it was cancelled, replaced, or is about a trace that has gone. */
  private finish(run: Run, analysis: AiAnalysis, generation: number): AiAnalysis | null {
    if (this.run !== run || this.host.store.state.data.generation !== generation) return null;
    this.run = null;
    this.result = analysis;
    this.forgetAiFocus(); // `ai:2` of a new answer is another card than the one that was chosen
    try {
      this.updatePanel();
    } finally {
      this.host.dispatch('trace-analyzed', { analysis });
    }
    return analysis;
  }

  /** The chosen finding was the model's: its answer is gone or replaced, so no card is the current one. */
  private forgetAiFocus(): void {
    if (this.focused?.startsWith('ai:') === true) this.focused = null;
  }

  /** Select spans as the panel's choice does: the main one has its ancestors opened and is brought into view. */
  private select(spans: readonly SpanId[], primary: SpanId): void {
    const store = this.host.store;
    this.selectingNow = true;
    try {
      this.host.selecting(() => {
        // every selected span is to be seen, not only the main one (a few dozen at most: a long list is a summary)
        for (const span of spans.slice(0, MAX_EXPANDED)) store.expandAncestors(span, { origin: API_ORIGIN });
        store.setSelection(spans, { origin: API_ORIGIN, primary });
        // the rows change when ancestors expand: bring the view up to date before it looks for the span
        store.flushSync();
        this.host.reveal(primary);
      });
    } finally {
      this.selectingNow = false;
    }
  }

  /** A link to a span in a text was chosen: that span alone is selected, so no card is the current one any more. */
  private focusSpan(spanId: SpanId): void {
    if (!this.host.store.state.data.index.spans.has(spanId)) return;
    this.select([spanId], spanId);
    this.focused = null;
    this.updatePanel();
  }

  private findFinding(id: string): Pick<Insight, 'spans' | 'primary'> | undefined {
    return this.findings.find((insight) => insight.id === id) ?? this.result?.findings.find((finding: AiFinding) => finding.id === id);
  }

  private panelState(): InsightsPanelState {
    return { index: this.host.store.state.data.index, insights: this.findings, ai: { phase: this.aiPhase, analysis: this.result }, current: this.focused };
  }

  private updatePanel(): void {
    const { index } = this.host.store.state.data;
    const visible = this.api !== null && this.enabled() && index.size > 0;
    this.host.buttonChanged(this.findings.length, highestSeverity(this.findings), visible);
    this.panel?.update(this.panelState());
  }

  private setFailure(message: string | null): void {
    if (message === this.failure) return;
    this.failure = message;
    this.host.statusChanged();
  }

  /** Turn everything off: abort the analysis, drop the answer, the findings and the panel; late code is ignored. */
  private shutdown(): void {
    this.epoch++;
    this.started = false;
    this.loading = null;
    const run = this.run;
    this.run = null;
    run?.abort.abort();
    const hadFindings = this.findings.length > 0;
    this.result = null;
    this.findings = [];
    this.computedFor = null;
    this.focused = null;
    this.advisorKey = null;
    this.generation = -1;
    const panel = this.panel;
    this.panel = null;
    if (panel !== null) {
      panel.dispose();
      this.host.panelGone(panel);
    }
    this.host.buttonChanged(0, null, false);
    this.setFailure(null);
    if (hadFindings) this.host.dispatch('insights-changed', { insights: [] });
  }
}
