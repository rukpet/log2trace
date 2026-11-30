/**
 * Shell: what the "Mapping" button and panel need to know about an applied mapping.
 *
 * Decisions only, no DOM: whether there is a button, whether it carries a marker, how the mapping is
 * written down as attributes. The element draws them; a test reads them.
 */

import type { MappingResult, TransformConfig } from '../core/index.ts';
import { mappingToAttributes } from '../core/index.ts';

/** An inferred choice below this confidence asks for a second look. */
export const LOW_CONFIDENCE = 0.6;

/** Whether at least one field was worked out by inference rather than set by the page. */
export function wasInferred(result: MappingResult): boolean {
  return Object.values(result.choices).some((choice) => choice.source !== 'fixed' && choice.path !== null);
}

/** Whether the mapping deserves a second look: there are warnings, or an inferred choice is not a sure one. */
export function needsReview(result: MappingResult): boolean {
  return result.warnings.length > 0
    || Object.values(result.choices).some((choice) => choice.source !== 'fixed' && choice.path !== null && choice.confidence < LOW_CONFIDENCE);
}

/** The attributes of a mapping as HTML, `name="value"` each, joined by `separator` (a space by default). */
export function attributeString(config: TransformConfig, separator = ' '): string {
  return Object.entries(mappingToAttributes(config))
    .map(([name, value]) => `${name}="${value.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"`)
    .join(separator);
}

/** The `<span-kind-rule>` elements for rules a model suggested, one per line; they go inside `<trace-visualizer>`. */
export function spanKindRuleMarkup(result: MappingResult): string[] {
  if (result.spanKinds === undefined) return [];
  const escape = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
  const lines: string[] = [];
  for (const rule of result.spanKinds.rules) {
    const entries = Object.entries(rule.match);
    if (entries.length !== 1) continue;
    const [[field, value]] = entries;
    lines.push(`<span-kind-rule match-field="${escape(field)}" match-value="${escape(value)}" kind="${escape(rule.kind)}"></span-kind-rule>`);
  }
  return lines;
}

/** What "Copy as attributes" copies: the attributes, then the `<span-kind-rule>` children a model suggested, if any. */
export function copyableMapping(result: MappingResult): string {
  if (result.config === null) return '';
  return [attributeString(result.config), ...spanKindRuleMarkup(result)].join('\n');
}

/** The accessible name of the button: it says so when the mapping has a marker. */
export function mappingButtonLabel(result: MappingResult): string {
  return needsReview(result) ? 'Mapping, has warnings or low-confidence fields' : 'Mapping';
}
