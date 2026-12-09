/**
 * Loads a chunk of the element's code (the mapping inference, a view, the filter bar) from a file of its own
 * when the element first needs it.
 *
 * The element is one file that works alone; code that only some pages use sits in files next to it and is
 * imported by a relative path (see the chunk table in `build/chunks.js`). This loader is the same for all of
 * them: it imports once however often it is asked, and it does not remember a failure, so a page that was
 * offline for a moment can try again.
 *
 * No DOM here; the import itself can be replaced, so the rules are tested in Node.
 */

/** The state of a chunk: loaded or not, and a way to load it. */
export interface ChunkLoader<T> {
  /** The chunk's exports when it has been loaded already, else `null`. Lets a caller stay synchronous. */
  loaded(): T | null;
  /** Load the chunk, once; calls while it loads share the request. A failure is not remembered, so a later call tries again. */
  load(): Promise<T>;
}

/** A chunk could not be loaded (offline, blocked, or the file is not next to the element). */
export class ChunkLoadError extends Error {
  override name = 'ChunkLoadError';

  /**
   * @param what - What was being loaded, as the message says it: "Could not load the `what`".
   * @param cause - The rejection of the import; its message, when it has one, is appended.
   */
  constructor(what: string, cause: unknown) {
    super(`Could not load the ${what}${cause instanceof Error && cause.message !== '' ? `: ${cause.message}` : ''}`, { cause });
  }
}

/**
 * A loader around `importChunk`.
 *
 * @param importChunk - Gets the chunk's exports; a rejection becomes a {@link ChunkLoadError} that says what was being loaded.
 * @param what - Names the chunk in that error, such as `log mapping code`.
 * @param makeError - Builds the error for a rejection; a subclass of {@link ChunkLoadError} lets callers tell the chunks apart. Defaults to `ChunkLoadError` itself.
 */
export function createChunkLoader<T>(
  importChunk: () => Promise<T>,
  what: string,
  makeError: (what: string, cause: unknown) => ChunkLoadError = (message, cause) => new ChunkLoadError(message, cause),
): ChunkLoader<T> {
  let chunk: T | null = null;
  let pending: Promise<T> | null = null;
  return {
    loaded: () => chunk,
    load() {
      pending ??= importChunk().then(
        (exports) => {
          chunk = exports;
          return exports;
        },
        (error: unknown) => {
          pending = null;
          throw makeError(what, error);
        },
      );
      return pending;
    },
  };
}
