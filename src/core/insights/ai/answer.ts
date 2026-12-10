/**
 * Reading the model's answer: a summary and finding cards, checked against the brief it was given.
 *
 * Models do not always follow a schema, so nothing is trusted: the answer may be an object or text with
 * JSON in it, a severity may be a word of its own, a span may be a ref that does not exist or is written
 * as `S6` or `[s6]`. What can be repaired is (unknown severity becomes `info`, refs are normalised), what
 * cannot is dropped (unknown refs, cards without a title), and an answer with nothing usable is an error.
 *
 * Headless: no DOM, no browser globals.
 */

import { objectInText } from '../../model/json-text.ts';
import type { SpanId } from '../../span-set.ts';
import type { InsightSeverity } from '../types.ts';
import { MAX_AI_FINDINGS, MAX_AI_SPANS, MAX_EXPLANATION, MAX_SUMMARY, MAX_TITLE } from './request.ts';
import type { AiFinding, InsightBrief, ReadAnalysis, RefSegment } from './types.ts';

/** The message of the error `readAnalysis` throws. */
export const UNREADABLE_ANSWER = "the model's answer could not be read";

/** Whitespace folded and the text cut to `max` characters; `''` for anything that is not text. */
function clean(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function severityOf(value: unknown): InsightSeverity {
  const word = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return word === 'error' || word === 'warning' ? word : 'info';
}

/** `s6` for `s6`, `S6`, `[s6]` and ` [ S06 ] `; `undefined` for anything else. */
function normalizeRef(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^\s*\[?\s*s\s*0*(\d+)\s*\]?\s*$/i.exec(value);
  return match === null ? undefined : `s${match[1]}`;
}

/** The span ids of a list of refs: unknown ones and repeats dropped, at most 20. */
function spansOf(value: unknown, refs: ReadonlyMap<string, SpanId>): SpanId[] {
  if (!Array.isArray(value)) return [];
  const ids: SpanId[] = [];
  for (const item of value as unknown[]) {
    const ref = normalizeRef(item);
    const id = ref === undefined ? undefined : refs.get(ref);
    if (id !== undefined && !ids.includes(id)) ids.push(id);
    if (ids.length === MAX_AI_SPANS) break;
  }
  return ids;
}

function answerObject(answer: unknown): Record<string, unknown> | undefined {
  if (typeof answer === 'string') return objectInText(answer);
  return typeof answer === 'object' && answer !== null && !Array.isArray(answer) ? answer as Record<string, unknown> : undefined;
}

/**
 * Read the model's answer.
 *
 * @param answer - An object, or text that holds a JSON object (plain, in a code fence, or between sentences).
 * @param brief - The brief the model was given: refs are looked up in it, and `basedOn` must be one of its findings.
 * @returns The summary and at most 6 findings with ids `ai:1`, `ai:2`, … in the order of the answer (counted after
 *   dropping the unusable ones). The text keeps refs such as `[s6]`; see {@link splitRefs}.
 * @throws {Error} When the answer is not an object, or has neither a summary nor a usable finding.
 */
export function readAnalysis(answer: unknown, brief: InsightBrief): ReadAnalysis {
  const object = answerObject(answer);
  if (object === undefined) throw new Error(UNREADABLE_ANSWER);
  // `basedOn` names a rule finding by its brief id (`r1`); the card gets the finding's own id
  const ruleIds = brief.findingIds;
  const findings: AiFinding[] = [];
  const cards: unknown[] = Array.isArray(object.findings) ? object.findings as unknown[] : [];
  for (const card of cards) {
    if (findings.length === MAX_AI_FINDINGS) break;
    if (typeof card !== 'object' || card === null || Array.isArray(card)) continue;
    const fields = card as Record<string, unknown>;
    const title = clean(fields.title, MAX_TITLE);
    if (title === '') continue;
    const spans = spansOf(fields.spans, brief.refs);
    const basedOn = typeof fields.basedOn === 'string' ? ruleIds.get(fields.basedOn.trim().toLowerCase()) : undefined;
    findings.push({
      id: `ai:${findings.length + 1}`,
      title,
      severity: severityOf(fields.severity),
      explanation: clean(fields.explanation, MAX_EXPLANATION),
      spans,
      primary: spans[0] ?? null,
      ...(basedOn === undefined ? {} : { basedOn }),
    });
  }
  const summary = clean(object.summary, MAX_SUMMARY);
  if (summary === '' && findings.length === 0) throw new Error(UNREADABLE_ANSWER);
  return { summary, findings };
}

/**
 * Cut a text at its refs, so that a panel can turn them into links. A ref is `[s6]` (any case) or one of a
 * list such as `[s1, s2]`; one that the brief does not know stays plain text, and neighbouring plain text is kept in one segment.
 *
 * @param text - A summary or an explanation.
 * @param refs - Ref → span id, from the brief.
 * @returns The segments in order; joining their `text` gives the original text back.
 */
export function splitRefs(text: string, refs: ReadonlyMap<string, SpanId>): RefSegment[] {
  const segments: RefSegment[] = [];
  let plain = '';
  const flush = (): void => {
    if (plain !== '') segments.push({ text: plain });
    plain = '';
  };
  const linkOf = (written: string): RefSegment | undefined => {
    const number = /^\s*s\s*0*(\d+)\s*$/i.exec(written);
    const ref = number === null ? undefined : `s${number[1]}`;
    const spanId = ref === undefined ? undefined : refs.get(ref);
    return ref === undefined || spanId === undefined ? undefined : { text: written, ref, spanId };
  };
  let last = 0;
  // `[s6]`, and lists such as `[s1, s2]` that models write although asked not to
  for (const match of text.matchAll(/\[\s*s\s*\d+(?:\s*,\s*s\s*\d+)*\s*\]/gi)) {
    plain += text.slice(last, match.index);
    last = match.index + match[0].length;
    const single = linkOf(match[0].slice(1, -1));
    if (single !== undefined) {
      flush();
      segments.push({ ...single, text: match[0] });
      continue;
    }
    // a list: each known ref is a link of its own, the brackets and commas stay text
    for (const part of match[0].split(/(\[|\]|\s*,\s*)/)) {
      const link = linkOf(part);
      if (link === undefined) {
        plain += part;
      } else {
        flush();
        segments.push(link);
      }
    }
  }
  plain += text.slice(last);
  flush();
  return segments;
}
