/**
 * Asking a model about a trace: build the brief and the request, hand it to an advisor, read the answer.
 *
 * `analyzeTrace` never throws and never rejects: whatever goes wrong (no answer in time, a cancel, an
 * advisor that fails, an answer that cannot be read) comes back as `error` in the result, next to the
 * request that was sent, so a page can show a line and still let the user see what left.
 *
 * Headless: no DOM, no browser globals at import time.
 */

import type { AdvisorSignal, ModelAdvisor } from '../../model/advisors.ts';
import type { SpanIndex } from '../../span-index.ts';
import type { SpanId } from '../../span-set.ts';
import type { Insight } from '../types.ts';
import { readAnalysis } from './answer.ts';
import { buildInsightBrief } from './brief.ts';
import { buildAnalysisRequest } from './request.ts';
import type { AiAnalysis, AnalysisRequest, AnalyzeOptions, InsightBrief } from './types.ts';

const DEFAULT_TIMEOUT_MS = 120_000;
const CANCELLED = 'the analysis was cancelled';
const NO_REFS: ReadonlyMap<string, SpanId> = new Map();

interface Controller {
  readonly signal: AdvisorSignal;
  abort(): void;
}

/**
 * A signal the advisor can listen to. A real `AbortController` where there is one (an advisor may hand its
 * signal on to `fetch` or to Chrome's model); a minimal stand-in where there is not.
 */
function createController(): Controller {
  const Native = Reflect.get(globalThis, 'AbortController') as (new () => Controller) | undefined;
  if (Native !== undefined) return new Native();
  const listeners = new Set<() => void>();
  let aborted = false;
  const signal: AdvisorSignal = {
    get aborted() { return aborted; },
    addEventListener: (_type, listener) => { listeners.add(listener); },
    removeEventListener: (_type, listener) => { listeners.delete(listener); },
  };
  return {
    signal,
    abort() {
      if (aborted) return;
      aborted = true;
      for (const listener of [...listeners]) listener();
    },
  };
}

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.trim() === '' ? 'the model failed' : message.trim();
}

function describeWait(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = Math.round(ms / 1000);
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}

/** The longest delay `setTimeout` keeps (2^31 - 1 ms). */
const MAX_TIMER_MS = 2_147_483_647;

type Outcome = { readonly answer: unknown } | { readonly error: string };

/**
 * Ask a model to analyse a trace.
 *
 * Builds the brief from the findings, sends one request through the advisor, and reads the answer. The
 * advisor gets a signal that aborts when `options.signal` does and when `timeoutMs` has passed; an advisor
 * that ignores it still works, its late answer is dropped.
 *
 * @param index - The loaded trace.
 * @param insights - The rule findings of that trace (from `detectInsights`).
 * @param advisor - Asks the model (`urlAdvisor`, `chromeAdvisor`, or your own).
 * @param options - `signal`, `timeoutMs` (default 120000), and the brief's `maxSpans`, `maxBytes` and `redact`.
 * @returns The analysis; on failure `error` says why in a short sentence and `summary` and `findings` are empty.
 *   `sent` is the request the advisor received (the same object), or `null` when it was not called.
 */
export async function analyzeTrace(
  index: SpanIndex,
  insights: readonly Insight[],
  advisor: ModelAdvisor<AnalysisRequest>,
  options: AnalyzeOptions = {},
): Promise<AiAnalysis> {
  const failed = (error: string, sent: AnalysisRequest | null, refs = NO_REFS): AiAnalysis => ({ summary: '', findings: [], sent, error, refs });
  if (options.signal?.aborted === true) return failed(CANCELLED, null);

  let request: AnalysisRequest;
  let brief: InsightBrief;
  try {
    brief = buildInsightBrief(index, insights, options);
    request = buildAnalysisRequest(brief);
  } catch (error) {
    return failed(messageOf(error), null);
  }

  const controller = createController();
  const setTimer = Reflect.get(globalThis, 'setTimeout') as ((fn: () => void, ms: number) => unknown) | undefined;
  const clearTimer = Reflect.get(globalThis, 'clearTimeout') as ((id: unknown) => void) | undefined;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timer: unknown;
  let onCallerAbort: (() => void) | undefined;
  try {
    const outcome = await new Promise<Outcome>((resolve) => {
      // The first of: an answer, a failure, the timeout, the caller's cancel. Later ones are ignored by `resolve`.
      // a delay past what timers hold (about 24.8 days) would fire at once: treat it as no limit
      if (setTimer !== undefined && Number.isFinite(timeoutMs) && timeoutMs <= MAX_TIMER_MS) {
        timer = setTimer(() => {
          resolve({ error: `the model did not answer within ${describeWait(timeoutMs)}` });
          controller.abort();
        }, timeoutMs);
      }
      onCallerAbort = () => {
        resolve({ error: CANCELLED });
        controller.abort();
      };
      options.signal?.addEventListener('abort', onCallerAbort, { once: true });
      // the caller may have cancelled while the brief was built (a host's `redact` runs in between)
      if (options.signal?.aborted === true) {
        onCallerAbort();
        return;
      }
      try {
        Promise.resolve(advisor(request, controller.signal)).then((answer) => resolve({ answer }), (error: unknown) => resolve({ error: messageOf(error) }));
      } catch (error) {
        resolve({ error: messageOf(error) });
      }
    });
    if ('error' in outcome) return failed(outcome.error, request, brief.refs);
    try {
      return { ...readAnalysis(outcome.answer, brief), sent: request, refs: brief.refs };
    } catch (error) {
      return failed(messageOf(error), request, brief.refs);
    }
  } finally {
    if (timer !== undefined) clearTimer?.(timer);
    if (onCallerAbort !== undefined) options.signal?.removeEventListener('abort', onCallerAbort);
  }
}
