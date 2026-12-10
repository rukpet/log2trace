/**
 * Reading the advisor's answer: the answer as an object (a text is searched for JSON by `objectInText`),
 * and what the answer says about each role (a value, no opinion, or a value of the wrong shape).
 *
 * Headless: no DOM, no browser globals.
 */

import { objectInText } from '../model/json-text.ts';
import type { ProfileData } from './profile.ts';
import { MAPPING_ROLES, type MappingRole } from './types.ts';
import { LIST_ROLES, MAX_REASON_LENGTH, pathsOf, type RoleValue } from './vocabulary.ts';

/**
 * The advisor's answer as an object: an object as it is, or the first JSON object in a string (plain,
 * in a code fence, or between sentences).
 *
 * @throws {Error} When the answer is neither.
 * @internal
 */
export function parseAdvice(answer: unknown): Record<string, unknown> {
  if (typeof answer === 'object' && answer !== null && !Array.isArray(answer)) return answer as Record<string, unknown>;
  if (typeof answer === 'string') {
    const found = objectInText(answer);
    if (found) return found;
    throw new Error('the answer contains no JSON object');
  }
  throw new Error('the answer is neither an object nor text with JSON in it');
}

/** What the model said about one role: a value, or `undefined` for no opinion, or an invalid-shape message. */
export type Proposal = { readonly value: RoleValue } | { readonly invalid: string } | undefined;

export function proposalFor(answer: Record<string, unknown>, role: MappingRole): Proposal {
  if (!(role in answer) || answer[role] === undefined) return undefined;
  const raw = answer[role];
  if (LIST_ROLES.has(role)) {
    if (raw === null) return { value: null };
    const items = typeof raw === 'string' ? [raw] : raw;
    if (!Array.isArray(items) || !items.every((item) => typeof item === 'string')) return { invalid: 'it is not a list of paths' };
    const unique = [...new Set(items as string[])];
    return { value: unique.length === 0 ? null : unique };
  }
  if (raw === null) return { value: null };
  if (typeof raw !== 'string') return { invalid: 'it is not a path' };
  return { value: raw };
}

/**
 * How many field roles of the answer hold text rather than a path: a value with whitespace that is not
 * a field of the logs (a path that is merely wrong, such as `trace.identifier`, is rejected role by role).
 */
export function proseInPaths(answer: Record<string, unknown>, data: ProfileData): number {
  let roles = 0;
  for (const role of MAPPING_ROLES) {
    const proposal = proposalFor(answer, role);
    if (proposal === undefined || 'invalid' in proposal) continue;
    if (pathsOf(proposal.value).some((path) => /\s/.test(path) && !data.columns.has(path))) roles++;
  }
  return roles;
}

export function reasonFor(answer: Record<string, unknown>, role: string): string | undefined {
  const reasons = answer.reasons;
  if (typeof reasons !== 'object' || reasons === null) return undefined;
  const reason = (reasons as Record<string, unknown>)[role];
  if (typeof reason !== 'string') return undefined;
  const text = reason.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (text === '') return undefined;
  return text.length > MAX_REASON_LENGTH ? `${text.slice(0, MAX_REASON_LENGTH - 1)}…` : text;
}
