/**
 * Loads the mapping code (inference, advisors) when the element first needs it.
 *
 * Pages that never use `auto-mapping`, and set a complete mapping, never request it: the element only
 * calls {@link MappingLoader.load} for logs that need inference (or an inferred suggestion for the
 * message about a missing mapping), and for an element with `auto-mapping`, as a head start.
 *
 * No DOM here; the import itself can be replaced, so the rules are tested in Node.
 */

import type { MappingApi } from './mapping-state.ts';

/** The state of the mapping code: loaded or not, and a way to load it. */
export interface MappingLoader {
  /** The mapping code when it has been loaded already, else `null`. Lets a caller stay synchronous. */
  loaded(): MappingApi | null;
  /** Load the mapping code, once; calls while it loads share the request. A failure is not remembered, so a later call tries again. */
  load(): Promise<MappingApi>;
}

/** The mapping code could not be loaded (offline, blocked, or the file is not next to the element). */
export class MappingCodeError extends Error {
  override name = 'MappingCodeError';
}

/**
 * A loader around `importChunk`.
 *
 * @param importChunk - Gets the mapping code; a rejection becomes an error that says what was being loaded.
 */
export function createMappingLoader(importChunk: () => Promise<MappingApi>): MappingLoader {
  let api: MappingApi | null = null;
  let pending: Promise<MappingApi> | null = null;
  return {
    loaded: () => api,
    load() {
      pending ??= importChunk().then(
        (loaded) => {
          api = loaded;
          return loaded;
        },
        (error: unknown) => {
          pending = null;
          throw new MappingCodeError(`Could not load the log mapping code${error instanceof Error && error.message !== '' ? `: ${error.message}` : ''}`, { cause: error });
        },
      );
      return pending;
    },
  };
}

/** The element's loader: the chunk is a separate file that the bundle imports by a relative path. */
export const mappingLoader: MappingLoader = createMappingLoader(() => import('./mapping-chunk.ts'));
