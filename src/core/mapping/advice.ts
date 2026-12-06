/**
 * Refining an inferred mapping with a language model, without trusting it.
 *
 * The heuristic mapping ({@link inferTransformConfig}) always runs first and always has an answer. An
 * advisor (a function that takes a request and resolves to the model's answer) may then suggest better
 * fields and span kinds. Nothing the model says is applied as it stands:
 *
 * 1. What goes to the model is built from the field profile: paths, types, fill rates, distinct counts,
 *    time formats, the real values of short categorical fields only, and for every other field a few
 *    examples masked by shape (`pay-trc-901` becomes `aaa-aaa-999`). Free text, long or unique values and
 *    whole records are never part of it.
 * 2. The answer is a JSON object whose fields are checked one role at a time: the path must be a field
 *    of the logs, the time field must parse, the status field must not mark most spans as errors, and a
 *    trial run must be no worse than the heuristic's. A suggestion that fails keeps the heuristic's
 *    choice and leaves a warning that says what was suggested and why it was rejected.
 * 3. Whatever survives is merged into a {@link MappingResult} whose accepted roles have
 *    `source: 'model'`.
 *
 * An advisor that fails, is too slow or answers nonsense never throws: the result is the heuristic one
 * plus a warning.
 *
 * Headless: no DOM, no browser globals.
 */

import type { Advisor, AdvisedMapping, AdvisorOptions, AdvisorSignal } from './advisor-types.ts';
import { inferTransformConfig } from './infer.ts';
import { merge } from './merge.ts';
import { DEFAULT_SAMPLE_SIZE, profileData } from './profile.ts';
import { parseAdvice, proseInPaths } from './answer.ts';
import { buildAdvisorRequest } from './request.ts';
import { validate } from './validate.ts';

const DEFAULT_TIMEOUT_MS = 120_000;

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > 300 ? `${oneLine.slice(0, 299)}…` : oneLine;
}

/** Reject after `ms`, or when `signal` aborts; the timer and the listener are cleared when the promise settles. */
function withLimits<T>(promise: Promise<T>, ms: number, signal: AdvisorSignal | undefined): Promise<T> {
  const set = Reflect.get(globalThis, 'setTimeout') as ((fn: () => void, ms: number) => unknown) | undefined;
  const clear = Reflect.get(globalThis, 'clearTimeout') as ((id: unknown) => void) | undefined;
  const timed = set !== undefined && Number.isFinite(ms) && ms > 0;
  if (!timed && signal === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    let timer: unknown;
    const settle = (): void => {
      if (timer !== undefined) clear?.(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => { settle(); reject(new Error('the request was cancelled')); };
    if (timed) timer = set(() => { settle(); reject(new Error(`no answer within ${Math.round(ms / 1000)} seconds`)); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { settle(); resolve(value); },
      (error: unknown) => { settle(); reject(error as Error); },
    );
  });
}

/**
 * Infer a mapping and let a language model refine it.
 *
 * Runs {@link inferTransformConfig}, then passes the advisor a request built from the field profile and
 * the heuristic draft (see {@link AdvisorRequest}; free text, long or unique values and whole records
 * are never in it, real values appear only for short categorical fields). The advisor's answer may be an
 * object, or text with JSON in it (plain, in a code fence or between sentences). It is checked role by
 * role and every suggestion that fails keeps the heuristic's choice and adds a warning
 * ("Model suggested 'x' for trace-id-field, rejected because ..."):
 *
 * - a path must be a field of the logs (and not a list);
 * - the timestamp field must parse as a time in at least 95% of the sampled records;
 * - a status field must not mark more than 50% of the spans as errors;
 * - the trial run must be no worse than the heuristic's, measured on the same records: more spans
 *   without a parent per trace, or fewer spans that have a parent, is worse;
 * - span kind rules must name a field and a value that occur in the logs, and a span kind that exists.
 *
 * Fields that are `fixed` never change, and neither do fixed `spanKindRules`. The heuristic alone never
 * produces span kind rules; they come from the model, in `result.spanKinds` and `result.config`.
 *
 * Never throws for a bad advisor: an error, a timeout or an answer with no JSON object returns the
 * heuristic result with a warning.
 *
 * @param logs - The log records.
 * @param advisor - Asked once. See {@link urlAdvisor} and {@link chromeAdvisor}.
 * @param options - `fixed`, `sampleSize` as for {@link inferTransformConfig}; `timeoutMs`; `heuristic`.
 * @returns The merged mapping, and `sent`: exactly what was passed to the advisor (when there was nothing
 *   to ask about, the request that would have been built).
 *
 * @example
 * ```ts
 * const result = await inferWithAdvisor(logs, urlAdvisor('/api/mapping-advice'));
 * result.sent;     // what went to the model
 * result.choices.statusCodeField.source; // 'model' when its suggestion was accepted
 * ```
 */
export async function inferWithAdvisor(
  logs: readonly object[],
  advisor: Advisor,
  options: AdvisorOptions = {},
): Promise<AdvisedMapping> {
  const fixed = options.fixed ?? {};
  const sampleSize = Math.max(1, Math.floor(options.sampleSize ?? DEFAULT_SAMPLE_SIZE));
  const heuristic = options.heuristic ?? inferTransformConfig(logs, { fixed, sampleSize });
  const data = profileData(logs, sampleSize);
  const request = buildAdvisorRequest(data, heuristic, fixed.spanKindRules !== undefined);
  const kept = (warning: string): AdvisedMapping => ({ ...heuristic, warnings: [...heuristic.warnings, warning], sent: request, advisorError: warning });

  if (data.profile.fields.length === 0) return kept('The model was not asked: the logs have no fields.');

  const outer = options.signal;
  if (outer?.aborted === true) return kept('The model was not asked: the request was cancelled.');
  // The advisor gets a signal of its own, which also aborts when it takes too long.
  const Controller = Reflect.get(globalThis, 'AbortController') as (new () => { readonly signal: AdvisorSignal; abort(): void }) | undefined;
  const controller = Controller === undefined ? undefined : new Controller();
  let answer: unknown;
  try {
    const asked = Promise.resolve().then(() => advisor(request, controller?.signal));
    answer = await withLimits(asked, options.timeoutMs ?? DEFAULT_TIMEOUT_MS, outer);
  } catch (error) {
    controller?.abort(); // a slow or cancelled advisor stops working
    return kept(`The model could not be used: ${messageOf(error)}. The mapping was inferred without it.`);
  }
  try {
    const parsed = parseAdvice(answer);
    // Text in place of a path means the model did not follow the schema (it wrote its reasons where the
    // paths go): none of the answer is trusted, and one warning says so instead of one per role.
    const prose = proseInPaths(parsed, data);
    if (prose > 0) {
      return kept(`The model's answer could not be used: it did not follow the schema (${prose === 1 ? 'a role holds' : `${prose} roles hold`} text instead of a field path). The mapping was inferred without it.`);
    }
    const verdict = validate(logs, data, heuristic, parsed, { fixed, sampleSize });
    return { ...merge(logs, heuristic, verdict, sampleSize), sent: request };
  } catch (error) {
    return kept(`The model's answer could not be used: ${messageOf(error)}. The mapping was inferred without it.`);
  }
}
