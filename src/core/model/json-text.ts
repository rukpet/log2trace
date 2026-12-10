/**
 * Reading a model's answer: the first JSON object in a text that may be fenced or surrounded by prose.
 *
 * Headless: no DOM, no browser globals.
 */

/** Longest answer text that is searched for a JSON object; a longer one is cut (the scan below is not linear). */
const MAX_ANSWER_LENGTH = 64 * 1024;
/** At most this many balanced `{…}` spans of an answer are tried as JSON. */
const MAX_PARSE_ATTEMPTS = 32;

/**
 * Parse the first JSON object in a text that may be fenced or surrounded by prose: the whole text, a
 * code fence, or a balanced `{…}` between sentences. Text longer than 64 KiB is cut first.
 *
 * @returns The object, or `undefined` when the text holds none (an array or a scalar is not an object).
 */
export function objectInText(full: string): Record<string, unknown> | undefined {
  const text = full.length > MAX_ANSWER_LENGTH ? full.slice(0, MAX_ANSWER_LENGTH) : full;
  const tryParse = (candidate: string): Record<string, unknown> | undefined => {
    try {
      const value: unknown = JSON.parse(candidate);
      return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    } catch {
      return undefined;
    }
  };
  const whole = tryParse(text.trim());
  if (whole) return whole;
  for (const fence of text.matchAll(/```[a-zA-Z]*\s*([\s\S]*?)```/g)) {
    const found = tryParse(fence[1].trim());
    if (found) return found;
  }
  // Prose around an object: one pass pairs every '{' with its '}' (braces inside strings do not count),
  // then the pairs are tried from the earliest start. Linear scan, and a bounded number of parses.
  const pairs: [start: number, end: number][] = [];
  const open: number[] = [];
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') open.push(i);
    else if (ch === '}' && open.length > 0) pairs.push([open.pop() as number, i]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  for (const [start, end] of pairs.slice(0, MAX_PARSE_ATTEMPTS)) {
    const found = tryParse(text.slice(start, end + 1));
    if (found) return found;
  }
  return undefined;
}
