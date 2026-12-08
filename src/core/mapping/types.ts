/**
 * The public vocabulary of mapping inference: the roles a mapping is made of, and the shape of what
 * {@link inferTransformConfig} answers with.
 *
 * Headless: no DOM, no browser globals.
 */

import type { SpanKindRule, TransformConfig } from '../config.ts';
import type { MappingQuality } from './assess.ts';

/** The parts of a mapping that inference decides, one per field of a {@link TransformConfig} that has a meaning to infer. */
export type MappingRole =
  | 'traceIdField' | 'serviceNameField' | 'spanNameField' | 'timestampField'
  | 'spanGroupFields' | 'parentSpanLookupFields' | 'statusCodeField';

/** All roles, in the order the mapping is usually written. */
export const MAPPING_ROLES: readonly MappingRole[] = [
  'traceIdField', 'serviceNameField', 'spanNameField', 'timestampField',
  'spanGroupFields', 'parentSpanLookupFields', 'statusCodeField',
];

/** An inferred choice below this confidence asks for a second look. */
export const LOW_CONFIDENCE = 0.6;

/** Where a choice came from: set by the caller, worked out by the heuristics, or suggested by a model. */
export type MappingSource = 'fixed' | 'heuristic' | 'model';

/** A field that was considered for a role and not chosen. */
export interface MappingAlternative {
  /** The field (a list for `spanGroupFields` and `parentSpanLookupFields`). */
  path: string | string[];
  /** How sure the inference would have been about it, 0..1; below the chosen field's. */
  confidence: number;
  /** Why it fits, in one sentence. */
  reason: string;
}

/** The decision for one role. */
export interface MappingChoice {
  /** The field; a list for `spanGroupFields` and `parentSpanLookupFields`; `null` when an optional role has no fit. */
  path: string | string[] | null;
  /** How sure the inference is, 0..1. Close competitors lower it. */
  confidence: number;
  /** Why this field, in one plain sentence. */
  reason: string;
  /** The runners-up, best first, at most three. */
  alternatives: MappingAlternative[];
  /** Who made the decision. */
  source: MappingSource;
}

/** The outcome of {@link inferTransformConfig}. */
export interface MappingResult {
  /** The mapping, ready for `transformLogs`; `null` when trace, service, span name or timestamp could not be inferred. */
  config: TransformConfig | null;
  /** The decision, confidence and reason for each of the {@link MAPPING_ROLES}. */
  choices: Record<MappingRole, MappingChoice>;
  /** How the mapping performed in a trial run; `null` when there is no config. */
  quality: MappingQuality | null;
  /** Things worth a second look, in plain English (a status field that marks every span as an error, unparsed times). */
  warnings: string[];
  /**
   * Span kind rules a language model suggested and validation accepted (see `inferWithAdvisor`); they are
   * also in `config.spanKindRules`. Heuristic inference never sets this.
   */
  spanKinds?: {
    /** The rules, one field and value each. */
    rules: SpanKindRule[];
    /** Why, in the model's words. */
    reason: string;
    /** Always `model` today. */
    source: MappingSource;
  };
}

/** Options of {@link inferTransformConfig}. */
export interface InferOptions {
  /** Fields that are already decided. They are copied into the config unchanged and the rest is inferred around them. */
  fixed?: Partial<TransformConfig>;
  /**
   * How many records inference looks at (default 2000): the field profile reads that many records spread
   * over the input, and trial runs use whole traces up to that many records. When the input is larger,
   * `quality.sampled` is `true`.
   */
  sampleSize?: number;
}
