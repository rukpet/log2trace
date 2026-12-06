/**
 * Ready-made advisors for {@link inferWithAdvisor}: an HTTP endpoint and the model built into Chrome.
 *
 * Both only deliver the request and return the raw answer; parsing and validating it is
 * `inferWithAdvisor`'s job. The types of `fetch`, `AbortController` and the Prompt API are declared here
 * in the little that is used, so the core compiles without DOM typings.
 *
 * Headless: no DOM, no browser globals at import time.
 */

import type { Advisor, AdvisorRequest, AdvisorSignal } from './advisor-types.ts';

const CANCELLED = 'the request was cancelled';

/** The part of a `fetch` response that {@link urlAdvisor} reads. */
export interface AdvisorResponse {
  /** The HTTP status; only `200` is an answer. */
  readonly status: number;
  /** The body as text. */
  text(): Promise<string>;
}

/** The part of `fetch` that {@link urlAdvisor} uses. */
export type AdvisorFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: unknown },
) => Promise<AdvisorResponse>;

/** Options of {@link urlAdvisor}. */
export interface UrlAdvisorOptions {
  /** Replaces `globalThis.fetch`. */
  fetchImpl?: AdvisorFetch;
  /** Abort the request after this many milliseconds (default 120000). */
  timeoutMs?: number;
}

const DEFAULT_URL_TIMEOUT_MS = 120_000;

interface AbortControllerLike {
  readonly signal: unknown;
  abort(): void;
}

/** A short single-line excerpt of a response body, for an error message. */
function excerpt(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > 200 ? `${oneLine.slice(0, 199)}…` : oneLine;
}

/**
 * An advisor that asks an HTTP endpoint.
 *
 * Sends `POST` with `Content-Type: application/json` and the body `{ prompt, schema, profile }` (an
 * {@link AdvisorRequest}). The endpoint answers `200` with a JSON object matching `schema`; any other
 * status, or a body that is not JSON, is an error (and `inferWithAdvisor` then keeps the heuristic).
 * What the endpoint does with the request is up to it, for instance passes the prompt to a model.
 *
 * Note that the request holds the real values of short categorical fields of the logs.
 *
 * @param url - The endpoint.
 * @param options - `fetchImpl` (default `globalThis.fetch`) and `timeoutMs`.
 */
export function urlAdvisor(url: string, options: UrlAdvisorOptions = {}): Advisor {
  return async (request: AdvisorRequest, signal?: AdvisorSignal): Promise<unknown> => {
    const fetchImpl = options.fetchImpl ?? (Reflect.get(globalThis, 'fetch') as AdvisorFetch | undefined);
    if (fetchImpl === undefined) throw new Error('fetch is not available here');
    if (signal?.aborted === true) throw new Error(CANCELLED);
    const Controller = Reflect.get(globalThis, 'AbortController') as (new () => AbortControllerLike) | undefined;
    const setTimer = Reflect.get(globalThis, 'setTimeout') as ((fn: () => void, ms: number) => unknown) | undefined;
    const clearTimer = Reflect.get(globalThis, 'clearTimeout') as ((id: unknown) => void) | undefined;
    const controller = Controller === undefined ? undefined : new Controller();
    const timeoutMs = options.timeoutMs ?? DEFAULT_URL_TIMEOUT_MS;
    let timedOut = false;
    const timer = controller !== undefined && setTimer !== undefined
      ? setTimer(() => { timedOut = true; controller.abort(); }, timeoutMs)
      : undefined;
    // the caller no longer wants the answer: the request is aborted, so the endpoint can stop too
    const onAbort = (): void => controller?.abort();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: request.prompt, schema: request.schema, profile: request.profile }),
        ...(controller === undefined ? {} : { signal: controller.signal }),
      });
      const body = await response.text();
      if (response.status !== 200) {
        const detail = excerpt(body);
        throw new Error(`the advisor answered ${response.status}${detail === '' ? '' : `: ${detail}`}`);
      }
      try {
        return JSON.parse(body) as unknown;
      } catch {
        throw new Error('the advisor did not answer with JSON');
      }
    } catch (error) {
      if (controller !== undefined && error instanceof Error && error.name === 'AbortError') {
        if (timedOut) throw new Error(`the advisor did not answer within ${Math.round(timeoutMs / 1000)} seconds`);
        throw new Error(CANCELLED);
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimer?.(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  };
}

// ---------------------------------------------------------------------------
// Chrome built-in model (the Prompt API)
// ---------------------------------------------------------------------------

/** The session of Chrome's Prompt API, as far as it is used. */
interface LanguageModelSession {
  readonly inputQuota?: number;
  measureInputUsage?(input: string): Promise<number>;
  prompt(input: string, options?: { responseConstraint?: object; signal?: AdvisorSignal }): Promise<string>;
  destroy?(): void;
}

/** `globalThis.LanguageModel`, as far as it is used. */
interface LanguageModelApi {
  availability(options?: object): Promise<string>;
  create(options?: object): Promise<LanguageModelSession>;
}

const LANGUAGES = [{ type: 'text', languages: ['en'] }];
const SESSION_OPTIONS = { expectedInputs: LANGUAGES, expectedOutputs: LANGUAGES };

/**
 * An advisor that asks the language model built into Chrome (the Prompt API, `LanguageModel`).
 *
 * Checks `LanguageModel.availability()` when asked (not when created), makes a session, and sends the
 * prompt with the schema as `responseConstraint` where the browser accepts one; an answer without
 * a constraint is still read, as text with JSON in it. Nothing leaves the device. When there is no
 * `LanguageModel`, the model is unavailable on this device, or the request is larger than the
 * model's input limit, the advisor throws an error that says so, and `inferWithAdvisor` keeps the
 * heuristic.
 */
export function chromeAdvisor(): Advisor {
  return async (request: AdvisorRequest, signal?: AdvisorSignal): Promise<unknown> => {
    const api = Reflect.get(globalThis, 'LanguageModel') as LanguageModelApi | undefined;
    if (api === undefined || typeof api.availability !== 'function' || typeof api.create !== 'function') {
      throw new Error('the built-in Chrome model is not available here (no LanguageModel; it needs a recent desktop Chrome with the Prompt API enabled)');
    }
    const stopIfCancelled = (): void => {
      if (signal?.aborted === true) throw new Error(CANCELLED);
    };
    stopIfCancelled();
    const availability = await api.availability(SESSION_OPTIONS);
    if (availability === 'unavailable') {
      throw new Error('the built-in Chrome model is unavailable on this device');
    }
    stopIfCancelled();
    const signalled = signal === undefined ? {} : { signal };
    const session = await api.create({ ...SESSION_OPTIONS, ...signalled });
    // an answer nobody waits for any more frees the model
    const destroy = (): void => session.destroy?.();
    signal?.addEventListener('abort', destroy, { once: true });
    try {
      stopIfCancelled();
      if (typeof session.inputQuota === 'number' && typeof session.measureInputUsage === 'function') {
        const usage = await session.measureInputUsage(request.prompt);
        if (usage > session.inputQuota) {
          throw new Error(`the request (${usage} tokens) is larger than what the built-in Chrome model accepts (${session.inputQuota} tokens)`);
        }
      }
      try {
        return await session.prompt(request.prompt, { responseConstraint: request.schema, ...signalled });
      } catch (error) {
        // A browser that cannot compile the schema says so; ask again without it and read the text.
        const name = error instanceof Error ? error.name : '';
        if (name !== 'SyntaxError' && name !== 'NotSupportedError') throw error;
        stopIfCancelled();
        return await (signal === undefined ? session.prompt(request.prompt) : session.prompt(request.prompt, { signal }));
      }
    } finally {
      signal?.removeEventListener('abort', destroy);
      session.destroy?.();
    }
  };
}
