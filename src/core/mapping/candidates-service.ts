/**
 * Service candidates for mapping inference, and the parent-lookup fields that go with them: fields
 * whose values all occur among a service field's values and so can name a parent span's service.
 *
 * Headless: no DOM, no browser globals.
 */

import type { Info } from './columns.ts';
import { hintOf } from './hints.ts';
import { byRank, clamp, pct, plural, type Ranked } from './scoring.ts';

export interface LookupCandidate extends Ranked {
  readonly info: Info;
}

export interface ServiceCandidate extends Ranked {
  readonly info: Info;
  /** Fields whose values all occur among this field's values, best parent-lookup first. */
  readonly lookups: LookupCandidate[];
}

/** Fields that only take values the given field also takes: likely names of a parent span's service. */
export function lookupCandidatesFor(
  parent: Info,
  subsetsOf: ReadonlyMap<string, readonly string[]>,
  byPath: ReadonlyMap<string, Info>,
): LookupCandidate[] {
  const found: LookupCandidate[] = [];
  for (const path of subsetsOf.get(parent.path) ?? []) {
    const info = byPath.get(path);
    if (!info || info === parent) continue;
    const { p } = info;
    if (p.type !== 'string' || p.timeShare >= 0.5 || info.levelLike || info.numericText || info.ipLike || info.freeText) continue;
    if (info.idShape >= 0.8 || p.distinct < 2) continue;
    // A copy of the service itself says nothing about a parent.
    const mirrors = info.col.keys.every((key, i) => key === undefined || key === parent.col.keys[i]);
    if (mirrors && p.fillRate >= parent.p.fillRate) continue;
    const hint = hintOf(info.tokens, 'lookup');
    const coverage = clamp(p.distinct / Math.max(1, parent.p.distinct));
    // Roots have no caller, so a real lookup field is empty on at least some records.
    const score = 0.45 * hint + 0.35 * (1 - p.fillRate) + 0.2 * coverage;
    found.push({ path, score, hint, order: info.order, info });
  }
  return found.sort(byRank);
}

function serviceEligible(info: Info): boolean {
  const { p } = info;
  if (p.type !== 'string' || p.fillRate < 0.9 || p.distinct < 1) return false;
  if (p.timeShare >= 0.5 || info.levelLike || info.ipLike || info.numericText || info.freeText) return false;
  // One service in all the records is possible, but a constant is only believed if its name says service.
  if (p.distinct === 1) return hintOf(info.tokens, 'service') >= 0.5;
  return p.distinct <= 300 && (p.distinct <= p.filled * 0.5 || p.filled < 20);
}

export function serviceCandidates(
  infos: readonly Info[],
  subsetsOf: ReadonlyMap<string, readonly string[]>,
  byPath: ReadonlyMap<string, Info>,
): ServiceCandidate[] {
  const found: ServiceCandidate[] = [];
  for (const info of infos) {
    if (!serviceEligible(info)) continue;
    const lookups = lookupCandidatesFor(info, subsetsOf, byPath);
    const hint = hintOf(info.tokens, 'service');
    // Few distinct values is typical for a service; a subset-of relation is the strongest evidence.
    const cardinality = info.p.distinct === 1 ? 0.3 : clamp(1 - Math.log10(info.p.distinct) / 2.5, 0.1, 1);
    const score = 0.35 * cardinality + 0.3 * (lookups.length > 0 ? 1 : 0) + 0.2 * hint + 0.15 * (1 - info.idShape);
    found.push({ path: info.path, score, hint, order: info.order, info, lookups });
  }
  return found.sort(byRank);
}

export function serviceReason(candidate: ServiceCandidate): string {
  const { p } = candidate.info;
  let reason = `filled in ${pct(p.fillRate)} of records, ${plural(p.distinct, 'distinct value')}`;
  const lookup = candidate.lookups[0];
  if (lookup) reason += `; every value of '${lookup.path}' also occurs here, so it can name the parent service`;
  return reason;
}
