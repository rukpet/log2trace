/**
 * The public types of the language-model advisor: what an {@link Advisor} receives (an
 * {@link AdvisorRequest} built from the field profile), what it may answer with, and what
 * {@link inferWithAdvisor} returns.
 *
 * Headless: no DOM, no browser globals.
 */

import type { FieldType, SubsetRelation, TimeFormat } from './profile.ts';
import type { InferOptions, MappingResult, MappingRole } from './types.ts';

/** One field as the model sees it. */
export interface AdvisorField {
  /** Path of the field, as used in a mapping. */
  readonly path: string;
  /** Kind of value the field holds. */
  readonly type: FieldType;
  /** Share of the sampled records that have a value, 0..1, two decimals. */
  readonly fillRate: number;
  /** Number of distinct values. */
  readonly distinct: number;
  /** How the values are written when they read as time. */
  readonly timeFormat?: TimeFormat;
  /** The real values: only for short categorical fields (up to 30 distinct short values). */
  readonly values?: readonly string[];
  /** A few examples masked by shape (letters `a`/`A`, digits `9`, punctuation kept); for fields without `values`. */
  readonly examples?: readonly string[];
}

/** What the heuristic decided for one role, as the model sees it. */
export interface AdvisorDraftRole {
  /** How sure the heuristic is, 0..1. */
  readonly confidence: number;
  /** Why the heuristic chose it. */
  readonly reason: string;
  /** Who made the choice: the heuristic, or the caller for a fixed field. */
  readonly source: MappingResult['choices'][MappingRole]['source'];
}

/** A span kind rule the model may adopt: records whose `field` equals `value` are spans of `kind`. */
export interface AdvisorKindSuggestion {
  /** Path of the categorical field. */
  readonly field: string;
  /** One of its values. */
  readonly value: string;
  /** The span kind name: Server, Client, Producer or Consumer. */
  readonly kind: string;
}

/** The structured data part of an {@link AdvisorRequest}. */
export interface AdvisorProfile {
  /** Number of records in the input. */
  readonly records: number;
  /** Number of records the profile was computed on. */
  readonly sampled: number;
  /** The fields, at most 150 (the ones the draft mentions come first); see `omittedFields`. */
  readonly fields: readonly AdvisorField[];
  /** How many fields were left out to keep the request bounded. */
  readonly omittedFields: number;
  /** `sub` only takes values that `of` also takes (both are listed fields). */
  readonly subsets: readonly SubsetRelation[];
  /** The heuristic mapping, for the model to confirm or correct. */
  readonly draft: {
    /** Path per role; `null` for a role without a field. */
    readonly config: Readonly<Record<MappingRole, string | readonly string[] | null>>;
    /** Confidence, reason and source per role. */
    readonly roles: Readonly<Record<MappingRole, AdvisorDraftRole>>;
    /** The warnings of the heuristic run. */
    readonly warnings: readonly string[];
    /** Rules found by keyword in the values of one field (server, client, producer, consumer); only a hint. */
    readonly spanKindSuggestions: readonly AdvisorKindSuggestion[];
    /** `true` when the page set `spanKindRules` itself, so the model is not asked for any. */
    readonly spanKindRulesFixed: boolean;
  };
}

/** What an {@link Advisor} receives: the instructions, the schema of the answer and the same facts, structured. */
export interface AdvisorRequest {
  /** Ready-made plain text: instructions and the data. */
  readonly prompt: string;
  /** JSON Schema of the answer: every field role is an `enum` of the real paths. */
  readonly schema: object;
  /** The data in the prompt, structured, for advisors that build their own prompt. */
  readonly profile: AdvisorProfile;
}

/**
 * The part of an `AbortSignal` that advisors use, declared here so the core compiles without DOM typings.
 * A real `AbortSignal` fits.
 */
export interface AdvisorSignal {
  /** Whether the answer is not wanted any more. */
  readonly aborted: boolean;
  /** Be called when the answer is not wanted any more. */
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
  /** Stop being called. */
  removeEventListener(type: 'abort', listener: () => void): void;
}

/**
 * Something that answers an {@link AdvisorRequest}: a JSON object (or text with JSON in it) matching the schema.
 *
 * `signal` aborts when the answer is no longer wanted (the caller cancelled, or {@link AdvisorOptions.timeoutMs}
 * passed). An advisor that can stop its work should; one that ignores the signal still works, its late answer
 * is dropped.
 */
export type Advisor = (request: AdvisorRequest, signal?: AdvisorSignal) => Promise<unknown>;

/** What {@link inferWithAdvisor} returns: the mapping, and what was sent to the advisor. */
export interface AdvisedMapping extends MappingResult {
  /** Exactly what was passed to the advisor (when there was nothing to ask about, the request that would have been built). */
  readonly sent: AdvisorRequest;
  /**
   * Set when the model's advice was not used at all (it was not asked, failed, or answered something
   * unusable): why, in one sentence. The mapping is then the heuristic one. Absent when the answer was
   * checked, whether or not it changed anything.
   */
  readonly advisorError?: string;
}

/** Options of {@link inferWithAdvisor}. */
export interface AdvisorOptions extends InferOptions {
  /** Give up on the advisor after this many milliseconds and keep the heuristic (default 120000). */
  timeoutMs?: number;
  /**
   * The result of `inferTransformConfig(logs, { fixed, sampleSize })` for these same logs, when the caller
   * has it already; saves running the heuristic again.
   */
  heuristic?: MappingResult;
  /**
   * Cancel: when it aborts, the advisor is told to stop (its own `signal` aborts) and the heuristic is
   * kept with a warning, without waiting for the advisor.
   */
  signal?: AdvisorSignal;
}
