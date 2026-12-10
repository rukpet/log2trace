// The mapping switch of the console: how raw log lines become spans.
//   explicit  the mapping is written as <trace-visualizer> attributes (and <span-kind-rule> children)
//   auto      `auto-mapping`: the library works the mapping out from the log contents
//   chrome    auto-mapping plus `mapping-advisor="chrome"` (Chrome's built-in model reviews it)
// Everything is applied as real attributes/children of the element, so the snippet shown to
// the visitor is exactly what is on the element.
import { ORDERS_MAPPING, SETTLEMENT_MAPPING } from '/mappings.js';

export const MAPPING_MODES = [['explicit', 'Explicit'], ['auto', 'Auto'], ['chrome', 'Auto + Chrome']];

export const mappingOf = datasetId => (datasetId === 'settlement' ? SETTLEMENT_MAPPING : ORDERS_MAPPING);

const kebab = key => key.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`);

/** Mapping object -> {attribute-name: value}; the span-kind rules are children, not attributes. */
export function mappingAttributes(mapping) {
  const out = {};
  for (const [key, value] of Object.entries(mapping)) {
    if (key !== 'spanKindRules') out[kebab(key)] = Array.isArray(value) ? value.join(',') : value;
  }
  return out;
}

/** Every attribute any mode may set, so a switch can clear the previous one. */
const MAPPING_ATTRIBUTES = [...new Set([
  ...Object.keys(mappingAttributes(ORDERS_MAPPING)),
  ...Object.keys(mappingAttributes(SETTLEMENT_MAPPING)),
  'auto-mapping', 'mapping-advisor',
])];

const ruleAttributes = rule => {
  const [field, value] = Object.entries(rule.match)[0];
  return { kind: rule.kind, 'match-field': field, 'match-value': value };
};

/** Put the mapping of `datasetId` on the element in the given mode, replacing the previous one. */
export function applyMapping(viz, datasetId, mode) {
  for (const name of MAPPING_ATTRIBUTES) viz.removeAttribute(name);
  for (const rule of viz.querySelectorAll(':scope > span-kind-rule')) rule.remove();
  const mapping = mappingOf(datasetId);
  if (mode === 'explicit') {
    for (const [name, value] of Object.entries(mappingAttributes(mapping))) viz.setAttribute(name, value);
    for (const rule of mapping.spanKindRules ?? []) {
      const el = document.createElement('span-kind-rule');
      for (const [name, value] of Object.entries(ruleAttributes(rule))) el.setAttribute(name, value);
      viz.append(el);
    }
  } else {
    viz.setAttribute('auto-mapping', '');
    if (mode === 'chrome') viz.setAttribute('mapping-advisor', 'chrome');
  }
}

/** What to hand to `logData` with the logs: the whole mapping when explicit, nothing for inference. */
export const logDataConfig = (datasetId, mode) => (mode === 'explicit' ? mappingOf(datasetId) : undefined);

/** The HTML that would put this mapping on an element: what is on the element right now. */
export function mappingSnippet(datasetId, mode, dataUrl) {
  const lines = ['<trace-visualizer', `  data-url="${dataUrl}"`];
  const mapping = mappingOf(datasetId);
  if (mode === 'explicit') {
    for (const [name, value] of Object.entries(mappingAttributes(mapping))) lines.push(`  ${name}="${value}"`);
  } else {
    lines.push('  auto-mapping');
    if (mode === 'chrome') lines.push('  mapping-advisor="chrome"');
  }
  lines.push('>');
  if (mode === 'explicit') {
    for (const rule of mapping.spanKindRules ?? []) {
      const attrs = Object.entries(ruleAttributes(rule)).map(([k, v]) => `${k}="${v}"`).join(' ');
      lines.push(`  <span-kind-rule ${attrs}></span-kind-rule>`);
    }
  }
  lines.push('</trace-visualizer>');
  return lines.join('\n');
}

const ROLE_LABELS = {
  traceIdField: 'trace', spanGroupFields: 'span groups', spanNameField: 'name', serviceNameField: 'service',
  timestampField: 'time', endTimeField: 'end', parentSpanIdField: 'parent id', parentSpanLookupFields: 'parent lookup',
  spanIdField: 'span id', statusCodeField: 'status',
};

/** The chosen field per role, from a `mapping-applied` config: [[role, path], ...]. */
export function appliedFields(config) {
  return Object.entries(ROLE_LABELS)
    .filter(([key]) => config?.[key] != null && config[key] !== '')
    .map(([key, label]) => [label, [].concat(config[key]).join(', ')]);
}

/** One line for the readout of `mapping-applied`: how many fields were inferred and by whom. */
export function appliedSummary(detail) {
  const inferred = Object.values(detail.choices ?? {}).filter(c => c.source !== 'fixed' && c.path !== null).length;
  const by = detail.source === 'model' ? 'with the Chrome model' : 'by the heuristic';
  return `${inferred} field${inferred === 1 ? '' : 's'} inferred ${by}`;
}
