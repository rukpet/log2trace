/**
 * Ready-made advisors for {@link inferWithAdvisor}: an HTTP endpoint and the model built into Chrome.
 *
 * Both only deliver the request and return the raw answer; parsing and validating it is
 * `inferWithAdvisor`'s job. The transport itself is shared with the other features that ask a model
 * (`src/core/model/advisors.ts`); here it is narrowed to the mapping's {@link AdvisorRequest}.
 *
 * Headless: no DOM, no browser globals at import time.
 */

import { chromeAdvisor as chromeModelAdvisor, urlAdvisor as urlModelAdvisor, type UrlAdvisorOptions } from '../model/advisors.ts';
import type { Advisor, AdvisorRequest } from './advisor-types.ts';

export type { AdvisorFetch, AdvisorResponse, UrlAdvisorOptions } from '../model/advisors.ts';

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
  return urlModelAdvisor<AdvisorRequest>(url, options);
}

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
  return chromeModelAdvisor<AdvisorRequest>();
}
