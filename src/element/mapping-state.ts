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

import type { TransformConfig } from '../core/index.ts';
import type { Advisor, MappingResult } from '../core/mapping/index.ts';
import { MAPPING_ROLES } from '../core/mapping/types.ts';
import type { LogEntry } from '../core/config.ts';
import { wasInferred } from '../shell/mapping-model.ts';
import type { TraceVisualizerConfig } from './config.ts';

/**
 * The part of the mapping code the element calls. It is loaded on demand (see `mapping-loader.ts`) and
 * handed to the functions here, so that this file, and with it the element, carries none of the
 * inference. That includes what only runs once a mapping was inferred: its description for the panel
 * and the attributes that write it down. Only the roles (small) are imported directly.
 */
export type MappingApi =
  & Pick<typeof import('../core/mapping/index.ts'), 'inferTransformConfig' | 'inferWithAdvisor' | 'chromeAdvisor' | 'urlAdvisor' | 'describeMapping'>
  & Pick<typeof import('../shell/mapping-model.ts'), 'attributeString' | 'copyableMapping'>;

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

/** The configuration fields that say how logs map to spans. */
export const TRANSFORM_KEYS: readonly (keyof TransformConfig)[] = [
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

/**
 * Where the mapping came from: `model` when a language model's suggestion was accepted for any field or
 * for span kinds, else `heuristic` when inference filled in any field, `fixed` when the page set them all.
 */
export function mappingSource(result: MappingResult): 'model' | 'heuristic' | 'fixed' {
  if (result.spanKinds?.source === 'model' || Object.values(result.choices).some((choice) => choice.source === 'model')) return 'model';
  return wasInferred(result) ? 'heuristic' : 'fixed';
}

/**
 * The advisor the `mapping-advisor` attribute asks for, or `undefined` when there is none. It counts only
 * together with `auto-mapping`. `chrome` is the model built into Chrome, any other value a URL.
 */
export function advisorFor(config: TraceVisualizerConfig, api: MappingApi): Advisor | undefined {
  const value = config.mappingAdvisor?.trim();
  if (config.autoMapping !== true || value === undefined || value === '') return undefined;
  return value === 'chrome' ? api.chromeAdvisor() : api.urlAdvisor(value);
}

/**
 * Whether `auto-mapping` has something left to work out for logs: any of the roles inference decides
 * is not set, or a `mapping-advisor` could still suggest the span kinds (none are set). Without
 * `auto-mapping` the page's mapping is used as it is, so this is `false`.
 */
export function needsInference(config: TraceVisualizerConfig): boolean {
  if (config.autoMapping !== true) return false;
  if (!allRolesSet(config)) return true;
  const fixed = setTransformFields(config);
  const advisor = config.mappingAdvisor?.trim();
  return advisor !== undefined && advisor !== '' && fixed.spanKindRules === undefined;
}

/** Whether the page set a field for each of the 7 mapping roles. */
export function allRolesSet(config: TraceVisualizerConfig): boolean {
  const fixed = setTransformFields(config);
  return MAPPING_ROLES.every((role) => fixed[role] !== undefined);
}

/** The attributes (required ones only) that are not set yet. */
function missingAttributes(fixed: Partial<TransformConfig>): string[] {
  return REQUIRED.filter(([key]) => fixed[key] === undefined).map(([, attribute]) => attribute);
}

/**
 * The message for logs that arrived without a complete mapping and `auto-mapping` off: what is wrong,
 * and the attributes that would fix it, one per line after the first line when they could be inferred.
 */
export function missingMappingMessage(logs: readonly LogEntry[], config: TraceVisualizerConfig, api: MappingApi): string {
  const fixed = setTransformFields(config);
  const result = api.inferTransformConfig(logs, { fixed });
  if (result.config === null) {
    return `These look like plain logs without a complete mapping, and none could be inferred. Set ${missingAttributes(fixed).join(', ')}.`;
  }
  return `These look like plain logs without a complete mapping. Add the auto-mapping attribute, or set these attributes:\n${api.attributeString(result.config, '\n')}`;
}

/**
 * The message for logs without a complete mapping and `auto-mapping` off when the mapping code could not
 * be loaded: the attributes still missing, without suggested fields.
 */
export function missingMappingFallback(config: TraceVisualizerConfig): string {
  return `These look like plain logs without a complete mapping. Add the auto-mapping attribute, or set ${missingAttributes(setTransformFields(config)).join(', ')}.`;
}

/** The message for `auto-mapping` that found no mapping. */
function inferenceFailedMessage(result: MappingResult, fixed: Partial<TransformConfig>): string {
  const missing = missingAttributes(fixed);
  return `${result.warnings.join(' ')}${missing.length > 0 ? ` Set ${missing.join(', ')} to map the logs yourself.` : ''}`;
}

/** How the state asks a language model to refine a mapping, and what to do with the answer. */
export interface MappingRefinement {
  /** The current configuration of the element: the fields the page set and `mapping-advisor`. */
  config(): TraceVisualizerConfig;
  /** Show these logs again with a refined mapping: the model's answer changed the config. */
  refined(logs: LogEntry[], config: TransformConfig): void;
  /**
   * The model's answer was handled: `result` is the mapping in use now, `changed` whether its config
   * changed, `error` why the answer could not be used at all (failed, unusable, or not asked).
   */
  advised?(result: MappingResult, outcome: { changed: boolean; error?: string }): void;
  /** Replaces {@link advisorFor}; for tests. */
  advisor?(config: TraceVisualizerConfig): Advisor | undefined;
}

/**
 * What changed in the applied mapping: `applied` is a new mapping (or a refined config) the page is told
 * about with `mapping-applied`; `updated` is the same config with different reasons or warnings.
 */
export type MappingChange = 'applied' | 'updated';

/** The mapping in use for the logs on screen, and the rule for when to work it out again. */
export class MappingState {
  private applied: MappingResult | null = null;
  /**
   * The inference result {@link applied} grew from, before any advisor: what a new advisor is asked about
   * and what is restored when `mapping-advisor` goes away. Never changed by an advisor's answer.
   */
  private heuristic: MappingResult | null = null;
  /** The mapping code of the latest inference, which a new question to a model is asked with. */
  private code: MappingApi | null = null;
  private key = '';
  private stale = false;
  /** Bumped by everything that makes a pending advisor answer out of date. */
  private generation = 0;
  /** Cancels the question to the language model that is still on its way, if any. */
  private pending: AbortController | null = null;
  /** The logs of the latest load that used the mapping, which a refined mapping is applied to. */
  private latest: LogEntry[] = [];
  private readonly onChange: ((result: MappingResult | null, change: MappingChange) => void) | undefined;
  private readonly refinement: MappingRefinement | undefined;

  /**
   * @param onChange - Called with the new mapping when one is applied or refined, and with `null` when there is none any more.
   * @param refinement - With it, a new inference is followed by a question to the language model of `mapping-advisor`, if any.
   */
  constructor(onChange?: (result: MappingResult | null, change: MappingChange) => void, refinement?: MappingRefinement) {
    this.onChange = onChange;
    this.refinement = refinement;
  }

  /** The mapping that produced the logs on screen; `null` when it was all set by the page. */
  get result(): MappingResult | null {
    return this.applied;
  }

  /** The mapping code {@link result} was inferred with: set whenever `result` is, so describing it needs no load. */
  get api(): MappingApi | null {
    return this.code;
  }

  /** The next load works the mapping out again (`auto-mapping` or `data-url` changed). The current one stays until then. */
  invalidate(): void {
    this.stale = true;
    this.generation++; // an answer still on its way is for the old data
    this.cancelPending();
  }

  /**
   * `mapping-advisor` changed: ask the new advisor about the logs on screen, around the heuristic mapping
   * (not the one an earlier advisor left), without inferring again. With no usable mapping yet this is
   * {@link invalidate}: the next load asks.
   */
  reconsult(): void {
    const heuristic = this.heuristic;
    if (heuristic === null || heuristic.config === null || this.applied === null || this.stale || this.refinement === undefined || this.code === null) {
      this.invalidate();
      return;
    }
    this.generation++; // an answer still on its way is for the old advisor
    this.cancelPending();
    this.consult(heuristic, setTransformFields(this.refinement.config()), this.code);
  }

  /**
   * `mapping-advisor` was removed: the model's answer no longer counts, so the heuristic mapping is back
   * on screen (the logs are indexed again when its config differs, `mapping-applied` follows). With no
   * usable mapping yet this is {@link invalidate}.
   */
  restoreHeuristic(): void {
    const heuristic = this.heuristic;
    if (heuristic === null || heuristic.config === null || this.applied === null || this.stale) {
      this.invalidate();
      return;
    }
    this.generation++; // an answer still on its way is for the advisor that is gone
    this.cancelPending();
    this.settle(heuristic);
  }

  /**
   * Drop a model's answer still on its way (the element left the document) and stop the request. The
   * mapping stays as it is, so a later load reuses it instead of inferring and asking again.
   */
  cancel(): void {
    this.generation++;
    this.cancelPending();
  }

  /** The logs on screen no longer come from an inferred mapping. */
  clear(): void {
    this.stale = false;
    this.generation++;
    this.cancelPending();
    this.latest = []; // the raw logs of the last load are not kept alive by the state
    if (this.applied === null) return;
    this.applied = null;
    this.heuristic = null;
    this.code = null;
    this.key = '';
    this.onChange?.(null, 'applied');
  }

  /**
   * The mapping to transform `logs` with: the one applied already when the fields the page set are the
   * same, else a new inference around those fields, with the loaded mapping code `api`.
   *
   * @throws {MappingError} When no mapping can be inferred.
   */
  resolve(logs: readonly LogEntry[], config: TraceVisualizerConfig, api: MappingApi): TransformConfig {
    const fixed = setTransformFields(config);
    const key = JSON.stringify(fixed);
    if (this.applied !== null && this.applied.config !== null && !this.stale && key === this.key) {
      this.latest = logs as LogEntry[]; // a model's answer still on its way is applied to the newest logs
      return this.applied.config;
    }

    const result = api.inferTransformConfig(logs, { fixed });
    if (result.config === null) {
      this.clear(); // the old mapping is not what is on screen any more
      throw new MappingError(inferenceFailedMessage(result, fixed));
    }
    this.applied = result;
    this.heuristic = result;
    this.code = api;
    this.key = key;
    this.stale = false;
    this.latest = logs as LogEntry[];
    this.generation++;
    this.cancelPending(); // the answer for the previous inference is of no use
    this.onChange?.(result, 'applied');
    this.consult(result, fixed, api);
    return result.config;
  }

  /**
   * Ask the language model to refine a mapping that was just inferred, once. The heuristic mapping is on
   * screen meanwhile. The answer is dropped if anything made it stale (another load, the fields the page
   * set or `mapping-advisor` changed, `auto-mapping` turned off); otherwise a failure adds a warning and
   * an accepted suggestion replaces the mapping (and rebuilds the trace when the config changed).
   */
  private consult(heuristic: MappingResult, fixed: Partial<TransformConfig>, api: MappingApi): void {
    const refinement = this.refinement;
    if (refinement === undefined) return;
    const config = refinement.config();
    let advisor: Advisor | undefined;
    try {
      advisor = refinement.advisor !== undefined ? refinement.advisor(config) : advisorFor(config, api);
    } catch {
      return;
    }
    if (advisor === undefined) return;
    const generation = this.generation;
    const logs = this.latest;
    const spec = config.mappingAdvisor;
    const asked = JSON.stringify(setTransformFields(config));
    const controller = new AbortController();
    this.pending = controller;
    void api.inferWithAdvisor(logs, advisor, { fixed, heuristic, signal: controller.signal }).then((merged) => {
      if (this.pending === controller) this.pending = null;
      const now = refinement.config();
      const wanted = generation === this.generation && this.heuristic === heuristic
        && now.autoMapping === true && now.mappingAdvisor === spec && JSON.stringify(setTransformFields(now)) === asked;
      if (!wanted) return;
      const changed = this.settle({ config: merged.config, choices: merged.choices, quality: merged.quality, warnings: merged.warnings, ...(merged.spanKinds ? { spanKinds: merged.spanKinds } : {}) });
      if (this.applied !== null) refinement.advised?.(this.applied, { changed, ...(merged.advisorError !== undefined ? { error: merged.advisorError } : {}) });
    });
  }

  /** Abort the advisor's request or session, so that it stops working for an answer nobody waits for. */
  private cancelPending(): void {
    const controller = this.pending;
    this.pending = null;
    controller?.abort();
  }

  /** Take the advisor's merged mapping as the applied one; whether the config changed. */
  private settle(result: MappingResult): boolean {
    const before = this.applied;
    if (before === null || result.config === null) return false;
    const configChanged = JSON.stringify(result.config) !== JSON.stringify(before.config);
    if (!configChanged && JSON.stringify([result.choices, result.warnings, result.spanKinds]) === JSON.stringify([before.choices, before.warnings, before.spanKinds])) return false;
    this.applied = result;
    this.onChange?.(result, configChanged ? 'applied' : 'updated');
    if (configChanged) this.refinement?.refined(this.latest, result.config);
    return configChanged;
  }
}
