/**
 * The applied mapping: what `auto-mapping` inferred for the logs on screen, and when to infer again.
 *
 * Logs without a (complete) mapping are mapped once, on the first load, from the fields the page did
 * set. Later loads through filters or `fetchCallback` reuse that mapping, so the diagram does not change
 * under the reader, until the fields the page set change (a mapping attribute, the `config` property, a
 * `<span-kind-rule>`) or `auto-mapping` changes. Loading other data (`data-url`, `loadTraceData`,
 * `loadAndTransform`, `logData`) infers again, because a new dataset can have another shape. The
 * mapping is dropped when the next load has a full mapping, is not logs, or fails.
 *
 * No DOM here, so the rules are tested in Node.
 */

import type { MappingResult, TransformConfig } from '../core/index.ts';
import { inferTransformConfig } from '../core/index.ts';
import type { LogEntry } from '../core/config.ts';
import { attributeString, wasInferred } from '../shell/mapping-model.ts';
import type { TraceVisualizerConfig } from './config.ts';

/** The mapping could not be worked out or is missing; the message is for the status area. */
export class MappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MappingError';
  }
}

/** The transform attribute of each required field, in the order a mapping is usually written. */
const REQUIRED: ReadonlyArray<readonly [key: keyof TransformConfig, attribute: string]> = [
  ['traceIdField', 'trace-id-field'],
  ['serviceNameField', 'service-name-field'],
  ['spanNameField', 'span-name-field'],
  ['timestampField', 'timestamp-field'],
];

const TRANSFORM_KEYS: readonly (keyof TransformConfig)[] = [
  'traceIdField', 'spanNameField', 'serviceNameField', 'timestampField', 'spanGroupFields', 'endTimeField',
  'parentSpanIdField', 'parentSpanLookupFields', 'spanIdField', 'statusCodeField', 'spanKindRules', 'defaultSpanKind',
];

/** The fields of the transform that are set (an empty string or list is not set), as inference takes them. */
export function setTransformFields(config: TraceVisualizerConfig): Partial<TransformConfig> {
  const fields: Record<string, unknown> = {};
  for (const key of TRANSFORM_KEYS) {
    const value: unknown = config[key];
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) continue;
    fields[key] = value;
  }
  return fields as Partial<TransformConfig>;
}

/** Where `inferTransformConfig` came from: `heuristic` when it filled in any field, `fixed` when the page set them all. */
export function mappingSource(result: MappingResult): 'heuristic' | 'fixed' {
  return wasInferred(result) ? 'heuristic' : 'fixed';
}

/** The attributes (required ones only) that are not set yet. */
function missingAttributes(fixed: Partial<TransformConfig>): string[] {
  return REQUIRED.filter(([key]) => fixed[key] === undefined).map(([, attribute]) => attribute);
}

/**
 * The message for logs that arrived without a complete mapping and `auto-mapping` off: what is wrong,
 * and the attributes that would fix it, one per line after the first line when they could be inferred.
 */
export function missingMappingMessage(logs: readonly LogEntry[], config: TraceVisualizerConfig): string {
  const fixed = setTransformFields(config);
  const result = inferTransformConfig(logs, { fixed });
  if (result.config === null) {
    return `These look like plain logs without a complete mapping, and none could be inferred. Set ${missingAttributes(fixed).join(', ')}.`;
  }
  return `These look like plain logs without a complete mapping. Add the auto-mapping attribute, or set these attributes:\n${attributeString(result.config, '\n')}`;
}

/** The message for `auto-mapping` that found no mapping. */
function inferenceFailedMessage(result: MappingResult, fixed: Partial<TransformConfig>): string {
  const missing = missingAttributes(fixed);
  return `${result.warnings.join(' ')}${missing.length > 0 ? ` Set ${missing.join(', ')} to map the logs yourself.` : ''}`;
}

/** The mapping in use for the logs on screen, and the rule for when to work it out again. */
export class MappingState {
  private applied: MappingResult | null = null;
  private key = '';
  private stale = false;
  private readonly onChange: ((result: MappingResult | null) => void) | undefined;

  /** @param onChange - Called with the new mapping when one is applied, and with `null` when there is none any more. */
  constructor(onChange?: (result: MappingResult | null) => void) {
    this.onChange = onChange;
  }

  /** The mapping that produced the logs on screen; `null` when it was all set by the page. */
  get result(): MappingResult | null {
    return this.applied;
  }

  /** The next load works the mapping out again (`auto-mapping` or `data-url` changed). The current one stays until then. */
  invalidate(): void {
    this.stale = true;
  }

  /** The logs on screen no longer come from an inferred mapping. */
  clear(): void {
    this.stale = false;
    if (this.applied === null) return;
    this.applied = null;
    this.key = '';
    this.onChange?.(null);
  }

  /**
   * The mapping to transform `logs` with: the one applied already when the fields the page set are the
   * same, else a new inference around those fields.
   *
   * @throws {MappingError} When no mapping can be inferred.
   */
  resolve(logs: readonly LogEntry[], config: TraceVisualizerConfig): TransformConfig {
    const fixed = setTransformFields(config);
    const key = JSON.stringify(fixed);
    if (this.applied !== null && this.applied.config !== null && !this.stale && key === this.key) return this.applied.config;

    const result = inferTransformConfig(logs, { fixed });
    if (result.config === null) {
      this.clear(); // the old mapping is not what is on screen any more
      throw new MappingError(inferenceFailedMessage(result, fixed));
    }
    this.applied = result;
    this.key = key;
    this.stale = false;
    this.onChange?.(result);
    return result.config;
  }
}
