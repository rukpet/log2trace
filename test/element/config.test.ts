/**
 * Element configuration: attributes, child elements, merging, kind colours.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTransformReady, mergeConfig, readConfig, readKindColors, readViews, type AttributeSource } from '../../src/element/config.ts';

class FakeSource implements AttributeSource {
  readonly children: Array<FakeSource & { tagName: string }> = [];

  constructor(public tagName = 'DIV', private readonly attributes: Record<string, string> = {}) {}

  getAttribute(name: string): string | null {
    return name in this.attributes ? this.attributes[name] : null;
  }

  hasAttribute(name: string): boolean {
    return name in this.attributes;
  }

  child(tagName: string, attributes: Record<string, string>): this {
    this.children.push(new FakeSource(tagName, attributes) as FakeSource & { tagName: string });
    return this;
  }
}

test('transform attributes become fields; lists are split and trimmed', () => {
  const config = readConfig(new FakeSource('trace-visualizer', {
    'data-url': './logs.json',
    'trace-id-field': 'text.BTMID',
    'span-name-field': 'text.Action',
    'service-name-field': 'text.MachineName',
    'timestamp-field': 'text.Timestamp',
    'span-group-fields': 'a, b ,c',
    'default-span-kind': 'Internal',
  }));
  assert.equal(config.dataUrl, './logs.json');
  assert.equal(config.traceIdField, 'text.BTMID');
  assert.deepEqual(config.spanGroupFields, ['a', 'b', 'c']);
  assert.equal(config.defaultSpanKind, 'Internal');
  assert.equal(isTransformReady(config), true);
});

test('without the four required fields the data is not logs', () => {
  assert.equal(isTransformReady(readConfig(new FakeSource('x', { 'trace-id-field': 'a' }))), false);
  assert.equal(isTransformReady({}), false);
});

test('display attributes: numbers, booleans, strings; a bad number is dropped', () => {
  const config = readConfig(new FakeSource('x', {
    'span-height': '24', 'span-padding': 'abc', height: '500', 'gutter-width': '300',
    'show-legend': '', 'full-width': 'false', 'detail-panel-width': '45%', 'auto-fetch': 'false',
  }));
  assert.equal(config.spanHeight, 24);
  assert.equal(config.spanPadding, undefined);
  assert.equal(config.height, 500);
  assert.equal(config.gutterWidth, 300);
  assert.equal(config.showLegend, true, 'a bare attribute is true');
  assert.equal(config.fullWidth, false);
  assert.equal(config.detailPanelWidth, '45%');
  assert.equal(config.autoFetch, false);
});

test('<span-kind-rule> children: field and value, or JSON; incomplete ones are skipped', () => {
  const host = new FakeSource('x')
    .child('SPAN-KIND-RULE', { kind: 'Server', 'match-field': 'text.Type', 'match-value': 'request' })
    .child('span-kind-rule', { kind: 'Client', match: '{"text.Type":"call","text.Dir":"out"}' })
    .child('span-kind-rule', { kind: 'Internal' })
    .child('span-kind-rule', { 'match-field': 'a', 'match-value': 'b' });
  const config = readConfig(host);
  assert.deepEqual(config.spanKindRules, [
    { match: { 'text.Type': 'request' }, kind: 'Server' },
    { match: { 'text.Type': 'call', 'text.Dir': 'out' }, kind: 'Client' },
  ]);
});

test('<trace-filter> children get defaults, and need field, label, type and source', () => {
  const host = new FakeSource('x')
    .child('trace-filter', { field: 'spanName', label: 'Name', type: 'text', source: 'local' })
    .child('trace-filter', { field: 'svc', label: 'Service', type: 'dropdown', source: 'local', options: '["a",{"value":"b","label":"B"}]', required: '', 'auto-range': '', debounce: '50' })
    .child('trace-filter', { field: 'broken', label: 'No type' });
  const filters = readConfig(host).filterConfigs ?? [];
  assert.equal(filters.length, 2);
  assert.equal(filters[0].debounce, 400);
  assert.equal(filters[0].width, 300);
  assert.equal(filters[0].target, 'span');
  assert.equal(filters[0].optionsSource, 'static');
  assert.deepEqual(filters[1].options, [{ value: 'a', label: 'a' }, { value: 'b', label: 'B' }]);
  assert.equal(filters[1].required, true);
  assert.equal(filters[1].autoRange, true);
  assert.equal(filters[1].debounce, 50);
});

test('the programmatic config wins field by field', () => {
  const merged = mergeConfig({ spanHeight: 20, dataUrl: 'a.json' }, { spanHeight: 40 });
  assert.equal(merged.spanHeight, 40);
  assert.equal(merged.dataUrl, 'a.json');
  assert.deepEqual(mergeConfig({}, { spanGroupFields: 'one' as unknown as string[] }).spanGroupFields, ['one']);
});

test('<span-kind-rule color> sets kind colours: numbers and names, with or without a match; the rest is skipped', () => {
  const host = new FakeSource('x')
    .child('span-kind-rule', { kind: 'Server', 'match-field': 'layer', 'match-value': 'api', color: 'red' })
    .child('SPAN-KIND-RULE', { kind: 'client', color: ' blue ' })
    .child('span-kind-rule', { kind: '4', color: 'green' })
    .child('span-kind-rule', { kind: '9', color: 'x' })
    .child('span-kind-rule', { kind: 'nope', color: 'y' })
    .child('span-kind-rule', { kind: 'Internal', color: '' })
    .child('span-kind-rule', { color: 'pink' })
    .child('trace-filter', { kind: 'Consumer', color: 'black' });
  assert.deepEqual(readKindColors(host), {
    overrides: [['kindServer', 'red'], ['kindClient', 'blue'], ['kindProducer', 'green']],
    duplicates: [],
  });
  assert.deepEqual(readKindColors(new FakeSource('x')), { overrides: [], duplicates: [] });
});

test('a colour-only <span-kind-rule> is not a classification rule; a coloured one with a match is both', () => {
  const host = new FakeSource('x')
    .child('span-kind-rule', { kind: 'Server', 'match-field': 'layer', 'match-value': 'api', color: 'red' })
    .child('span-kind-rule', { kind: 'Internal', color: 'blue' });
  assert.deepEqual(readConfig(host).spanKindRules, [{ match: { layer: 'api' }, kind: 'Server' }]);
  const colorOnly = new FakeSource('x').child('span-kind-rule', { kind: 'Internal', color: 'blue' });
  assert.equal(readConfig(colorOnly).spanKindRules, undefined);
});

test('the first colour of a kind wins, by number or name in any case, and the later ones are duplicates', () => {
  const host = new FakeSource('x')
    .child('span-kind-rule', { kind: 'Server', color: 'red' })
    .child('span-kind-rule', { kind: 'server', color: 'blue' })
    .child('span-kind-rule', { kind: '2', color: 'green' })
    .child('span-kind-rule', { kind: 'Client', color: 'gold' });
  assert.deepEqual(readKindColors(host), {
    overrides: [['kindServer', 'red'], ['kindClient', 'gold']],
    duplicates: ['server', '2'],
  });
});

test('the removed kind-colors and color-scheme attributes set nothing', () => {
  const host = new FakeSource('x', { 'kind-colors': '{"2":"red"}', 'color-scheme': '{"3":"blue"}' });
  assert.deepEqual(readKindColors(host).overrides, []);
  assert.equal('kindColors' in readConfig(host), false);
});

test('auto-mapping is a boolean attribute: present is on, "false" is off, absent leaves it unset', () => {
  assert.equal(readConfig(new FakeSource('trace-visualizer', { 'auto-mapping': '' })).autoMapping, true);
  assert.equal(readConfig(new FakeSource('trace-visualizer', { 'auto-mapping': 'false' })).autoMapping, false);
  assert.equal(readConfig(new FakeSource('trace-visualizer')).autoMapping, undefined);
  assert.equal(mergeConfig({ autoMapping: false }, { autoMapping: true }).autoMapping, true);
});

test('<trace-view> children are read in document order, trimmed, and invalid ones skipped', () => {
  const host = new FakeSource('trace-visualizer')
    .child('trace-filter', { field: 'spanName', label: 'Name', type: 'text', source: 'local' })
    .child('TRACE-VIEW', { type: ' waterfall ', label: '  Timeline  ', active: '' })
    .child('trace-view', { label: 'Missing type', active: '' })
    .child('trace-view', { type: '   ' })
    .child('trace-view', { type: 'flame', label: '   ', active: 'false' })
    .child('trace-view', { type: 'sequence' });
  assert.deepEqual(readViews(host), [
    { type: 'waterfall', label: 'Timeline', active: true },
    { type: 'flame', active: false },
    { type: 'sequence', active: false },
  ]);
});

test('insights: absent is off, present and empty is every detector, a list names the detectors', () => {
  const read = (attributes: Record<string, string>) => readConfig(new FakeSource('trace-visualizer', attributes));
  assert.equal('insights' in read({}), false);
  assert.equal(read({ insights: '' }).insights, true);
  assert.equal(read({ insights: ' , ' }).insights, true, 'only separators is the same as nothing');
  assert.deepEqual(read({ insights: 'errors,retries' }).insights, ['errors', 'retries']);
  assert.equal(read({ insights: 'false' }).insights, false, '"false" is off, as for the other boolean attributes');
  assert.equal(read({ insights: ' false ' }).insights, false);
  assert.deepEqual(read({ insights: ' errors , critical-path  data-quality ' }).insights, ['errors', 'critical-path', 'data-quality']);
});

test('insights-advisor is read as it is, and the config property wins over the attributes', () => {
  const config = readConfig(new FakeSource('trace-visualizer', { insights: '', 'insights-advisor': '/api/insights-advice' }));
  assert.equal(config.insightsAdvisor, '/api/insights-advice');
  assert.equal(readConfig(new FakeSource('trace-visualizer', {})).insightsAdvisor, undefined);
  assert.deepEqual(mergeConfig(config, { insights: ['errors'], insightsAdvisor: 'chrome' }), { insights: ['errors'], insightsAdvisor: 'chrome' });
});
