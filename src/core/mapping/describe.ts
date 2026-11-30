/**
 * What to tell the user about a mapping, as data, and how to write a mapping down.
 *
 * {@link describeMapping} turns a {@link MappingResult} into the same {@link InfoModel} that
 * `describeSpan` produces, so the detail panel renders it like a span. {@link mappingToAttributes}
 * gives the element attributes that reproduce a config, for pinning an inferred mapping in the markup.
 *
 * Headless: no DOM, no browser globals.
 */

import type { TransformConfig } from '../config.ts';
import type { InfoGroup, InfoModel, InfoRow, InfoSection } from '../describe.ts';
import { MAPPING_ROLES, type MappingChoice, type MappingResult, type MappingRole } from './infer.ts';

const ROLE_LABELS: Record<MappingRole, string> = {
  traceIdField: 'Trace id',
  serviceNameField: 'Service',
  spanNameField: 'Span name',
  timestampField: 'Timestamp',
  spanGroupFields: 'Span grouping',
  parentSpanLookupFields: 'Parent lookup',
  statusCodeField: 'Status code',
};

const SOURCE_LABELS = { fixed: 'set explicitly', heuristic: 'inferred', model: 'suggested by a model' } as const;

/** An inferred choice below this confidence asks for a second look. */
export const LOW_CONFIDENCE = 0.6;

function pathText(path: string | string[] | null): string {
  if (path === null) return 'not set';
  return typeof path === 'string' ? path : path.join(', ');
}

function percent(share: number): string {
  return `${Math.round(share * 100)}%`;
}

/**
 * One role: the field, why, and who chose it. The heuristic's choices show what a model's answer has
 * (a field and a reason), so the two read alike; its scores and runners-up stay in the data only.
 */
function groupOf(role: MappingRole, choice: MappingChoice): InfoGroup {
  const rows: InfoRow[] = [['Field', pathText(choice.path)], ['Why', choice.reason]];
  // the one thing the score still says: a choice worth a second look (the Mapping button marks it too)
  const unsure = choice.source !== 'fixed' && choice.path !== null && choice.confidence < LOW_CONFIDENCE;
  return { title: ROLE_LABELS[role], aside: `${SOURCE_LABELS[choice.source]}${unsure ? ', worth checking' : ''}`, rows };
}

/**
 * Describe an inferred mapping for display: which field was chosen for each role, who chose it and
 * why, how the mapping performed in a trial run and the warnings.
 *
 * The model has a Fields section with one group per role (in the order of {@link MAPPING_ROLES}), a
 * Quality section when there is a trial run, and a Warnings section when there is anything to warn
 * about. Its status is `error` when no mapping could be inferred and `ok` when there are no warnings.
 *
 * @param result - What {@link inferTransformConfig} returned.
 * @returns A model for the detail panel; never `null`.
 */
export function describeMapping(result: MappingResult): InfoModel {
  const choices = MAPPING_ROLES.map((role) => [role, result.choices[role]] as const);
  const set = choices.filter(([, choice]) => choice.path !== null).length;
  const sections: InfoSection[] = [{
    title: 'Fields',
    badge: set,
    groups: choices.map(([role, choice]) => groupOf(role, choice)),
  }];

  if (result.spanKinds !== undefined && result.spanKinds.rules.length > 0) {
    const { rules, reason, source } = result.spanKinds;
    sections.push({
      title: 'Span kinds',
      badge: rules.length,
      groups: [{
        title: 'Span kind rules',
        aside: SOURCE_LABELS[source],
        rows: [
          ['Why', reason],
          ...rules.map((rule): InfoRow => [Object.entries(rule.match).map(([path, value]) => `${path} = ${value}`).join(', '), rule.kind]),
        ],
      }],
    });
  }

  const { quality } = result;
  if (quality) {
    const roots = Number.isInteger(quality.rootsPerTrace) ? String(quality.rootsPerTrace) : quality.rootsPerTrace.toFixed(1);
    sections.push({
      title: 'Quality',
      rows: [
        ['Records', quality.sampled ? `${quality.records} (a sample of whole traces)` : String(quality.records)],
        ['Spans', String(quality.spans)],
        ['Traces', String(quality.traces)],
        ['Roots per trace', roots],
        ['Unparsed times', String(quality.unparsedTimestamps)],
        ['Errors', percent(quality.errorRatio)],
      ],
    });
  }
  if (result.warnings.length > 0) {
    sections.push({
      title: 'Warnings',
      badge: result.warnings.length,
      rows: result.warnings.map((warning): InfoRow => ['Warning', warning]),
    });
  }

  const fixedCount = choices.filter(([, choice]) => choice.source === 'fixed' && choice.path !== null).length;
  const subtitle = result.config === null
    ? 'No mapping could be inferred'
    : `${set - fixedCount} of ${MAPPING_ROLES.length} fields inferred${fixedCount > 0 ? `, ${fixedCount} set explicitly` : ''}`;
  return {
    title: 'Mapping',
    subtitle,
    ...(result.config === null ? { status: 'error' as const } : result.warnings.length === 0 ? { status: 'ok' as const } : {}),
    sections,
  };
}

/** The attribute that sets each field of a {@link TransformConfig} on `<trace-visualizer>`. */
const ATTRIBUTES: readonly (readonly [key: keyof TransformConfig, attribute: string])[] = [
  ['traceIdField', 'trace-id-field'],
  ['spanGroupFields', 'span-group-fields'],
  ['spanNameField', 'span-name-field'],
  ['serviceNameField', 'service-name-field'],
  ['timestampField', 'timestamp-field'],
  ['endTimeField', 'end-time-field'],
  ['parentSpanIdField', 'parent-span-id-field'],
  ['parentSpanLookupFields', 'parent-span-lookup-fields'],
  ['spanIdField', 'span-id-field'],
  ['statusCodeField', 'status-code-field'],
  ['defaultSpanKind', 'default-span-kind'],
];

/**
 * The element attributes that make `<trace-visualizer>` use this mapping, as attribute name to value.
 * Lists are comma-separated, which is how the element reads `span-group-fields` and
 * `parent-span-lookup-fields`. Fields that are absent or empty are left out.
 *
 * `spanKindRules` has no attribute: the element reads rules from `<span-kind-rule>` child elements.
 *
 * @param config - The mapping, for instance `result.config` from {@link inferTransformConfig}.
 * @returns Attribute names (kebab-case) mapped to their values.
 *
 * @example
 * ```ts
 * mappingToAttributes({ traceIdField: 'trace.id', spanGroupFields: ['service.name', 'op'], ... });
 * // { 'trace-id-field': 'trace.id', 'span-group-fields': 'service.name,op', ... }
 * ```
 */
export function mappingToAttributes(config: TransformConfig): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const [key, attribute] of ATTRIBUTES) {
    const value = config[key];
    if (typeof value === 'string' && value !== '') attributes[attribute] = value;
    else if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string')) attributes[attribute] = value.join(',');
  }
  return attributes;
}
