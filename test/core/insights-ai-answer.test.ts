/**
 * Reading a model's answer: what is repaired, what is dropped, and when it is an error.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildInsightBrief, detectInsights, readAnalysis, splitRefs, type InsightBrief } from '../../src/core/insights/index.ts';
import { demoIndex } from '../support/insights-data.ts';

const index = demoIndex('incident-cascade');
const brief: InsightBrief = buildInsightBrief(index, detectInsights(index));
const spanOf = (ref: string): string => brief.refs.get(ref) as string;
// the model names a rule finding by its brief id (`r1`); the card carries the finding's own id
const briefRuleId = brief.data.findings[0].id;
const ruleId = brief.findingIds.get(briefRuleId) as string;

const valid = {
  summary: 'The order failed because [s1] timed out.',
  findings: [
    { title: 'Lock timeout', severity: 'error', explanation: 'See [s1] and [s2].', spans: ['s1', 's2'], basedOn: briefRuleId },
    { title: 'Slow retries', severity: 'warning', explanation: 'Three attempts.', spans: ['s2'], basedOn: null },
  ],
};

test('answer: a valid object is read as it is', () => {
  const result = readAnalysis(valid, brief);
  assert.equal(result.summary, 'The order failed because [s1] timed out.');
  assert.deepEqual(result.findings, [
    { id: 'ai:1', title: 'Lock timeout', severity: 'error', explanation: 'See [s1] and [s2].', spans: [spanOf('s1'), spanOf('s2')], primary: spanOf('s1'), basedOn: ruleId },
    { id: 'ai:2', title: 'Slow retries', severity: 'warning', explanation: 'Three attempts.', spans: [spanOf('s2')], primary: spanOf('s2') },
  ]);
  assert.ok(!('basedOn' in result.findings[1]));
});

test('answer: JSON in text is found: plain, in a code fence, between sentences', () => {
  const json = JSON.stringify(valid);
  for (const text of [json, `\`\`\`json\n${json}\n\`\`\``, `Here is my analysis:\n${json}\nHope it helps {not json}.`]) {
    assert.deepEqual(readAnalysis(text, brief), readAnalysis(valid, brief));
  }
});

test('answer: unknown refs are dropped, and refs may be written as S6 or [s6]', () => {
  const result = readAnalysis({
    summary: 'x',
    findings: [{ title: 'A', severity: 'info', explanation: '', spans: ['s999', 'S2', '[s1]', 'x1', 7, 's2', 's02', null], basedOn: null }],
  }, brief);
  assert.deepEqual(result.findings[0].spans, [spanOf('s2'), spanOf('s1')]);
  assert.equal(result.findings[0].primary, spanOf('s2'));
  assert.deepEqual(readAnalysis({ summary: 'x', findings: [{ title: 'A', severity: 'info', explanation: '', spans: ['s999'] }] }, brief).findings[0].primary, null);
});

test('answer: an unknown severity reads as info, a known one in any case is kept', () => {
  const severities = ['critical', 'ERROR', ' Warning ', undefined, 3, 'info'];
  const result = readAnalysis({ summary: 's', findings: severities.map((severity) => ({ title: 't', severity, explanation: 'e', spans: [] })) }, brief);
  assert.deepEqual(result.findings.map((f) => f.severity), ['info', 'error', 'warning', 'info', 'info', 'info']);
});

test('answer: a card without a title is dropped, and ids count what is left', () => {
  const result = readAnalysis({
    summary: 's',
    findings: [{ title: '  ', explanation: 'no title' }, 'junk', null, [], { title: 'First' }, { explanation: 'x' }, { title: 'Second' }],
  }, brief);
  assert.deepEqual(result.findings.map((f) => [f.id, f.title]), [['ai:1', 'First'], ['ai:2', 'Second']]);
  assert.deepEqual(result.findings[0], { id: 'ai:1', title: 'First', severity: 'info', explanation: '', spans: [], primary: null });
});

test('answer: basedOn is kept only for a rule finding of the brief, and becomes its own id', () => {
  const retry = [...brief.findingIds].find(([, id]) => id === 'retry:inc-att-1-c')?.[0] as string;
  const result = readAnalysis({ summary: 's', findings: [
    { title: 'A', basedOn: retry },
    { title: 'B', basedOn: 'r99' },
    { title: 'C', basedOn: 42 },
    { title: 'D', basedOn: 'retry:inc-att-1-c' },
  ] }, brief);
  assert.deepEqual(result.findings.map((f) => f.basedOn), ['retry:inc-att-1-c', undefined, undefined, undefined]);
});

test('answer: texts are trimmed and cut to the limits of the schema, and there are at most 6 cards and 20 spans', () => {
  const many = Array.from({ length: 30 }, (_, i) => `s${i + 1}`);
  const result = readAnalysis({
    summary: `  ${'a'.repeat(700)}  `,
    findings: Array.from({ length: 9 }, (_, i) => ({ title: `${'t'.repeat(200)}${i}`, severity: 'info', explanation: `line one\n\n  line   two ${'e'.repeat(700)}`, spans: many })),
  }, brief);
  assert.equal(result.summary.length, 600);
  assert.ok(result.summary.endsWith('…'));
  assert.equal(result.findings.length, 6);
  assert.equal(result.findings[0].title.length, 120);
  assert.equal(result.findings[0].explanation.length, 600);
  assert.ok(result.findings[0].explanation.startsWith('line one line two'));
  assert.equal(result.findings[0].spans.length, Math.min(20, brief.refs.size));
});

test('answer: a summary alone is an answer, and so are cards alone', () => {
  assert.deepEqual(readAnalysis({ summary: 'All fine.', findings: [] }, brief), { summary: 'All fine.', findings: [] });
  assert.deepEqual(readAnalysis({ summary: 'All fine.' }, brief), { summary: 'All fine.', findings: [] });
  assert.equal(readAnalysis({ findings: [{ title: 'A' }] }, brief).summary, '');
});

test('answer: anything unusable is an error with a short message', () => {
  const message = "the model's answer could not be read";
  for (const answer of [undefined, null, 42, '', 'no json here', '[1, 2]', [], {}, { summary: '  ' }, { summary: 3, findings: 'x' }, { summary: '', findings: [{ title: '' }] }]) {
    assert.throws(() => readAnalysis(answer, brief), { message }, JSON.stringify(answer));
  }
});

test('splitRefs: refs become segments, unknown refs stay text, and the text is not lost', () => {
  const text = 'Started in [s1], then [s2] and [S3]; [s999] is unknown, [s1] again. Not a ref: [1] or s1.';
  const segments = splitRefs(text, brief.refs);
  assert.deepEqual(segments, [
    { text: 'Started in ' },
    { text: '[s1]', ref: 's1', spanId: spanOf('s1') },
    { text: ', then ' },
    { text: '[s2]', ref: 's2', spanId: spanOf('s2') },
    { text: ' and ' },
    { text: '[S3]', ref: 's3', spanId: spanOf('s3') },
    { text: '; [s999] is unknown, ' },
    { text: '[s1]', ref: 's1', spanId: spanOf('s1') },
    { text: ' again. Not a ref: [1] or s1.' },
  ]);
  assert.equal(segments.map((s) => s.text).join(''), text);
  assert.deepEqual(splitRefs('', brief.refs), []);
  assert.deepEqual(splitRefs('no refs', brief.refs), [{ text: 'no refs' }]);
  assert.deepEqual(splitRefs('[s1]', brief.refs), [{ text: '[s1]', ref: 's1', spanId: spanOf('s1') }]);
  assert.deepEqual(splitRefs('[s1]', new Map()), [{ text: '[s1]' }]);
});

test('splitRefs: a list of refs in one pair of brackets gives a link per known ref', () => {
  const segments = splitRefs('see [s1, s2, s999]', brief.refs);
  assert.deepEqual(segments, [
    { text: 'see [' },
    { text: 's1', ref: 's1', spanId: spanOf('s1') },
    { text: ', ' },
    { text: 's2', ref: 's2', spanId: spanOf('s2') },
    { text: ', s999]' },
  ]);
  assert.equal(segments.map((segment) => segment.text).join(''), 'see [s1, s2, s999]');
});
