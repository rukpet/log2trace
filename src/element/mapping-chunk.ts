/**
 * The mapping code the element loads on demand: what `MappingApi` names, and nothing else.
 *
 * This file is the entry of the lazy chunk (`mapping-loader.ts` imports it with `import()`), so
 * everything it reaches is in that chunk and not in the element's own file. Import the modules
 * directly, not `core/mapping/index.ts`, so the chunk holds only what the element calls.
 */

export { inferTransformConfig } from '../core/mapping/infer.ts';
export { inferWithAdvisor } from '../core/mapping/advice.ts';
export { chromeAdvisor, urlAdvisor } from '../core/mapping/advisors.ts';
// Only needed once a mapping was inferred (the panel, the attributes to copy or set), so they wait here too.
export { describeMapping } from '../core/mapping/describe.ts';
export { attributeString, copyableMapping } from '../shell/mapping-model.ts';
