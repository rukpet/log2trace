/**
 * Insights controller: joins the findings about the loaded trace, the AI analysis, the panel and the store.
 *
 * - With `insights` set it loads the panel's file (`log2trace-insights.js`, see `shell/insights/chunk.ts`),
 *   computes the findings with the detectors in it, and recomputes them whenever new data arrives.
 * - The AI analysis is asked for only by {@link InsightsController.analyze} (the panel's button, or the page).
 *   The request itself runs in the file's `AnalysisSession` (`shell/insights/analysis.ts`); the controller
 *   says when to ask which model, and clears the session when the answer stops belonging to the trace on screen
 *   (new data, another model, `insights` or the element removed).
 * - Choosing a finding selects its spans in the store and has the active view bring them into view.
 *
 * It draws nothing itself: the panel and the session are in a file of their own, and the host (the element)
 * puts the panel in the page. It is tested in Node with a fake panel and a fake model.
 */

import { Slice, touches, type ChangeSet, type SpanId } from '../core/index.ts';
import type { AiAnalysis, Insight } from '../core/insights/index.ts';
import type { SpanIndex } from '../core/span-index.ts';
import { highestSeverity } from '../shell/insights-model.ts';
import type { AnalysisSession } from '../shell/insights/analysis.ts';
import type { AiPhase, InsightsPanelState } from '../shell/insights/model.ts';
import type { AnalyzeCallback, InsightsApi, InsightsHost, InsightsPanelLike } from './insights-host.ts';
import { selectSpans, spansOfFinding } from './insights-selection.ts';
import { advisorSettingOf, createDetectorReader } from './insights-settings.ts';

export type { AnalyzeCallback, InsightsApi, InsightsHost, InsightsPanelLike } from './insights-host.ts';
export { DETECTOR_NAMES } from './insights-settings.ts';

/** The controller of one element's insights. */
export class InsightsController<P extends InsightsPanelLike = InsightsPanelLike> {
  private readonly host: InsightsHost<P>;
  private readonly loadApi: () => Promise<InsightsApi<P>>;
  private api: InsightsApi<P> | null = null;
  private panel: P | null = null;
  private findings: readonly Insight[] = [];
  /** The request that runs and the last answer: made with the code, so a page without `insights` never has it. */
  private session: AnalysisSession | null = null;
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
  private readonly readDetectors = createDetectorReader();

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
    return this.session?.result ?? null;
  }

  /** Where the AI analysis stands. */
  get aiPhase(): AiPhase {
    if (this.advisorSetting() === null) return 'none';
    if (this.session?.running === true) return 'running';
    const result = this.aiAnalysis;
    if (result === null) return 'idle';
    return result.error === undefined ? 'done' : 'failed';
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
    const session = this.session;
    return session?.running === true ? this.ask(session) : this.begin();
  }

  /** Start an analysis: wait for the code if it is on its way, then ask the model. */
  private async begin(): Promise<AiAnalysis | null> {
    if (!this.started || !this.enabled() || !this.onScreen()) return null;
    if (this.session === null) {
      this.requestApi();
      await this.loading;
    }
    const session = this.session as AnalysisSession | null; // the code may have arrived while waiting
    return session === null || !this.started || !this.enabled() || !this.onScreen() ? null : this.ask(session);
  }

  /** Ask the model about the trace on screen; the session hands back the request that is running, if there is one. */
  private ask(session: AnalysisSession): Promise<AiAnalysis | null> {
    const { index, generation } = this.host.store.state.data;
    const joined = session.running;
    const current = (): boolean => this.host.store.state.data.generation === generation && this.onScreen();
    const answer = session.analyze(index, this.findings, this.advisorSetting(), current);
    if (!joined && session.running) this.updatePanel();
    return answer;
  }

  /** Stop the analysis that is running, if any; what was answered before stays. Nothing is reported for it. */
  cancel(): void {
    if (this.session?.running !== true) return;
    this.session.cancel();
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
    const { spans, primary } = spansOfFinding(found, this.host.store.state.data.index);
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

  private enabled(): boolean {
    const { insights } = this.host.config();
    return insights !== undefined && insights !== false;
  }

  /**
   * Whether the trace in the store is the one on screen: not while another one is loading, nor after a load failed (the
   * store keeps the old index then, but the element shows the loading or the error).
   */
  private onScreen(): boolean {
    const { phase } = this.host.store.state.data;
    return phase !== 'loading' && phase !== 'error';
  }

  /** The detectors the `insights` list names, as a text to compare (`*`: all of them). */
  private detectorKey(): string {
    return this.readDetectors(this.host.config().insights)?.join(',') ?? '*';
  }

  /** The model that is asked: the callback, else the attribute's text; `null` for none. */
  private advisorSetting(): AnalyzeCallback | string | null {
    return advisorSettingOf(this.host.analyzeCallback(), this.host.config());
  }

  /** Another model than before: what was asked of the old one is aborted and its answer dropped. */
  private syncAdvisor(): void {
    const setting = this.advisorSetting();
    if (setting === this.advisorKey) return;
    this.advisorKey = setting;
    this.abortAndClear();
  }

  /** Abort the request and drop the answer: it is not about what is on screen any more. */
  private abortAndClear(): void {
    this.session?.clear();
    this.forgetAiFocus();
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
        this.session = api.createAnalysis((analysis) => this.answered(analysis));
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
    this.panel = this.api.createPanel({
      onFocusInsight: (id) => void this.focusInsight(id),
      onZoom: (id) => this.zoom(id),
      onFocusSpan: (spanId) => this.focusSpan(spanId),
      onAnalyze: () => void this.analyze(),
      onCancel: () => this.cancel(),
      onEscape: () => this.host.focusView(),
    });
    this.generation = this.host.store.state.data.generation;
    this.panel.update(this.panelState());
    this.host.panelReady(this.panel);
  }

  /** Compute the findings for the trace on screen, and tell the button, the panel and the page. */
  private compute(): void {
    const api = this.api;
    if (api === null || !this.enabled()) return;
    if (!this.onScreen()) {
      this.dropFindings();
      return;
    }
    const { index, generation } = this.host.store.state.data;
    const detectors = this.readDetectors(this.host.config().insights);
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
    if (!this.onScreen()) {
      // another trace is on its way, or failed: nothing here is about what the element shows
      this.session?.clear();
      this.forgetAiFocus();
      this.dropFindings();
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

  /** Drop the findings (they are computed again when a trace is on screen), and tell the button, the panel and the page. */
  private dropFindings(): void {
    const hadFindings = this.findings.length > 0;
    this.findings = [];
    this.computedFor = null;
    this.focused = null;
    this.updatePanel();
    if (hadFindings) this.host.dispatch('insights-changed', { insights: [] });
  }

  /** The session kept an answer (it drops the cancelled, replaced and outdated ones): show it and tell the page. */
  private answered(analysis: AiAnalysis): void {
    this.forgetAiFocus(); // `ai:2` of a new answer is another card than the one that was chosen
    try {
      this.updatePanel();
    } finally {
      this.host.dispatch('trace-analyzed', { analysis });
    }
  }

  /** The chosen finding was the model's: its answer is gone or replaced, so no card is the current one. */
  private forgetAiFocus(): void {
    if (this.focused?.startsWith('ai:') === true) this.focused = null;
  }

  /** Select spans as the panel's choice does (see {@link selectSpans}); the change it causes is not the user's. */
  private select(spans: readonly SpanId[], primary: SpanId): void {
    this.selectingNow = true;
    try {
      selectSpans(this.host, spans, primary);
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
    return this.findings.find((insight) => insight.id === id) ?? this.aiAnalysis?.findings.find((finding) => finding.id === id);
  }

  private panelState(): InsightsPanelState {
    return { index: this.host.store.state.data.index, insights: this.findings, ai: { phase: this.aiPhase, analysis: this.aiAnalysis }, current: this.focused };
  }

  private updatePanel(): void {
    const { index } = this.host.store.state.data;
    const visible = this.api !== null && this.enabled() && this.onScreen() && index.size > 0;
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
    this.session?.clear(); // the session stays: it comes with the code, which stays too
    const hadFindings = this.findings.length > 0;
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
