/**
 * Scoring helpers shared by the candidate rankers and the stages of mapping inference: ranking with
 * tie-breaks, confidence from a score and its margin, wording helpers, whether one field determines
 * another, and the runners-up of a ranking as alternatives.
 *
 * Headless: no DOM, no browser globals.
 */

import { getField } from '../transform.ts';
import type { MappingAlternative } from './types.ts';

export interface Ranked {
  readonly path: string;
  readonly score: number;
  readonly hint: number;
  readonly order: number;
}

/** Best first: higher score, then the name hint, then the shorter path, then the earlier field. */
export function byRank(a: Ranked, b: Ranked): number {
  const difference = b.score - a.score;
  if (Math.abs(difference) > 1e-9) return difference;
  if (a.hint !== b.hint) return b.hint - a.hint;
  if (a.path.length !== b.path.length) return a.path.length - b.path.length;
  return a.order - b.order;
}

export function clamp(value: number, low = 0, high = 1): number {
  return Math.max(low, Math.min(high, value));
}

/** How sure to be about the top of a ranking: its own score, and how far it is ahead of the runner-up. */
export function confidenceOf(score: number, runnerUp: number | undefined): number {
  const margin = runnerUp === undefined ? Math.min(score, 0.3) : score - runnerUp;
  let confidence = 0.3 + 0.4 * score + 0.8 * margin;
  if (runnerUp !== undefined && margin < 0.02) confidence = Math.min(confidence, 0.6);
  return round(clamp(confidence, 0.05, 0.98));
}

export function round(value: number): number {
  return Math.round(value * 100) / 100;
}

export function pct(share: number): string {
  return `${Math.round(share * 100)}%`;
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Share of rows whose second value is the most common one for their first value (1 = the first determines the second). */
export function determinedShare(first: ArrayLike<string | undefined>, second: ArrayLike<string | undefined>): number {
  const counts = new Map<string, Map<string, number>>();
  let rows = 0;
  for (let i = 0; i < first.length; i++) {
    const a = first[i];
    if (a === undefined) continue;
    rows++;
    const b = second[i] ?? '';
    let inner = counts.get(a);
    if (inner === undefined) { inner = new Map(); counts.set(a, inner); }
    inner.set(b, (inner.get(b) ?? 0) + 1);
  }
  if (rows === 0) return 0;
  let agreeing = 0;
  for (const inner of counts.values()) {
    let top = 0;
    for (const count of inner.values()) if (count > top) top = count;
    agreeing += top;
  }
  return agreeing / rows;
}

export const DETERMINED = 0.98;

export function keysOf(records: readonly object[], path: string): (string | undefined)[] {
  return records.map((record) => {
    const value = getField(record, path);
    return value === undefined || value === '' ? undefined : String(value);
  });
}

/** The runners-up of a ranking as alternatives: at most three, each below the winner's confidence. */
export function alternativesOf<T extends Ranked>(
  ranked: readonly T[],
  winnerScore: number,
  winnerConfidence: number,
  reason: (candidate: T) => string,
  path: (candidate: T) => string | string[] = (candidate) => candidate.path,
): MappingAlternative[] {
  const result: MappingAlternative[] = [];
  for (const candidate of ranked) {
    if (result.length === 3) break;
    const share = clamp(candidate.score / Math.max(winnerScore, 1e-9));
    if (share < 0.5) continue; // not a real contender
    const confidence = round(Math.min(winnerConfidence - 0.01, winnerConfidence * share * 0.95));
    result.push({ path: path(candidate), confidence: Math.max(0, confidence), reason: reason(candidate) });
  }
  return result;
}
