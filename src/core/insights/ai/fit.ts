/**
 * Fitting a brief under a size cap.
 *
 * A model with a small input window (the one built into Chrome) and a page that sends the brief to its own
 * server both want the brief short. The cap is on the JSON text in UTF-8 bytes. What goes first is what
 * matters least: spans from the end of the list (it is in order of importance), then the detail of the
 * findings, then the findings themselves.
 *
 * Headless: no DOM, no browser globals.
 */

import type { BriefData, BriefFinding } from './types.ts';

/** Spans are not cut below this many before the findings give up detail: the findings' primary spans come first. */
const SPAN_FLOOR = 8;
/** Findings are not dropped below this many before the spans below the floor go. */
const FINDING_FLOOR = 3;

/** The length of a string in UTF-8 bytes (no `TextEncoder`: the core compiles without DOM typings). */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i++; } // a surrogate pair is one 4-byte character
    else bytes += 3;
  }
  return bytes;
}

/**
 * The data cut down to `maxBytes`, in this order:
 *
 * 1. Spans are dropped from the end, as many as needed, but not below 8.
 * 2. If that is not enough, facts of the findings are dropped (the last fact of the last finding first), then
 *    findings from the end (not below 3); spans are then added back as far as they fit.
 * 3. Then spans below 8 go, then the remaining findings, then service names.
 *
 * A span's parent that is gone becomes `parentOutside`, and the findings lose the refs of dropped spans.
 * The result may still exceed `maxBytes` only when `maxBytes` is smaller than the figures of the trace alone.
 */
export function fitBrief(data: BriefData, maxBytes: number): BriefData {
  let findings: readonly BriefFinding[] = data.findings;
  let serviceNames = data.totals.serviceNames;
  const build = (keep: number): BriefData => {
    const kept = data.spans.slice(0, keep);
    const refs = new Set(kept.map((span) => span.ref));
    return {
      totals: serviceNames === data.totals.serviceNames ? data.totals : { ...data.totals, serviceNames },
      findings: findings.map((finding) => ({ ...finding, spans: finding.spans.filter((ref) => refs.has(ref)) })),
      spans: kept.map((span) => (span.parent === null || refs.has(span.parent) ? span : { ...span, parent: null, parentOutside: true as const })),
    };
  };
  const fits = (keep: number): boolean => utf8Length(JSON.stringify(build(keep))) <= maxBytes;
  /** The most spans that fit, given that `low` do (the size only grows with the number of spans). */
  const most = (low: number, high: number): number => {
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fits(middle)) low = middle;
      else high = middle - 1;
    }
    return low;
  };

  const total = data.spans.length;
  const floor = Math.min(SPAN_FLOOR, total);
  if (fits(floor)) return build(most(floor, total));

  const dropFact = (): boolean => {
    for (let i = findings.length - 1; i >= 0; i--) {
      if (findings[i].facts.length === 0) continue;
      findings = findings.map((finding, k) => (k === i ? { ...finding, facts: finding.facts.slice(0, -1) } : finding));
      return true;
    }
    return false;
  };
  while (!fits(floor) && dropFact()) { /* one fact at a time */ }
  while (!fits(floor) && findings.length > FINDING_FLOOR) findings = findings.slice(0, -1);
  if (fits(floor)) return build(most(floor, total));

  for (let keep = floor - 1; keep >= 0; keep--) if (fits(keep)) return build(keep);
  while (findings.length > 0) {
    findings = findings.slice(0, -1);
    if (fits(0)) return build(0);
  }
  while (serviceNames.length > 0) {
    serviceNames = serviceNames.slice(0, -1);
    if (fits(0)) break;
  }
  return build(0);
}
