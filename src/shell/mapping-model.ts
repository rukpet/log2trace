/**
 * Shell: what the "Mapping" button and panel need to know about an applied mapping.
 *
 * Decisions only, no DOM: whether there is a button, whether it carries a marker, how the mapping is
 * written down as attributes. The element draws them; a test reads them.
 */

import type { TransformConfig } from '../core/index.ts';
import type { MappingResult } from '../core/mapping/index.ts';
import { mappingToAttributes } from '../core/mapping/describe.ts';
import { LOW_CONFIDENCE } from '../core/mapping/types.ts';

export { LOW_CONFIDENCE };

/** Whether at least one field was worked out by inference, or span kinds suggested by a model, rather than all set by the page. */
export function wasInferred(result: MappingResult): boolean {
  return result.spanKinds !== undefined || Object.values(result.choices).some((choice) => choice.source !== 'fixed' && choice.path !== null);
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

/** What "Copy as attributes" copies, and what to call it (the accessible name of the text shown when copying fails). */
export interface CopyableMapping {
  readonly text: string;
  readonly label: string;
}

/**
 * What "Copy as attributes" copies. The attributes alone, on one line, to paste into an opening tag.
 * When a model suggested span kinds those are `<span-kind-rule>` child elements, which cannot go in a
 * tag, so the text is a whole `<trace-visualizer>` element instead: the attributes in its opening tag
 * and the rules inside it, ready to paste as a unit.
 */
export function copyableMapping(result: MappingResult): CopyableMapping {
  if (result.config === null) return { text: '', label: 'Mapping attributes' };
  const rules = spanKindRuleMarkup(result);
  if (rules.length === 0) return { text: attributeString(result.config), label: 'Mapping attributes' };
  const attributes = attributeString(result.config, '\n  ');
  return { text: [`<trace-visualizer\n  ${attributes}>`, ...rules.map((rule) => `  ${rule}`), '</trace-visualizer>'].join('\n'), label: 'Mapping element' };
}

/** The accessible name of the button: it says so when the mapping has a marker. */
export function mappingButtonLabel(result: MappingResult): string {
  return needsReview(result) ? 'Mapping, has warnings or low-confidence fields' : 'Mapping';
}
