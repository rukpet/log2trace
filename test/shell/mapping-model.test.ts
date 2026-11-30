/**
 * What the "Mapping" button and panel show: when there is a button, when it has a marker, the attributes to copy.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inferTransformConfig, type MappingResult } from '../../src/core/index.ts';
import type { LogEntry, SpanKindRule } from '../../src/core/config.ts';
import { attributeString, copyableMapping, LOW_CONFIDENCE, mappingButtonLabel, needsReview, spanKindRuleMarkup, wasInferred } from '../../src/shell/mapping-model.ts';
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

test('copying carries the span kind rules a model suggested as <span-kind-rule> elements, and only those', () => {
  const heuristic = inferTransformConfig(fintech());
  assert.ok(heuristic.config !== null);
  assert.equal(copyableMapping(heuristic), attributeString(heuristic.config));
  assert.deepEqual(spanKindRuleMarkup(heuristic), []);

  const rules: SpanKindRule[] = [{ match: { component: 'http-server' }, kind: 'Server' }, { match: { 'a"b': 'x&y' }, kind: 'Client' }];
  const suggested: MappingResult = { ...heuristic, config: { ...heuristic.config, spanKindRules: rules }, spanKinds: { rules, reason: 'protocol roles', source: 'model' } };
  const lines = copyableMapping(suggested).split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[1], '<span-kind-rule match-field="component" match-value="http-server" kind="Server"></span-kind-rule>');
  assert.equal(lines[2], '<span-kind-rule match-field="a&quot;b" match-value="x&amp;y" kind="Client"></span-kind-rule>');
  assert.equal(copyableMapping({ ...heuristic, config: null }), '');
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
