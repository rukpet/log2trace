/**
 * Status candidates for mapping inference: fields that look like an error code (zero, false or empty
 * unless something failed), never an HTTP status or a text like `OK`.
 *
 * Headless: no DOM, no browser globals.
 */

import type { Info } from './columns.ts';
import { hintOf } from './hints.ts';
import { byRank, pct, plural, type Ranked } from './scoring.ts';

export interface StatusCandidate extends Ranked {
  readonly info: Info;
  /** Share of sampled records that carry an error value. */
  readonly errorShare: number;
  readonly errorValues: number;
}

/** Same test as the transform's: a value other than 0, '0', '' and false is an error. */
function isErrorValue(value: string | number | boolean | undefined): boolean {
  return value !== undefined && value !== null && value !== 0 && value !== '0' && value !== '' && value !== false;
}

export function statusCandidates(infos: readonly Info[], records: number, taken: ReadonlySet<string>): StatusCandidate[] {
  const found: StatusCandidate[] = [];
  for (const info of infos) {
    const { p, col } = info;
    if (taken.has(p.path) || p.type === 'array' || p.timeShare >= 0.5) continue;
    let errors = 0;
    let zeros = 0;
    const values = new Set<string>();
    for (let i = 0; i < col.raw.length; i++) {
      const value = col.raw[i];
      if (isErrorValue(value)) { errors++; values.add(col.keys[i] ?? ''); }
      else if (value !== undefined) zeros++; // an explicit 0, '0', false or '': "no error" written down
    }
    if (errors === 0 || records === 0) continue;
    const errorShare = errors / records;
    // The trap: a field that is non-zero on most records marks most spans as errors. Text that is
    // there on most records (OK, INFO, a message) is never a code.
    if (errorShare > 0.5 || info.levelLike || (p.type === 'string' && p.fillRate > 0.5)) continue;
    const hint = hintOf(info.tokens, 'status');
    // Without a name that says error or code, being mostly zero is not enough: flags (`cache_hit`),
    // counters (`retries`) and sparse ids are too. Then only a field that says "no error" explicitly
    // (0, false or "") on most records, is rarely set, and holds short codes counts as an error code.
    const shortCodes = p.examples.every((example) => example.length <= 12);
    if (hint < 0.3 && (zeros / records < 0.5 || errorShare > 0.2 || (p.type === 'string' && (!shortCodes || info.freeText)))) continue;
    const typeScore = p.type === 'string' ? (shortCodes ? 0.6 : 0.25) : 1;
    const plausible = errorShare <= 0.3 ? 1 : (0.5 - errorShare) / 0.2;
    // A code field says "no error" with an explicit 0 or false; other sparse fields are simply absent.
    const score = 0.25 * typeScore + 0.2 * plausible + 0.25 * hint + 0.15 * p.fillRate + 0.15 * (zeros / records);
    found.push({ path: p.path, score, hint, order: info.order, info, errorShare, errorValues: values.size });
  }
  return found.sort(byRank);
}

export function statusReason(candidate: StatusCandidate, errorRatio?: number): string {
  const rest = candidate.info.p.type === 'boolean' ? 'true' : 'non-zero';
  let reason = `zero, false or empty in ${pct(1 - candidate.errorShare)} of records and ${rest} in the rest (${plural(candidate.errorValues, 'distinct value')})`;
  if (errorRatio !== undefined) reason += `; marks ${pct(errorRatio)} of spans as errors`;
  return reason;
}
