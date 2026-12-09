/**
 * Shell: what the "Mapping" button and panel need to know about an applied mapping.
 *
 * Decisions only, no DOM: whether there is a button and whether it carries a marker. The element draws
 * them; a test reads them. How a mapping is written down as attributes is in `mapping-copy.ts`.
 */

import type { MappingResult } from '../core/mapping/index.ts';
import { LOW_CONFIDENCE } from '../core/mapping/types.ts';

export { LOW_CONFIDENCE };

/** Whether at least one field was worked out by inference, or span kinds suggested by a model, rather than all set by the page. */
export function wasInferred(result: MappingResult): boolean {
  return result.spanKinds !== undefined || Object.values(result.choices).some((choice) => choice.source !== 'fixed' && choice.path !== null);
}

/** Whether the mapping deserves a second look: there are warnings, or an inferred choice is not a sure one. */
export function needsReview(result: MappingResult): boolean {
  return result.warnings.length > 0
    || Object.values(result.choices).some((choice) => choice.source !== 'fixed' && choice.path !== null && choice.confidence < LOW_CONFIDENCE);
}

/** The accessible name of the button: it says so when the mapping has a marker. */
export function mappingButtonLabel(result: MappingResult): string {
  return needsReview(result) ? 'Mapping, has warnings or low-confidence fields' : 'Mapping';
}
