/**
 * The AI analysis of the trace on screen as a small object of its own: the request that is running, the last
 * answer, and the rules that go with them. No DOM.
 *
 * It lives in the insights file (`log2trace-insights.js`) and not in the element, so a page that never sets
 * `insights` does not carry it. The element's controller decides *when* to ask, which model, and what an
 * answer belongs to (the trace and the model); this object keeps *how*:
 * - one request at a time: a second `analyze` while one runs gets the running one;
 * - `cancel` stops the request and keeps the answer from before; `clear` stops it and drops that answer too;
 * - an answer that comes after a cancel, a clear, or after the trace was replaced is dropped, even from a
 *   model that ignores the abort signal;
 * - a model that rejects (a fake or another build of the code may; `analyzeTrace` itself never does) ends the
 *   request as a failed analysis instead of leaving it running for ever.
 */

import { analyzeTrace, chromeAdvisor, urlAdvisor, type AiAnalysis, type AnalysisRequest, type Insight, type ModelAdvisor } from '../../core/insights/index.ts';
import type { SpanIndex } from '../../core/span-index.ts';

/** A model that answers the analysis request. */
export type AnalysisAdvisor = ModelAdvisor<AnalysisRequest>;

/** Which model to ask: a function (used as it is), `chrome` (the model built into the browser), or the URL of an endpoint. */
export type AnalysisModel = AnalysisAdvisor | string;

/** What the session uses to ask; a test passes its own, so that no request leaves and no browser model is needed. */
export interface AnalysisParts {
  urlAdvisor(url: string): AnalysisAdvisor;
  chromeAdvisor(): AnalysisAdvisor;
  analyzeTrace(index: SpanIndex, insights: readonly Insight[], advisor: AnalysisAdvisor, options: { signal: AbortSignal }): Promise<AiAnalysis>;
}

/** The AI analysis of one element. */
export interface AnalysisSession {
  /** Whether a request is running. */
  readonly running: boolean;
  /** The last answer that was kept (a failure included), or `null`. */
  readonly result: AiAnalysis | null;
  /**
   * Ask the model about a trace, unless a request is already running: then that one is returned and the
   * arguments are ignored. The model is made now, not when the session is made.
   *
   * @param current - Asked when the answer arrives: `false` when the trace has been replaced since, so the
   *   answer is dropped.
   * @returns The answer, a failure included (`error` says why), or `null` when nothing was asked (no model, no
   *   trace) or the answer was cancelled, cleared or outdated. Never rejects.
   */
  analyze(index: SpanIndex, insights: readonly Insight[], model: AnalysisModel | null, current?: () => boolean): Promise<AiAnalysis | null>;
  /** Stop the running request, if any; the answer from before stays. Nothing is reported for the stopped request. */
  cancel(): void;
  /** Stop the running request, if any, and drop the answer. */
  clear(): void;
}

/** The analysis to keep when the request itself rejected. */
function failedAnalysis(error: unknown): AiAnalysis {
  return { summary: '', findings: [], sent: null, refs: new Map(), error: error instanceof Error ? error.message : String(error) };
}

/** The model as a function: `chrome` is the model built into the browser, any other text a URL; `null` for none. */
function advisorOf(model: AnalysisModel | null, parts: AnalysisParts): AnalysisAdvisor | null {
  if (model === null || typeof model === 'function') return model;
  return model === 'chrome' ? parts.chromeAdvisor() : parts.urlAdvisor(model);
}

/** A request that is running. */
interface Run {
  readonly promise: Promise<AiAnalysis | null>;
  readonly abort: AbortController;
}

/**
 * Make the AI analysis of one element.
 *
 * @param onAnswer - Called with every answer that is kept, a failure included, before `analyze` resolves.
 * @param overrides - Parts to use instead of the real ones (a test's fake model).
 */
export function createAnalysisSession(onAnswer: (analysis: AiAnalysis) => void, overrides: Partial<AnalysisParts> = {}): AnalysisSession {
  const parts: AnalysisParts = { urlAdvisor, chromeAdvisor, analyzeTrace, ...overrides };
  let run: Run | null = null;
  let result: AiAnalysis | null = null;

  /** An answer arrived: keep it unless the request was cancelled, cleared or replaced, or the trace has gone. */
  const finish = (started: Run, analysis: AiAnalysis, current: () => boolean): AiAnalysis | null => {
    if (run !== started) return null;
    run = null;
    if (!current()) {
      result = null;
      return null;
    }
    result = analysis;
    onAnswer(analysis);
    return analysis;
  };

  const cancel = (): void => {
    const stopped = run;
    run = null; // first, so that the cancelled answer that follows is not taken for a result
    stopped?.abort.abort();
  };

  return {
    get running() {
      return run !== null;
    },
    get result() {
      return result;
    },
    analyze(index, insights, model, current = () => true) {
      if (run !== null) return run.promise;
      const advisor = advisorOf(model, parts);
      if (advisor === null || index.size === 0) return Promise.resolve(null);
      const abort = new AbortController();
      const started: Run = {
        abort,
        promise: parts.analyzeTrace(index, insights, advisor, { signal: abort.signal }).then(
          (analysis) => finish(started, analysis, current),
          (error: unknown) => finish(started, failedAnalysis(error), current),
        ),
      };
      run = started;
      return started.promise;
    },
    cancel,
    clear() {
      result = null;
      cancel();
    },
  };
}
