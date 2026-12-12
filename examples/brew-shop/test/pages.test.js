// The ops pages write their mapping as attributes of <trace-visualizer> in plain HTML. It must say
// the same as mappings.js, which the recent-orders panel and the tests use.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ORDERS_MAPPING, SETTLEMENT_MAPPING } from '../web/ops/mappings.js';

const ops = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'ops');
const kebab = key => key.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`);

/** Attributes of the <trace-visualizer> tag and the attributes of each classifying <span-kind-rule> in a page (colour-only rules and the `color` attribute are left out). */
function readPage(file) {
  const html = readFileSync(join(ops, file), 'utf8');
  const attributes = tag => Object.fromEntries([...tag.matchAll(/([\w-]+)=(?:"([^"]*)"|'([^']*)')/g)].map(m => [m[1], m[2] ?? m[3]]));
  const rule = tag => {
    const { color: _color, ...rest } = attributes(tag);
    return rest;
  };
  return {
    html,
    viz: attributes(html.match(/<trace-visualizer[^>]*>/)[0]),
    rules: [...html.matchAll(/<span-kind-rule[^>]*>/g)].map(m => rule(m[0])).filter(r => 'match-field' in r || 'match' in r),
  };
}

function expectedAttributes(mapping) {
  return Object.fromEntries(Object.entries(mapping).filter(([key]) => key !== 'spanKindRules')
    .map(([key, value]) => [kebab(key), Array.isArray(value) ? value.join(',') : value]));
}

for (const [file, mapping] of [['index.html', ORDERS_MAPPING], ['jobs.html', SETTLEMENT_MAPPING]]) {
  test(`${file} writes its explicit mapping as attributes`, () => {
    const page = readPage(file);
    const expected = expectedAttributes(mapping);
    for (const [name, value] of Object.entries(expected)) assert.equal(page.viz[name], value, `${file}: ${name}`);
    assert.ok(!('auto-mapping' in page.viz), 'no auto-mapping');
    assert.deepEqual(page.rules, (mapping.spanKindRules ?? []).map(rule => {
      const [field, value] = Object.entries(rule.match)[0];
      return { kind: rule.kind, 'match-field': field, 'match-value': value };
    }));
  });
}
