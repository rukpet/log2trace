/**
 * What the stages of mapping inference share: the context they read, and the constructors for the
 * choices they record.
 *
 * Headless: no DOM, no browser globals.
 */

import type { TransformConfig } from '../config.ts';
import { emptyColumn, infoOf, type Info } from './columns.ts';
import { MAPPING_ROLES, type MappingChoice, type MappingRole } from './types.ts';

export function asList(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return typeof value === 'string' ? [value] : [...value];
}

export function emptyChoice(reason: string): MappingChoice {
  return { path: null, confidence: 0, reason, alternatives: [], source: 'heuristic' };
}

export function emptyChoices(reason: string): Record<MappingRole, MappingChoice> {
  const choices = {} as Record<MappingRole, MappingChoice>;
  for (const role of MAPPING_ROLES) choices[role] = emptyChoice(reason);
  return choices;
}

export function fixedChoice(path: string | string[]): MappingChoice {
  return { path: Array.isArray(path) ? [...path] : path, confidence: 1, reason: 'set explicitly', alternatives: [], source: 'fixed' };
}

/** Everything the stages of the inference share. */
export interface Context {
  readonly logs: readonly object[];
  readonly fixed: Partial<TransformConfig>;
  readonly infos: readonly Info[];
  readonly byPath: ReadonlyMap<string, Info>;
  readonly subsetsOf: ReadonlyMap<string, readonly string[]>;
  /** Records in the profile sample. */
  readonly sampled: number;
  /** How many records a trial run uses at most. */
  readonly limit: number;
  readonly choices: Record<MappingRole, MappingChoice>;
  readonly warnings: string[];
}

export function infoFor(ctx: Context, path: string): Info {
  return ctx.byPath.get(path) ?? infoOf(emptyColumn(path), ctx.infos.length);
}
