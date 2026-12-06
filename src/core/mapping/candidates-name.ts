/**
 * Span name candidates for mapping inference: fields that could name an operation, ranked by their
 * values. The final choice is made by a trial run (see `choose-spans.ts`).
 *
 * Headless: no DOM, no browser globals.
 */

import type { Info } from './columns.ts';
import { hintOf } from './hints.ts';
import { byRank, type Ranked } from './scoring.ts';

export interface NameCandidate extends Ranked {
  readonly info: Info;
}

export function nameCandidates(infos: readonly Info[], taken: ReadonlySet<string>, serviceDistinct: number): NameCandidate[] {
  const found: NameCandidate[] = [];
  for (const info of infos) {
    const { p } = info;
    if (taken.has(info.path) || p.type !== 'string' || p.fillRate < 0.9 || p.distinct < 2) continue;
    if (p.timeShare >= 0.5 || info.levelLike || info.ipLike || info.numericText || info.freeText) continue;
    if (!(p.distinct <= p.filled * 0.6 || p.filled < 20)) continue;
    const hint = hintOf(info.tokens, 'name');
    const score = 0.35 * (p.distinct >= serviceDistinct ? 1 : 0.3) + 0.3 * hint + 0.2 * (1 - info.idShape) + 0.15 * (p.distinct <= 200 ? 1 : 0.3);
    found.push({ path: p.path, score, hint, order: info.order, info });
  }
  return found.sort(byRank);
}
