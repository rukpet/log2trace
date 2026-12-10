/**
 * The shared parts of the demo server's advice routes (`demo/scripts/advice-support.js`): which route
 * belongs to which feature, one slot per feature, and the texts that name the right attribute.
 *
 * No server and no command line is started.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createAdviceSlot,
  createAdviceSlots,
  describeAdviceInput,
  resolveAdviceRoute,
  selectAdvisorProvider,
} from '../../demo/scripts/advice-support.js';

test('resolveAdviceRoute maps the mapping routes to the mapping feature', () => {
  assert.deepEqual(resolveAdviceRoute('/api/mapping-advice'), { matched: true, provider: null, feature: 'mapping' });
  assert.deepEqual(resolveAdviceRoute('/api/mapping-advice/claude'), { matched: true, provider: 'claude', feature: 'mapping' });
  assert.deepEqual(resolveAdviceRoute('/api/mapping-advice/agy'), { matched: true, provider: 'agy', feature: 'mapping' });
});

test('resolveAdviceRoute maps the insights routes to the insights feature', () => {
  assert.deepEqual(resolveAdviceRoute('/api/insights-advice'), { matched: true, provider: null, feature: 'insights' });
  assert.deepEqual(resolveAdviceRoute('/api/insights-advice/claude'), { matched: true, provider: 'claude', feature: 'insights' });
  assert.deepEqual(resolveAdviceRoute('/api/insights-advice/agy'), { matched: true, provider: 'agy', feature: 'insights' });
});

test('resolveAdviceRoute leaves other paths alone', () => {
  for (const path of ['/api/insights-advice/other', '/api/insights-advice/', '/api/advice', '/api', '/api/mapping-advice/claude/x', '/']) {
    assert.deepEqual(resolveAdviceRoute(path), { matched: false, provider: null, feature: null }, path);
  }
});

test('a request of one feature does not abort a running request of the other', () => {
  const slots = createAdviceSlots();
  const mapping = slots.mapping.acquire();
  const insights = slots.insights.acquire();
  assert.equal(mapping.signal.aborted, false);
  assert.equal(insights.signal.aborted, false);
  assert.equal(slots.mapping.busy, true);
  assert.equal(slots.insights.busy, true);

  const newer = slots.insights.acquire();
  assert.equal(insights.signal.aborted, true, 'a newer request of the same feature supersedes the older one');
  assert.equal(mapping.signal.aborted, false);
  assert.equal(newer.signal.aborted, false);

  insights.release();
  assert.equal(slots.insights.busy, true, 'a superseded request does not free the slot of the newer one');
  newer.release();
  assert.equal(slots.insights.busy, false);
  assert.equal(slots.mapping.busy, true);
  mapping.release();
  assert.equal(slots.mapping.busy, false);
});

test('the reason of a superseded request does not name a feature', () => {
  const slot = createAdviceSlot();
  const first = slot.acquire();
  slot.acquire();
  assert.equal((first.signal.reason as Error).message, 'superseded by a newer request');
});

test('selectAdvisorProvider names the mapping attribute and route by default', () => {
  const none = selectAdvisorProvider(null, 'auto', { claude: null, agy: null });
  assert.equal(none.ok, false);
  if (!none.ok) {
    assert.match(none.message, /answers mapping requests/);
    assert.match(none.message, /give mapping-advisor another URL/);
    assert.doesNotMatch(none.message, /insights/);
  }
  const missing = selectAdvisorProvider('claude', 'auto', { claude: null, agy: '/bin/agy' });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.match(missing.message, /agy is available on \/api\/mapping-advice\/agy/);
    assert.match(missing.message, /give mapping-advisor another URL/);
  }
});

test('selectAdvisorProvider names the insights attribute and route for the insights feature', () => {
  const none = selectAdvisorProvider(null, 'auto', { claude: null, agy: null }, 'insights');
  assert.equal(none.ok, false);
  if (!none.ok) {
    assert.match(none.message, /answers insights requests/);
    assert.match(none.message, /give insights-advisor another URL/);
    assert.doesNotMatch(none.message, /mapping/);
  }
  const missing = selectAdvisorProvider('agy', 'auto', { claude: '/bin/claude', agy: null }, 'insights');
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.match(missing.message, /claude is available on \/api\/insights-advice\/claude/);
    assert.match(missing.message, /give insights-advisor another URL/);
    assert.doesNotMatch(missing.message, /mapping/);
  }
});

test('selectAdvisorProvider picks the same CLI for both features', () => {
  const available = { claude: '/bin/claude', agy: '/bin/agy' };
  for (const feature of ['mapping', 'insights'] as const) {
    assert.deepEqual(selectAdvisorProvider(null, 'auto', available, feature), { ok: true, provider: 'claude', file: '/bin/claude' });
    assert.deepEqual(selectAdvisorProvider('agy', 'auto', available, feature), { ok: true, provider: 'agy', file: '/bin/agy' });
  }
});

test('describeAdviceInput gives counts only', () => {
  assert.equal(describeAdviceInput('mapping', { profile: { fields: [{}, {}, {}] } }), '3 fields');
  assert.equal(describeAdviceInput('mapping', { profile: { fields: { a: 1, b: 2 } } }), '2 fields');
  assert.equal(describeAdviceInput('mapping', {}), 'no profile fields');
  assert.equal(describeAdviceInput('insights', { brief: { spans: [{}, {}], findings: [{}] } }), 'brief of 2 spans and 1 findings');
  assert.equal(describeAdviceInput('insights', { profile: { fields: [] } }), 'no brief');
  const text = describeAdviceInput('insights', { brief: { spans: [{ name: 'secret-value' }], findings: [] } });
  assert.doesNotMatch(text, /secret-value/);
});
