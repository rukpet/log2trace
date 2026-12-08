/**
 * Language model advice: how the answer is read and checked, merged into the heuristic mapping,
 * and rejected role by role.
 *
 * No model and no network: the answers are recorded by hand under `test/fixtures/advice/` and handed
 * back by a fake advisor. What is sent is in `advice-request.test.ts`, the advisors in
 * `advisors.test.ts`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transformLogs, buildSpanIndex, type LogEntry, type TransformConfig } from '../../src/core/index.ts';
import {
  MAPPING_ROLES, describeMapping, inferTransformConfig, inferWithAdvisor, type Advisor, type MappingResult,
} from '../../src/core/mapping/index.ts';
import { parseAdvice } from '../../src/core/mapping/answer.ts';
import { isWorseTrial } from '../../src/core/mapping/validate.ts';
import { SpanKind } from '../../src/core/otel/trace.ts';
import { fixture, fintech, pathOf, read, recorded, choicePathsOf, sensitiveLogs } from '../support/advice-fixtures.ts';

// ---------------------------------------------------------------------------
// Reading the answer
// ---------------------------------------------------------------------------

test('parseAdvice takes an object, fenced JSON, JSON between sentences, and nothing else', () => {
  assert.deepEqual(parseAdvice({ a: 1 }), { a: 1 });
  assert.deepEqual(parseAdvice('{"a":1}'), { a: 1 });
  assert.deepEqual(parseAdvice('Sure!\n```json\n{"a": {"b": "}"}}\n```\nDone.'), { a: { b: '}' } });
  assert.deepEqual(parseAdvice('```\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(parseAdvice('The answer is {"a": "x { y"} as requested, {not json}.'), { a: 'x { y' });
  assert.throws(() => parseAdvice('no json here'), /no JSON object/);
  assert.throws(() => parseAdvice('[1,2]'), /no JSON object/);
  assert.throws(() => parseAdvice(42), /neither an object nor text/);
  assert.throws(() => parseAdvice(null), /neither an object nor text/);
  assert.throws(() => parseAdvice(['x']), /neither an object nor text/);
});

test('isWorseTrial: more roots per trace, or fewer linked spans, is worse', () => {
  const trial = (spans: number, traces: number, roots: number) => ({ spans, traces, roots, errors: 0, unparsed: 0 });
  const base = trial(21, 3, 3);
  assert.equal(isWorseTrial(trial(21, 3, 3), base), false);
  assert.equal(isWorseTrial(trial(30, 3, 3), base), false);
  assert.equal(isWorseTrial(trial(21, 3, 4), base), true);
  assert.equal(isWorseTrial(trial(15, 3, 3), base), true);
  assert.equal(isWorseTrial(trial(40, 3, 6), base), true);
});

// ---------------------------------------------------------------------------
// Merging a valid answer
// ---------------------------------------------------------------------------

test('a valid recorded answer is applied: roles from the model, span kinds from its rules, the invalid rule noted', async () => {
  const heuristic = inferTransformConfig(fintech);
  const advisor = recorded(fixture('fintech-confirm.json'));
  const result = await inferWithAdvisor(fintech, advisor);

  for (const role of MAPPING_ROLES) {
    assert.equal(result.choices[role].source, 'model', role);
    assert.deepEqual(result.choices[role].path, heuristic.choices[role].path, role);
  }
  assert.match(result.choices.traceIdField.reason, /^trace\.id holds one id per payment flow/);
  assert.doesNotMatch(result.choices.traceIdField.reason, /filled in 100% of records/, 'the reason is the model\'s own, as it answered');

  assert.equal(result.config?.spanKindRules?.length, 7);
  assert.deepEqual(result.config?.spanKindRules?.[0], { match: { component: 'http-server' }, kind: 'Server' });
  assert.equal(result.spanKinds?.source, 'model');
  assert.match(result.spanKinds?.reason ?? '', /protocol role/);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /span kind rule component = 'quic-gateway' -> Server, rejected because 'quic-gateway' is not a value of 'component'/);

  const kinds = describeMapping(result).sections.find((s) => s.title === 'Span kinds');
  assert.equal(kinds?.badge, 7);
  assert.equal(kinds?.groups?.[0].aside, 'suggested by a model');
  assert.deepEqual(kinds?.groups?.[0].rows[1], ['component = http-server', 'Server']);
  assert.equal(describeMapping(inferTransformConfig(fintech)).sections.some((s) => s.title === 'Span kinds'), false);

  const spans = buildSpanIndex(transformLogs(fintech, result.config as TransformConfig)).ordered.map((s) => s.span);
  assert.ok(spans.some((s) => s.kind === SpanKind.Server) && spans.some((s) => s.kind === SpanKind.Producer));
  assert.equal(result.quality?.spans, heuristic.quality?.spans);
});

test('sent is exactly what the advisor received', async () => {
  const advisor = recorded(fixture('fintech-confirm.json'));
  const result = await inferWithAdvisor(fintech, advisor);
  assert.equal(advisor.requests.length, 1);
  assert.deepEqual(result.sent, advisor.requests[0]);
  assert.equal(result.sent, advisor.requests[0]);
  assert.deepEqual(Object.keys(result.sent).sort(), ['profile', 'prompt', 'schema']);
});

test('an answer that corrects a worse heuristic mapping is applied', async () => {
  // Start from a heuristic that took the protocol (component) for the span name, as a weaker one might.
  const good = inferTransformConfig(fintech);
  const weak: MappingResult = {
    ...good,
    config: { ...(good.config as TransformConfig), spanNameField: 'component', spanGroupFields: ['service.name', 'component'] },
    choices: {
      ...good.choices,
      spanNameField: { ...good.choices.spanNameField, path: 'component' },
      spanGroupFields: { ...good.choices.spanGroupFields, path: ['service.name', 'component'] },
    },
  };
  const result = await inferWithAdvisor(fintech, recorded(fixture('fintech-improves.json')), { heuristic: weak });
  assert.equal(result.config?.spanNameField, 'operation');
  assert.deepEqual(result.config?.spanGroupFields, ['service.name', 'operation']);
  assert.equal(pathOf(result, 'spanNameField'), 'operation');
  assert.equal(result.choices.spanNameField.source, 'model');
  assert.equal(result.choices.spanNameField.confidence, 0.7);
  assert.equal(result.choices.spanNameField.alternatives[0].path, 'component', 'the heuristic choice is kept as an alternative');
  assert.match(result.choices.spanNameField.reason, /operation is the endpoint/);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.quality?.spans, 21);
  assert.equal(result.quality?.rootsPerTrace, 1);
});

test('without a heuristic mapping, a complete valid answer is used', async () => {
  const good = inferTransformConfig(fintech);
  const none: MappingResult = {
    config: null,
    choices: Object.fromEntries(MAPPING_ROLES.map((role) => [role, { ...good.choices[role], path: null, source: 'heuristic' }])) as MappingResult['choices'],
    quality: null,
    warnings: ['No mapping could be inferred.'],
  };
  const result = await inferWithAdvisor(fintech, recorded(fixture('fintech-improves.json')), { heuristic: none });
  assert.equal(result.config?.traceIdField, 'trace.id');
  assert.equal(result.choices.traceIdField.source, 'model');
  assert.equal(result.quality?.spans, 21);
  const incomplete = await inferWithAdvisor(fintech, recorded({ traceIdField: 'trace.id' }), { heuristic: none });
  assert.equal(incomplete.config, null);
  assert.match(incomplete.warnings.join('\n'), /together they do not name a trace id/);
});

// ---------------------------------------------------------------------------
// Rejections keep the heuristic
// ---------------------------------------------------------------------------

test('a status field that marks most spans as errors is rejected', async () => {
  const result = await inferWithAdvisor(fintech, recorded(fixture('fintech-bad-status.json')));
  assert.equal(result.config?.statusCodeField, 'code');
  assert.equal(result.choices.statusCodeField.source, 'heuristic');
  assert.equal(result.choices.statusCodeField.path, 'code');
  assert.equal(result.choices.traceIdField.source, 'model', 'the rest of the answer is used');
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /^Model suggested 'http\.status' for status-code-field, rejected because it would mark 100% of the spans as errors .*kept 'code'\.$/);
});

test('a time field that does not parse is rejected', async () => {
  const result = await inferWithAdvisor(fintech, recorded(fixture('fintech-bad-time.json')));
  assert.equal(result.config?.timestampField, 'ts');
  assert.equal(result.choices.timestampField.source, 'heuristic');
  assert.match(result.warnings.join('\n'), /Model suggested 'payload\.message' for timestamp-field, rejected because 'payload\.message' parses as a time in only 15% of the records/);
});

test('paths that are not fields, and span kinds that do not exist, are rejected role by role', async () => {
  const heuristic = inferTransformConfig(fintech);
  const result = await inferWithAdvisor(fintech, recorded(fixture('fintech-unknown-paths.json')));
  assert.deepEqual(result.config, heuristic.config);
  assert.deepEqual(choicePathsOf(result), choicePathsOf(heuristic));
  assert.equal(result.choices.traceIdField.source, 'heuristic');
  assert.equal(result.choices.serviceNameField.source, 'heuristic');
  assert.equal(result.choices.spanNameField.source, 'model', 'operation is a valid confirmation');
  assert.equal(result.choices.statusCodeField.source, 'heuristic');
  assert.equal(result.spanKinds, undefined);
  const warnings = result.warnings.join('\n');
  for (const unknown of ['trace.identifier', 'service', 'timestamp', 'parent.service', 'error.code']) {
    assert.match(warnings, new RegExp(`Model suggested .*'${unknown.replace('.', '\\.')}'.*rejected because '${unknown.replace('.', '\\.')}' is not a field of these logs`), unknown);
  }
  assert.match(warnings, /span kind rule span\.kind = 'server' -> Server, rejected because 'span\.kind' is not a field/);
  assert.match(warnings, /-> Gateway, rejected because 'Gateway' is not a span kind/);
});

test('an answer with its reasons in place of the paths is not used at all, with one warning', async () => {
  // a real claude -p answer for demo/site/data/legacy-logs.json that ignored the schema
  const legacy = JSON.parse(read('demo/site/data/legacy-logs.json')) as object[];
  const heuristic = inferTransformConfig(legacy);
  const answer = {
    traceIdField: 'text.BTMID',
    serviceNameField: 'text.Application holds versioned application names (34 values).',
    spanNameField: 'text.Action is fully filled with 53 operation names that vary within a trace.',
    statusCodeField: 'text.Code is zero in 90% of records and non-zero otherwise, which fits an error code.',
    spanKindRules: 'No categorical field reliably signals incoming or outgoing calls, so no rules are added.',
  };
  const result = await inferWithAdvisor(legacy, async () => answer);
  assert.deepEqual(result.config, heuristic.config);
  assert.equal(result.choices.traceIdField.source, 'heuristic', 'not even the valid role is taken');
  const extra = result.warnings.filter((warning) => !heuristic.warnings.includes(warning));
  assert.equal(extra.length, 1);
  assert.match(extra[0], /did not follow the schema \(3 roles hold text instead of a field path\)/);
  assert.equal(result.advisorError, extra[0]);
});

test('fenced JSON is read; the role with an unknown path keeps the heuristic and warns', async () => {
  const result = await inferWithAdvisor(fintech, recorded(fixture('fintech-fenced.txt')));
  assert.equal(result.choices.traceIdField.source, 'model');
  assert.equal(result.config?.statusCodeField, 'code');
  assert.equal(result.choices.statusCodeField.source, 'heuristic');
  assert.match(result.warnings.join('\n'), /Model suggested 'error_code' for status-code-field, rejected because 'error_code' is not a field of these logs; kept 'code'/);
  assert.equal(result.config?.spanKindRules?.length, 2);
  assert.equal(result.spanKinds?.reason, 'The kafka components are message producers and consumers.');
});

test('a worse trace is rejected: dropping the parent lookup, a service that is not one', async () => {
  const heuristic = inferTransformConfig(fintech);
  const base = fixture('fintech-confirm.json') as Record<string, unknown>;
  const noLookup = await inferWithAdvisor(fintech, recorded({ ...base, parentSpanLookupFields: null, spanKindRules: [] }));
  assert.deepEqual(noLookup.config, heuristic.config);
  assert.match(noLookup.warnings.join('\n'), /Model suggested no field for parent-span-lookup-fields, rejected because a trial run is worse than the heuristic's: 21 spans with 7\.0 roots per trace, against 21 spans with 1\.0/);

  const component = await inferWithAdvisor(fintech, recorded({ ...base, serviceNameField: 'component', spanGroupFields: ['component', 'operation'], spanKindRules: [] }));
  assert.equal(component.config?.serviceNameField, 'service.name');
  assert.deepEqual(component.config?.spanGroupFields, ['service.name', 'operation']);
  assert.equal(component.choices.serviceNameField.source, 'heuristic');
  assert.equal(component.choices.spanGroupFields.source, 'heuristic', 'the grouping is judged together with the service');
  assert.match(component.warnings.join('\n'), /Model suggested 'component' for service-name-field, rejected because a trial run is worse/);
  assert.match(component.warnings.join('\n'), /Model suggested 'component', 'operation' for span-group-fields, rejected because a trial run is worse/);

  // a new span name drags the grouping along, so it is judged on what it really changes
  const severity = await inferWithAdvisor(fintech, recorded({ ...base, spanNameField: 'severity', spanKindRules: [] }));
  assert.equal(severity.config?.spanNameField, 'operation');
  assert.deepEqual(severity.config?.spanGroupFields, ['service.name', 'operation']);
});

test('text without JSON, a bad shape, and an advisor that fails or hangs all keep the heuristic with a warning', async () => {
  const heuristic = inferTransformConfig(fintech);
  const unusable: Array<[string, Advisor, RegExp]> = [
    ['no JSON', recorded(fixture('fintech-no-json.txt')), /answer could not be used: the answer contains no JSON object/],
    ['a number', recorded(42), /neither an object nor text/],
    ['a list', recorded([1, 2]), /neither an object nor text/],
    ['an error', () => Promise.reject(new Error('the advisor answered 502: bad gateway')), /could not be used: the advisor answered 502: bad gateway/],
    ['a throw', () => { throw new Error('boom'); }, /could not be used: boom/],
    ['a hang', () => new Promise<never>(() => undefined), /could not be used: no answer within/],
  ];
  for (const [name, advisor, expected] of unusable) {
    const result = await inferWithAdvisor(fintech, advisor, { timeoutMs: 30 });
    assert.deepEqual(result.config, heuristic.config, name);
    assert.deepEqual(choicePathsOf(result), choicePathsOf(heuristic), name);
    assert.ok(MAPPING_ROLES.every((role) => result.choices[role].source === 'heuristic'), name);
    assert.equal(result.warnings.length, heuristic.warnings.length + 1, name);
    assert.match(result.warnings[result.warnings.length - 1], expected, name);
    assert.match(result.advisorError ?? '', expected, name);
    assert.ok(result.sent.prompt.length > 0, name);
  }
  // a usable answer, even one that changes nothing, is not an advisor error
  const confirmed = await inferWithAdvisor(fintech, () => Promise.resolve({}));
  assert.equal(confirmed.advisorError, undefined);
});

test('an answer with an object of the wrong kind of values is rejected role by role', async () => {
  const result = await inferWithAdvisor(fintech, recorded({ traceIdField: 7, serviceNameField: ['a'], spanGroupFields: 'service.name', parentSpanLookupFields: [1], statusCodeField: false }));
  assert.ok(result.warnings.some((w) => /trace-id-field that was rejected because it is not a path/.test(w)));
  assert.ok(result.warnings.some((w) => /parent-span-lookup-fields that was rejected because it is not a list of paths/.test(w)));
  assert.equal(result.config?.traceIdField, 'trace.id');
});

// ---------------------------------------------------------------------------
// Fixed fields
// ---------------------------------------------------------------------------

test('fixed fields never change, and neither do fixed span kind rules', async () => {
  const fixedRules = [{ match: { component: 'redis-client' }, kind: 'Internal' }];
  const fixed = { spanNameField: 'component', statusCodeField: 'code', spanKindRules: fixedRules };
  const advisor = recorded(fixture('fintech-confirm.json'));
  const result = await inferWithAdvisor(fintech, advisor, { fixed });
  assert.equal(result.config?.spanNameField, 'component');
  assert.equal(result.config?.statusCodeField, 'code');
  assert.deepEqual(result.config?.spanKindRules, fixedRules);
  assert.equal(result.choices.spanNameField.source, 'fixed');
  assert.equal(result.choices.statusCodeField.source, 'fixed');
  assert.equal(result.spanKinds, undefined);
  assert.equal(result.warnings.some((w) => /span-name-field|status-code-field|span kind/.test(w)), false);
  assert.equal(advisor.requests[0].profile.draft.spanKindRulesFixed, true);
  assert.ok(!('spanKindRules' in (advisor.requests[0].schema as { properties: object }).properties));
  assert.ok(!JSON.stringify(advisor.requests[0]).includes('redis-client","kind":"Internal'), 'fixed rules are not sent');
});

// ---------------------------------------------------------------------------
// Regressions found in review: answers that cheat or stall
// ---------------------------------------------------------------------------

test('no worse: a trace id that splits every record into its own trace is rejected', async () => {
  const logs = sensitiveLogs().map((record, i) => ({ ...record, seq: `r${i}` }));
  const heuristic = inferTransformConfig(logs);
  const result = await inferWithAdvisor(logs, () => Promise.resolve({ traceIdField: 'seq' }), { heuristic });
  assert.equal(result.config?.traceIdField, heuristic.config?.traceIdField);
  assert.ok(isWorseTrial({ spans: 36, traces: 36, roots: 36, errors: 0, unparsed: 0 }, { spans: 36, traces: 12, roots: 48, errors: 0, unparsed: 0 }));
});

test('span kinds: two kinds for the same value cancel each other, with a note', async () => {
  const fintech = JSON.parse(read('demo/site/data/fintech-logs.json')) as LogEntry[];
  const result = await inferWithAdvisor(fintech, () => Promise.resolve({
    spanKindRules: [
      { field: 'component', value: 'grpc-server', kind: 'Server' },
      { field: 'component', value: 'grpc-server', kind: 'Client' },
      { field: 'component', value: 'http-client', kind: 'Client' },
    ],
  }));
  const rules = result.spanKinds?.rules ?? [];
  assert.ok(!rules.some((rule) => rule.match.component === 'grpc-server'));
  assert.ok(rules.some((rule) => rule.match.component === 'http-client'));
  assert.ok(result.warnings.some((w) => w.includes('two span kinds')), result.warnings.join('; '));
});

test('parseAdvice stays fast on long text with braces that never close', () => {
  const text = `${'{'.repeat(200_000)} and then {"traceIdField": "x"}`;
  const started = performance.now();
  assert.throws(() => parseAdvice(text));
  assert.ok(performance.now() - started < 1000);
  assert.deepEqual(parseAdvice('Here { is the answer {"a": 1}'), { a: 1 });
});
