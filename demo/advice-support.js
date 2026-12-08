// Small, testable parts of the demo server's POST /api/mapping-advice route (see server.js).

/**
 * One advice request at a time. A new request does not wait for the one still running, and is not turned
 * away with a 429: the page that sends it has already given up on the old one (it switched datasets), but
 * the old socket's `close` event may arrive later than the new request. So the new request takes the
 * slot, and the old one is aborted (its `claude` process is stopped by whoever listens to its signal).
 */
export function createAdviceSlot() {
  /** @type {AbortController | null} */
  let current = null;
  return {
    /**
     * Take the slot, aborting the request that holds it.
     * @returns {{ signal: AbortSignal, release: () => void }} `release` frees the slot unless a newer request took it.
     */
    acquire() {
      current?.abort(new Error('superseded by a newer mapping request'));
      const controller = new AbortController();
      current = controller;
      return {
        signal: controller.signal,
        release() {
          if (current === controller) current = null;
        },
      };
    },
    /** Whether a request holds the slot. */
    get busy() {
      return current !== null;
    },
  };
}

/**
 * `text` cut to `limit` characters, with `…` when it was longer.
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 */
export function truncate(text, limit) {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * The lines to log when `claude` exits with an error. With `--output-format json` the reason is in the
 * JSON envelope on standard output and standard error is empty, so both are shown. They stay in the
 * terminal of the server: they can hold paths or tokens that must not go back to a page.
 * @param {string} stdout
 * @param {string} stderr
 * @param {number} [limit]
 * @returns {string[]}
 */
export function claudeFailureLines(stdout, stderr, limit = 2000) {
  const lines = [];
  if (stderr.trim() !== '') lines.push(`claude stderr: ${truncate(stderr.trim(), limit)}`);
  if (stdout.trim() !== '') lines.push(`claude stdout: ${truncate(stdout.trim(), limit)}`);
  if (lines.length === 0) lines.push('claude printed nothing on standard output or standard error');
  return lines;
}
