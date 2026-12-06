/**
 * log2trace-ui/mapping: working out how raw logs map to spans.
 *
 * Looks at the records themselves and finds the fields of a `TransformConfig`
 * (`inferTransformConfig`), checks a mapping on a sample (`assessMapping`), explains and writes it down
 * (`describeMapping`, `mappingToAttributes`) and can let a language model refine it
 * (`inferWithAdvisor`, `urlAdvisor`, `chromeAdvisor`). It is a separate entry because it is the larger
 * half of the headless code: `log2trace-ui/core` does not carry it, so showing traces or transforming
 * logs with a mapping you wrote costs nothing for it. Nothing here touches the DOM or any browser
 * global at import time, so it loads in Node, in a Worker and in a test.
 *
 * ```ts
 * import { transformLogs } from 'log2trace-ui/core';
 * import { inferTransformConfig } from 'log2trace-ui/mapping';
 *
 * const { config } = inferTransformConfig(logs);
 * if (config !== null) transformLogs(logs, config);
 * ```
 *
 * The package root re-exports only the types of this entry (and `MAPPING_ROLES`): the `<trace-visualizer>`
 * element loads this code as a separate file when `auto-mapping` needs it, so the root does not carry it.
 * Import the functions from `log2trace-ui/mapping`.
 *
 * @module log2trace-ui/mapping
 */

export { inferTransformConfig } from './infer.ts';
export { MAPPING_ROLES } from './types.ts';
export type { MappingRole, MappingSource, MappingAlternative, MappingChoice, MappingResult, InferOptions } from './types.ts';
export { profileLogs } from './profile.ts';
export type { LogProfile, FieldProfile, FieldType, SubsetRelation, TimeFormat, TimeResolution } from './profile.ts';
export { assessMapping } from './assess.ts';
export type { MappingQuality, MappingAssessment } from './assess.ts';
export { describeMapping, mappingToAttributes } from './describe.ts';
export { inferWithAdvisor } from './advice.ts';
export type { Advisor, AdvisorSignal, AdvisedMapping, AdvisorRequest, AdvisorProfile, AdvisorField, AdvisorDraftRole, AdvisorKindSuggestion, AdvisorOptions } from './advisor-types.ts';
export { urlAdvisor, chromeAdvisor } from './advisors.ts';
export type { UrlAdvisorOptions, AdvisorFetch, AdvisorResponse } from './advisors.ts';
