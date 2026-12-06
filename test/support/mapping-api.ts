/**
 * The mapping code as the element has it once its chunk has loaded: tests that call the element's
 * functions (`payloadToIndex`, `MappingState.resolve`, `advisorFor`) hand it in, as the element does.
 */

import * as mappingChunk from '../../src/element/mapping-chunk.ts';
import type { MappingApi } from '../../src/element/mapping-state.ts';

export const MAPPING_API: MappingApi = mappingChunk;
