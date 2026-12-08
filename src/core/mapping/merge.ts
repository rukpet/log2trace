/**
 * Merging what validation accepted into the heuristic result: accepted roles get `source: 'model'`,
 * the old choice becomes an alternative, and the quality and warnings are recomputed for a changed mapping.
 *
 * Headless: no DOM, no browser globals.
 */

import { assessMapping } from './assess.ts';
import type { Accepted, Verdict } from './validate.ts';
import type { MappingAlternative, MappingChoice, MappingResult } from './types.ts';
import { sameValue } from './vocabulary.ts';

/** Confidence given to a role the model changed after the trial run accepted it. */
const MODEL_CONFIDENCE = 0.7;

function choiceFrom(old: MappingChoice, accepted: Accepted): MappingChoice {
  const confirmed = sameValue(old.path, accepted.value);
  if (confirmed) {
    // the model's own reason, as it answered; the heuristic's is in the heuristic's result
    return { ...old, source: 'model', reason: accepted.reason ?? old.reason };
  }
  const demoted: MappingAlternative[] = old.path === null ? [] : [{ path: old.path, confidence: old.confidence, reason: old.reason }];
  return {
    path: accepted.value,
    confidence: MODEL_CONFIDENCE,
    reason: accepted.reason ?? (accepted.value === null ? 'the model found no field for this role' : 'suggested by the model'),
    alternatives: [...demoted, ...old.alternatives].slice(0, 3),
    source: 'model',
  };
}

export function merge(logs: readonly object[], heuristic: MappingResult, verdict: Verdict, sampleSize: number): MappingResult {
  const choices = { ...heuristic.choices };
  for (const [role, accepted] of verdict.accepted) choices[role] = choiceFrom(choices[role], accepted);

  let config = verdict.config;
  if (config !== null && verdict.rules.length > 0) config = { ...config, spanKindRules: verdict.rules };
  const result: MappingResult = { config, choices, quality: heuristic.quality, warnings: [...heuristic.warnings] };

  const changed = config !== null && JSON.stringify(config) !== JSON.stringify(heuristic.config);
  if (config !== null && changed) {
    const assessed = assessMapping(logs, config, { sampleSize });
    result.quality = assessed.quality;
    // Warnings from the trial run are recomputed for the new mapping; the ones inference raised on its own stay.
    const oldAssessment = heuristic.config === null ? [] : assessMapping(logs, heuristic.config, { sampleSize }).warnings;
    const timestampChanged = config.timestampField !== heuristic.config?.timestampField;
    const own = heuristic.warnings.filter((w) => !oldAssessment.includes(w) && !(timestampChanged && w.startsWith('timestamp-field')));
    result.warnings = [...own, ...assessed.warnings];
  }
  if (verdict.rules.length > 0 && config !== null) {
    result.spanKinds = {
      rules: verdict.rules,
      reason: verdict.rulesReason ?? 'span kinds suggested by the model from the values of a categorical field',
      source: 'model',
    };
  }
  result.warnings.push(...verdict.notes);
  return result;
}
