/**
 * Time candidates for mapping inference: fields that parse as a time, ranked by how reliably and how
 * finely they parse.
 *
 * Headless: no DOM, no browser globals.
 */

import type { Info } from './columns.ts';
import { hintOf } from './hints.ts';
import type { TimeFormat } from './profile.ts';
import { byRank, pct, plural, type Ranked } from './scoring.ts';

const TIME_LABELS: Record<TimeFormat, string> = {
  iso: 'ISO 8601 time',
  dmy: 'day/month/year time',
  rfc: 'RFC 2822 time',
  'epoch-s': 'epoch seconds',
  'epoch-ms': 'epoch milliseconds',
  'epoch-us': 'epoch microseconds',
  'epoch-ns': 'epoch nanoseconds',
};

export interface TimeCandidate extends Ranked {
  readonly info: Info;
}

export function timeCandidates(infos: readonly Info[], minFill: number): TimeCandidate[] {
  const found: TimeCandidate[] = [];
  for (const info of infos) {
    const { p } = info;
    if (p.timeShare < 0.9 || p.fillRate < minFill || p.type === 'boolean' || p.type === 'array') continue;
    const hint = hintOf(info.tokens, 'time');
    // Seconds cannot be told from other 10-digit numbers by value; only a time-like name vouches for them.
    if (p.timeFormat === 'epoch-s' && hint < 0.5) continue;
    const resolution = Math.min(1, p.distinct / Math.max(1, p.filled));
    const score = p.timeShare * (0.55 + 0.45 * resolution) * (p.timeFormat === 'epoch-s' ? 0.7 : 1);
    found.push({ path: p.path, score, hint, order: info.order, info });
  }
  return found.sort(byRank);
}

export function timeReason(info: Info): string {
  const { p } = info;
  const format = p.timeFormat ? TIME_LABELS[p.timeFormat] : 'time';
  return `${pct(p.timeShare)} of records parse as ${format}, ${plural(p.distinct, 'distinct value')}`
    + (p.timeResolution ? ` (down to the ${p.timeResolution})` : '');
}
