/**
 * FilterModel: the values behind the filter bar.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FilterFieldConfig } from '../../src/core/config.ts';
import { SpanKind } from '../../src/core/otel/trace.ts';
import { buildSpanIndex } from '../../src/core/span-index.ts';
import { FilterModel, defaultFilterValue } from '../../src/core/filter-model.ts';
import { demoOtelIndex } from '../support/demo-data.ts';
import { event, span, trace } from '../support/trace-builder.ts';

function config(partial: Partial<FilterFieldConfig> & Pick<FilterFieldConfig, 'field' | 'type' | 'source'>): FilterFieldConfig {
  return {
    label: partial.field, target: 'span', required: false, options: [], optionsSource: 'static',
    placeholder: '', debounce: 0, width: 0, autoRange: false, ...partial,
  };
}

test('every filter type starts empty in its own shape', () => {
  assert.equal(defaultFilterValue(config({ field: 'a', type: 'text', source: 'local' })), '');
  assert.equal(defaultFilterValue(config({ field: 'a', type: 'dropdown', source: 'local' })), '');
  assert.equal(defaultFilterValue(config({ field: 'a', type: 'checkbox', source: 'local' })), false);
  assert.deepEqual(defaultFilterValue(config({ field: 'a', type: 'multiselect', source: 'local' })), []);
  assert.deepEqual(defaultFilterValue(config({ field: 'a', type: 'datetime-range', source: 'local' })), { from: '', to: '' });
});

test('values are kept per field and source, and survive a new configuration that keeps the field', () => {
  const model = new FilterModel();
  model.configure([config({ field: 'name', type: 'text', source: 'local' }), config({ field: 'q', type: 'text', source: 'external' })]);
  model.set('name', 'local', 'select');
  model.set('q', 'external', 'abc');
  model.set('nope', 'local', 'ignored');

  model.configure([config({ field: 'name', type: 'text', source: 'local' }), config({ field: 'other', type: 'text', source: 'local' })]);
  assert.equal(model.get('name', 'local'), 'select');
  assert.equal(model.get('other', 'local'), '');
  assert.equal(model.get('q', 'external'), undefined, 'a field that was dropped is gone');
  assert.equal(model.get('nope', 'local'), undefined);
});

test('allValues reports both kinds and clearLocal empties only the local ones', () => {
  const model = new FilterModel();
  model.configure([config({ field: 'name', type: 'text', source: 'local' }), config({ field: 'q', type: 'text', source: 'external' })]);
  model.set('name', 'local', 'x');
  model.set('q', 'external', 'y');
  assert.deepEqual(model.allValues(), { name: 'x', q: 'y' });

  model.clearLocal();
  assert.deepEqual(model.allValues(), { name: '', q: 'y' });
});

test('the version moves with every change', () => {
  const model = new FilterModel();
  const v0 = model.version;
  model.configure([config({ field: 'name', type: 'text', source: 'local' })]);
  const v1 = model.version;
  model.set('name', 'local', 'a');
  assert.ok(v1 > v0 && model.version > v1);
});

test('a required external filter holds the data back until it has a value', () => {
  const model = new FilterModel();
  model.configure([config({ field: 'id', type: 'text', source: 'external', required: true })]);
  assert.equal(model.requiredUnfilled(), true);
  model.set('id', 'external', 'abc');
  assert.equal(model.requiredUnfilled(), false);
  assert.deepEqual(model.queryParams(), { id: 'abc' });
});

test('a local filter narrows the spans; without a value it matches nothing special', () => {
  const index = demoOtelIndex();
  const model = new FilterModel();
  model.configure([config({ field: 'spanName', type: 'text', source: 'local' })]);
  assert.equal(model.match(index), null, 'no active filter');

  model.set('spanName', 'local', 'PaymentService');
  const mask = model.match(index);
  assert.ok(mask !== null);
  assert.ok(mask.size > 0 && mask.size < index.size);
});

test('auto dropdowns get their options from the data, sorted, once', () => {
  const index = demoOtelIndex();
  const model = new FilterModel();
  const service = config({ field: 'serviceName', type: 'dropdown', source: 'local', optionsSource: 'auto' });
  model.configure([service]);

  assert.equal(model.fillFromData(index), true);
  const values = service.options.map((option) => option.value);
  assert.ok(values.length > 1);
  assert.deepEqual(values, [...values].sort((a, b) => a.localeCompare(b)));
  assert.equal(model.fillFromData(index), false, 'nothing changes the second time');
});

test('auto-range fills the bounds of an empty range, and leaves a chosen one alone', () => {
  const index = demoOtelIndex();
  const model = new FilterModel();
  model.configure([config({ field: 'time', type: 'datetime-range', source: 'local', autoRange: true })]);
  assert.equal(model.fillFromData(index), true);
  const range = model.get('time', 'local') as { from: string; to: string };
  assert.match(range.from, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}$/);
  assert.ok(range.from <= range.to);

  model.set('time', 'local', { from: '2020-01-01T00:00:00.000', to: '' });
  model.fillFromData(index);
  assert.equal((model.get('time', 'local') as { from: string }).from, '2020-01-01T00:00:00.000');
});

test('an empty trace fills nothing', () => {
  const model = new FilterModel();
  assert.equal(model.hasFilters(), false);
  assert.equal(model.hasExternal(), false);

  model.configure([config({ field: 'serviceName', type: 'dropdown', source: 'local', optionsSource: 'auto' })]);
  assert.equal(model.hasFilters(), true);
  assert.equal(model.hasExternal(), false);
  assert.equal(model.fillFromData(buildSpanIndex({ resourceSpans: [] })), false);
});

test('auto options resolve name, kind, typed attributes, log events, and span dot-paths', () => {
  const index = buildSpanIndex(
    trace([
      'gateway',
      [
        span('s1', undefined, 0, 10, {
          name: 'GET /items',
          kind: SpanKind.Server,
          status: { code: 1, message: 'ok' },
          attributes: [
            { key: 'str', value: { stringValue: 'alpha' } },
            { key: 'num', value: { intValue: 42 } },
            { key: 'flag', value: { boolValue: true } },
            { key: 'ignored', value: { arrayValue: { values: [{ stringValue: 'x' }] } } },
          ],
          events: [
            event('ev1', 5, [
              { key: 'ev.key', value: { stringValue: 'from-event' } },
            ]),
          ],
        }),
        span('s2', 's1', 2, 8, {
          name: 'POST /items',
          kind: SpanKind.Client,
          status: { code: 2, message: 'boom' },
          attributes: [
            { key: 'str', value: { stringValue: 'beta' } },
            { key: 'num', value: { intValue: 7 } },
            { key: 'flag', value: { boolValue: false } },
          ],
        }),
      ],
    ]),
  );

  const byName = config({ field: 'name', type: 'dropdown', source: 'local', optionsSource: 'auto' });
  const byKind = config({ field: 'kind', type: 'multiselect', source: 'local', optionsSource: 'auto' });
  const byStr = config({ field: 'str', type: 'dropdown', source: 'local', optionsSource: 'auto' });
  const byInt = config({ field: 'num', type: 'dropdown', source: 'local', optionsSource: 'auto' });
  const byBool = config({ field: 'flag', type: 'dropdown', source: 'local', optionsSource: 'auto' });
  const byIgnored = config({ field: 'ignored', type: 'dropdown', source: 'local', optionsSource: 'auto' });
  const byLog = config({ field: 'ev.key', type: 'dropdown', source: 'local', target: 'log', optionsSource: 'auto' });
  const byPath = config({ field: 'status.message', type: 'dropdown', source: 'local', optionsSource: 'auto' });

  const model = new FilterModel();
  model.configure([byName, byKind, byStr, byInt, byBool, byIgnored, byLog, byPath]);
  assert.equal(model.fillFromData(index), true);

  assert.deepEqual(byName.options.map((o) => o.value), ['GET /items', 'POST /items']);
  assert.deepEqual(byKind.options.map((o) => o.value), [String(SpanKind.Server), String(SpanKind.Client)]);
  assert.deepEqual(byStr.options.map((o) => o.value), ['alpha', 'beta']);
  assert.deepEqual(byInt.options.map((o) => o.value), ['42', '7']);
  assert.deepEqual(byBool.options.map((o) => o.value), ['false', 'true']);
  assert.deepEqual(byIgnored.options, []);
  assert.deepEqual(byLog.options.map((o) => o.value), ['from-event']);
  assert.deepEqual(byPath.options.map((o) => o.value), ['boom', 'ok']);
});
