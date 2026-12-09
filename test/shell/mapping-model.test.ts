/**
 * What the "Mapping" button and panel show: when there is a button, when it has a marker, the attributes to copy.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inferTransformConfig, type MappingResult } from '../../src/core/mapping/index.ts';
import type { LogEntry, SpanKindRule } from '../../src/core/config.ts';
import { attributeString, copyableMapping, spanKindRuleMarkup } from '../../src/shell/mapping-copy.ts';
import { LOW_CONFIDENCE, mappingButtonLabel, needsReview, wasInferred } from '../../src/shell/mapping-model.ts';
import { readConfig, type AttributeSource } from '../../src/element/config.ts';
import { readDemoJson } from '../support/demo-data.ts';

const fintech = (): LogEntry[] => readDemoJson('data/fintech-logs.json') as LogEntry[];

function withChoice(result: MappingResult, patch: Partial<MappingResult['choices']['traceIdField']>, warnings: string[] = result.warnings): MappingResult {
  return { ...result, warnings, choices: { ...result.choices, traceIdField: { ...result.choices.traceIdField, ...patch } } };
}

test('an inferred mapping has a button; one that was all set explicitly does not', () => {
  const inferred = inferTransformConfig(fintech());
  assert.equal(wasInferred(inferred), true);

  const everything = inferTransformConfig(fintech(), { fixed: inferred.config ?? {} });
  assert.equal(wasInferred(everything), false);

  const partly = inferTransformConfig(fintech(), { fixed: { traceIdField: 'trace.id' } });
  assert.equal(wasInferred(partly), true);
});

test('span kinds a model suggested count as inferred even when every field was set by the page', () => {
  const inferred = inferTransformConfig(fintech());
  const everything = inferTransformConfig(fintech(), { fixed: inferred.config ?? {} });
  assert.equal(wasInferred(everything), false);
  const advised: MappingResult = { ...everything, spanKinds: { rules: [{ match: { component: 'http-server' }, kind: 'Server' }], reason: 'by component', source: 'model' } };
  assert.equal(wasInferred(advised), true);
});

test('the marker shows for warnings and for an inferred choice below the confidence threshold, not for a fixed one', () => {
  const sure = withChoice(inferTransformConfig(fintech()), { confidence: 0.95 }, []);
  assert.equal(needsReview(sure), false);
  assert.equal(mappingButtonLabel(sure), 'Mapping');

  const unsure = withChoice(sure, { confidence: LOW_CONFIDENCE - 0.01 });
  assert.equal(needsReview(unsure), true);
  assert.match(mappingButtonLabel(unsure), /^Mapping, .*warnings or low-confidence/);

  assert.equal(needsReview(withChoice(sure, { confidence: LOW_CONFIDENCE })), false, 'the threshold itself is fine');
  assert.equal(needsReview(withChoice(unsure, { source: 'fixed' })), false, 'a field the page set is not in doubt');
  assert.equal(needsReview({ ...sure, warnings: ['status-code-field would mark 100% of spans as errors'] }), true);
});

test('copying gives the attributes alone, or a whole element when a model suggested span kind rules', () => {
  const heuristic = inferTransformConfig(fintech());
  assert.ok(heuristic.config !== null);
  assert.deepEqual(copyableMapping(heuristic), { text: attributeString(heuristic.config), label: 'Mapping attributes' });
  assert.deepEqual(spanKindRuleMarkup(heuristic), []);

  const rules: SpanKindRule[] = [{ match: { component: 'http-server' }, kind: 'Server' }, { match: { 'a"b': 'x&y' }, kind: 'Client' }];
  const suggested: MappingResult = { ...heuristic, config: { ...heuristic.config, spanKindRules: rules }, spanKinds: { rules, reason: 'protocol roles', source: 'model' } };
  const copy = copyableMapping(suggested);
  assert.equal(copy.label, 'Mapping element');
  // the rules are children, so the text is the whole element: attributes in the opening tag, rules inside
  const lines = copy.text.split('\n');
  assert.equal(lines[0], '<trace-visualizer');
  assert.ok(lines.at(-1) === '</trace-visualizer>');
  const close = lines.findIndex((line) => line.endsWith('>') && !line.includes('<'));
  assert.ok(close > 1, 'the opening tag ends after the attributes');
  assert.ok(lines.slice(1, close + 1).every((line) => /^ {2}[a-z-]+="[^"]*"( [a-z-]+="[^"]*")*>?$/.test(line)), 'only attributes in the opening tag');
  assert.deepEqual(lines.slice(close + 1, -1), [
    '  <span-kind-rule match-field="component" match-value="http-server" kind="Server"></span-kind-rule>',
    '  <span-kind-rule match-field="a&quot;b" match-value="x&amp;y" kind="Client"></span-kind-rule>',
  ]);
  assert.deepEqual(copyableMapping({ ...heuristic, config: null }), { text: '', label: 'Mapping attributes' });
});

test('the attributes are written as HTML, escaped, and read back by the element to the same config', () => {
  const { config } = inferTransformConfig(fintech());
  assert.ok(config !== null);
  const text = attributeString(config);
  assert.match(text, /^trace-id-field="trace\.id" /);

  const attributes: Record<string, string> = {};
  for (const match of text.matchAll(/([a-z-]+)="([^"]*)"/g)) attributes[match[1]] = match[2];
  const source: AttributeSource = {
    children: [],
    getAttribute: (name) => attributes[name] ?? null,
    hasAttribute: (name) => name in attributes,
  };
  const read = readConfig(source);
  assert.equal(read.traceIdField, config.traceIdField);
  assert.deepEqual(read.spanGroupFields, config.spanGroupFields);
  assert.deepEqual(read.parentSpanLookupFields, config.parentSpanLookupFields);

  assert.equal(attributeString({ ...config, traceIdField: 'a"b&c' }).split(' ')[0], 'trace-id-field="a&quot;b&amp;c"');
  assert.equal(attributeString(config, '\n').split('\n')[1].startsWith('span-group-fields='), true);
});
