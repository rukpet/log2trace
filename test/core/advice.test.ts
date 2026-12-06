/**
 * Language model advice: what is sent, how the answer is read and checked, and the advisors.
 *
 * No model and no network: the answers are recorded by hand under `test/fixtures/advice/` and handed
 * back by a fake advisor; `fetch` and `LanguageModel` are replaced.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformLogs, buildSpanIndex, type LogEntry, type TransformConfig } from '../../src/core/index.ts';
import {
  MAPPING_ROLES, describeMapping, inferTransformConfig, inferWithAdvisor, urlAdvisor, chromeAdvisor,
  type Advisor, type AdvisorRequest, type MappingResult,
} from '../../src/core/mapping/index.ts';
import { buildAdvisorRequest, isWorseTrial, maskValue, parseAdvice } from '../../src/core/mapping/advice.ts';
import { profileData } from '../../src/core/mapping/profile.ts';
import { SpanKind } from '../../src/core/otel/trace.ts';

function read(relative: string): string {
  return readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8');
}

function fixture(name: string): unknown {
  const text = read(`test/fixtures/advice/${name}`);
  return name.endsWith('.json') ? JSON.parse(text) as unknown : text;
}

const fintech = JSON.parse(read('demo/data/fintech-logs.json')) as LogEntry[];
const logsJson = JSON.parse(read('demo/logs.json')) as LogEntry[];

/** An advisor that records what it was given and answers with a recorded answer. */
function recorded(answer: unknown): Advisor & { requests: AdvisorRequest[] } {
  const requests: AdvisorRequest[] = [];
  const advisor = ((request: AdvisorRequest) => {
    requests.push(request);
    return Promise.resolve(answer);
  }) as Advisor & { requests: AdvisorRequest[] };
  advisor.requests = requests;
  return advisor;
}

function pathOf(result: MappingResult, role: (typeof MAPPING_ROLES)[number]): string | string[] | null {
  return result.choices[role].path;
}

function rolesOf(result: MappingResult): Record<string, unknown> {
  return Object.fromEntries(MAPPING_ROLES.map((role) => [role, result.choices[role].path]));
}

// ---------------------------------------------------------------------------
// What is sent
// ---------------------------------------------------------------------------

test('maskValue keeps the shape and drops the characters', () => {
  assert.equal(maskValue('pay-trc-901'), 'aaa-aaa-999');
  assert.equal(maskValue('GET /v1/Orders?id=42'), 'AAA /a9/Aaaaaa?aa=99');
  assert.equal(maskValue('a'.repeat(40)), `${'a'.repeat(24)}…`);
  assert.equal(maskValue(''), '');
});

test('the request has no free text and no high-cardinality values, and has the short categorical ones', () => {
  const request = buildAdvisorRequest(profileData(logsJson), inferTransformConfig(logsJson), false);
  const sent = request.prompt + JSON.stringify(request.profile) + JSON.stringify(request.schema);
  const text = (record: LogEntry, key: string): unknown => (record.text as Record<string, unknown>)[key];

  const messages = new Set(logsJson.map((r) => text(r, 'Message')).filter((v): v is string => typeof v === 'string' && v.length > 8));
  const messageIds = new Set(logsJson.map((r) => text(r, 'MessageID')).filter((v): v is string => typeof v === 'string'));
  assert.ok(messages.size > 20 && messageIds.size > 20, 'the dataset has the fields this test is about');
  for (const value of [...messages, ...messageIds]) assert.ok(!sent.includes(JSON.stringify(value).slice(1, -1)), `sent: ${value.slice(0, 60)}`);

  const messageField = request.profile.fields.find((f) => f.path === 'text.Message');
  // free text is described by its statistics only: no values, and no examples, not even masked ones
  assert.ok(messageField && messageField.values === undefined && messageField.examples === undefined);
  // short categorical values of the fields the draft weighs are there, unmasked (the parent lookup here)
  const initiating = request.profile.fields.find((f) => f.path === 'text.InitiatingApplication');
  assert.ok((initiating?.values?.length ?? 0) > 0);
  // a categorical field no role weighs keeps its values to itself
  assert.equal(request.profile.fields.find((f) => f.path === 'text.ClassName')?.values, undefined);

  const fintechRequest = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  const component = fintechRequest.profile.fields.find((f) => f.path === 'component');
  assert.ok(component?.values?.includes('grpc-server') && component.values.includes('kafka-consumer'));
  assert.ok(fintechRequest.prompt.includes('grpc-server'));
  const messageText = new Set(fintech.map((r) => (r.payload as Record<string, unknown>).message as string));
  for (const value of messageText) assert.ok(!fintechRequest.prompt.includes(value), `free text sent: ${value}`);
  const message = fintechRequest.profile.fields.find((f) => f.path === 'payload.message');
  assert.equal(message?.values, undefined);
});

test('unique short values and identifiers are masked, not sent', () => {
  const logs: LogEntry[] = Array.from({ length: 12 }, (_, i) => ({
    request: { id: `pay-trc-${900 + i}` },
    uuid: `3f2b8c1e-4d5a-4e6f-9a7b-${String(i).padStart(12, '0')}`,
    note: `order shipped to warehouse ${i}`,
    service: i % 2 === 0 ? 'api' : 'worker',
    ts: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
  }));
  const request = buildAdvisorRequest(profileData(logs), inferTransformConfig(logs), false);
  const sent = JSON.stringify(request.profile);
  assert.ok(!sent.includes('pay-trc-90') && !sent.includes('3f2b8c1e') && !sent.includes('warehouse'));
  assert.deepEqual(request.profile.fields.find((f) => f.path === 'request.id')?.examples, ['aaa-aaa-999']);
  assert.deepEqual(request.profile.fields.find((f) => f.path === 'service')?.values, ['api', 'worker']);
  assert.equal(request.profile.fields.find((f) => f.path === 'ts')?.values, undefined);
  assert.equal(request.profile.fields.find((f) => f.path === 'ts')?.timeFormat, 'iso');
});

test('the request stays bounded for a profile of 400 fields', () => {
  const logs: LogEntry[] = Array.from({ length: 300 }, (_, i) => {
    const record: LogEntry = { trace: `t${i % 10}`, service: `s${i % 4}`, op: `o${i % 7}`, ts: 1_700_000_000_000 + i * 1000 };
    for (let f = 0; f < 396; f++) record[`k${f}`] = `v${(i + f) % 25}`;
    return record;
  });
  const request = buildAdvisorRequest(profileData(logs), inferTransformConfig(logs), false);
  assert.ok(request.profile.fields.length <= 150, `${request.profile.fields.length} fields`);
  assert.ok(request.profile.omittedFields >= 250);
  assert.ok(request.prompt.length < 150_000, `${request.prompt.length} characters`);
  assert.ok(request.profile.fields.filter((f) => f.values !== undefined).length <= 60);
  // the fields the draft chose are never the ones left out
  for (const role of MAPPING_ROLES) {
    const path = request.profile.draft.config[role];
    for (const p of path === null ? [] : typeof path === 'string' ? [path] : path) assert.ok(request.profile.fields.some((f) => f.path === p), p);
  }
});

test('the schema allows only listed paths and the span kinds the transform knows', () => {
  const request = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  const schema = request.schema as { properties: Record<string, Record<string, unknown> & { anyOf: Array<{ items?: { enum: string[] } }>; enum: string[]; items: { properties: Record<string, { enum: string[] }> } }>; required: string[] };
  const paths = request.profile.fields.map((f) => f.path);
  assert.deepEqual(schema.properties.traceIdField.enum, paths);
  assert.deepEqual(schema.properties.timestampField.enum, ['ts']);
  assert.deepEqual(schema.properties.statusCodeField.anyOf[1], { type: 'null' });
  assert.deepEqual(schema.properties.spanGroupFields.anyOf[0].items?.enum, paths);
  const rule = schema.properties.spanKindRules.items.properties;
  assert.ok(rule.field.enum.includes('component') && !rule.field.enum.includes('payload.message'));
  assert.deepEqual(rule.kind.enum, ['Internal', 'Server', 'Client', 'Producer', 'Consumer']);
  assert.ok(rule.kind.enum.every((k: string) => typeof SpanKind[k as keyof typeof SpanKind] === 'number'));
  assert.ok(schema.required.includes('reasons'));
  assert.ok(!('spanKindRules' in (buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), true).schema as { properties: object }).properties));
});

test('the draft carries keyword span kind suggestions, which the heuristic never applies', () => {
  const heuristic = inferTransformConfig(fintech);
  const request = buildAdvisorRequest(profileData(fintech), heuristic, false);
  const suggestions = request.profile.draft.spanKindSuggestions;
  assert.ok(suggestions.length >= 6 && suggestions.every((s) => s.field === 'component'));
  assert.deepEqual(suggestions.find((s) => s.value === 'kafka-producer'), { field: 'component', value: 'kafka-producer', kind: 'Producer' });
  assert.equal(heuristic.config?.spanKindRules, undefined);
  assert.equal(heuristic.spanKinds, undefined);
  // logs.json: a class name that merely contains "Producer" is not a whole word
  const logsRequest = buildAdvisorRequest(profileData(logsJson), inferTransformConfig(logsJson), false);
  assert.ok(!logsRequest.profile.draft.spanKindSuggestions.some((s) => /BuildFinalizedProductsInfo/.test(s.value)));
});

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
  assert.deepEqual(rolesOf(result), rolesOf(heuristic));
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
  // a real claude -p answer for demo/logs.json that ignored the schema
  const legacy = JSON.parse(read('demo/logs.json')) as object[];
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
    assert.deepEqual(rolesOf(result), rolesOf(heuristic), name);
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
// Advisors
// ---------------------------------------------------------------------------

test('urlAdvisor posts { prompt, schema, profile } as JSON and returns the parsed body', async () => {
  const request = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  const calls: Array<{ url: string; init: { method: string; headers: Record<string, string>; body: string } }> = [];
  const advisor = urlAdvisor('/api/mapping-advice', {
    fetchImpl: (url, init) => {
      calls.push({ url, init });
      return Promise.resolve({ status: 200, text: () => Promise.resolve('{"traceIdField":"trace.id"}') });
    },
  });
  assert.deepEqual(await advisor(request), { traceIdField: 'trace.id' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/mapping-advice');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0].init.body), { prompt: request.prompt, schema: request.schema, profile: request.profile });
});

test('urlAdvisor: a non-200 answer, a body that is not JSON, and a refused request are errors', async () => {
  const request = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  const answering = (status: number, body: string) => urlAdvisor('/x', { fetchImpl: () => Promise.resolve({ status, text: () => Promise.resolve(body) }) });
  await assert.rejects(answering(501, 'claude is not installed on this server')(request), /answered 501: claude is not installed/);
  await assert.rejects(answering(204, '')(request), /answered 204$/);
  await assert.rejects(answering(200, '<html>login</html>')(request), /did not answer with JSON/);
  await assert.rejects(urlAdvisor('/x', { fetchImpl: () => Promise.reject(new TypeError('Failed to fetch')) })(request), /Failed to fetch/);
  const hung = urlAdvisor('/x', {
    timeoutMs: 20,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      (init.signal as AbortSignal).addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  await assert.rejects(hung(request), /did not answer within/);
});

test('an HTTP error from the URL ends with the heuristic and a warning', async () => {
  const heuristic = inferTransformConfig(fintech);
  const advisor = urlAdvisor('/api/mapping-advice', { fetchImpl: () => Promise.resolve({ status: 502, text: () => Promise.resolve('claude failed') }) });
  const result = await inferWithAdvisor(fintech, advisor);
  assert.deepEqual(result.config, heuristic.config);
  assert.match(result.warnings[result.warnings.length - 1], /the advisor answered 502: claude failed/);
});

test('chromeAdvisor uses LanguageModel with the schema as a response constraint', async () => {
  const request = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  const seen: Array<{ prompt: string; options: unknown }> = [];
  let destroyed = 0;
  const original = Reflect.get(globalThis, 'LanguageModel') as unknown;
  Reflect.set(globalThis, 'LanguageModel', {
    availability: () => Promise.resolve('available'),
    create: () => Promise.resolve({
      prompt: (prompt: string, options: unknown) => { seen.push({ prompt, options }); return Promise.resolve('```json\n{"traceIdField":"trace.id"}\n```'); },
      destroy: () => { destroyed++; },
    }),
  });
  try {
    const answer = await chromeAdvisor()(request);
    assert.equal(answer, '```json\n{"traceIdField":"trace.id"}\n```');
    assert.deepEqual(parseAdvice(answer), { traceIdField: 'trace.id' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].prompt, request.prompt);
    assert.deepEqual(seen[0].options, { responseConstraint: request.schema });
    assert.equal(destroyed, 1);
  } finally {
    if (original === undefined) Reflect.deleteProperty(globalThis, 'LanguageModel');
    else Reflect.set(globalThis, 'LanguageModel', original);
  }
});

test('chromeAdvisor says why when the model is missing, unavailable, too small or rejects the schema', async () => {
  const request = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  const original = Reflect.get(globalThis, 'LanguageModel') as unknown;
  try {
    Reflect.deleteProperty(globalThis, 'LanguageModel');
    await assert.rejects(chromeAdvisor()(request), /built-in Chrome model is not available here/);

    Reflect.set(globalThis, 'LanguageModel', { availability: () => Promise.resolve('unavailable'), create: () => Promise.reject(new Error('no')) });
    await assert.rejects(chromeAdvisor()(request), /unavailable on this device/);
    const heuristic = inferTransformConfig(fintech);
    const result = await inferWithAdvisor(fintech, chromeAdvisor());
    assert.deepEqual(result.config, heuristic.config);
    assert.match(result.warnings[result.warnings.length - 1], /unavailable on this device/);

    Reflect.set(globalThis, 'LanguageModel', {
      availability: () => Promise.resolve('available'),
      create: () => Promise.resolve({ inputQuota: 10, measureInputUsage: () => Promise.resolve(5000), prompt: () => Promise.resolve('{}') }),
    });
    await assert.rejects(chromeAdvisor()(request), /larger than what the built-in Chrome model accepts/);

    const options: unknown[] = [];
    Reflect.set(globalThis, 'LanguageModel', {
      availability: () => Promise.resolve('downloadable'),
      create: () => Promise.resolve({
        prompt: (_prompt: string, o?: unknown) => {
          options.push(o);
          return o === undefined ? Promise.resolve('{"traceIdField":"trace.id"}') : Promise.reject(Object.assign(new Error('bad schema'), { name: 'SyntaxError' }));
        },
      }),
    });
    assert.equal(await chromeAdvisor()(request), '{"traceIdField":"trace.id"}');
    assert.equal(options.length, 2, 'asked again without the constraint');
  } finally {
    if (original === undefined) Reflect.deleteProperty(globalThis, 'LanguageModel');
    else Reflect.set(globalThis, 'LanguageModel', original);
  }
});

test('urlAdvisor aborts its request when the signal aborts, and says it was cancelled rather than slow', async () => {
  const request = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  let seen: AbortSignal | undefined;
  const advisor = urlAdvisor('/x', {
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      seen = init.signal as AbortSignal;
      seen.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  const controller = new AbortController();
  const asked = advisor(request, controller.signal);
  const rejected = assert.rejects(asked, /the request was cancelled/);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(seen?.aborted, false);
  controller.abort();
  await rejected;
  assert.equal(seen?.aborted, true, 'the fetch itself was aborted');

  // already cancelled: nothing is sent
  let sent = 0;
  const idle = urlAdvisor('/x', { fetchImpl: () => { sent++; return Promise.reject(new Error('no')); } });
  await assert.rejects(idle(request, controller.signal), /cancelled/);
  assert.equal(sent, 0);
});

test('chromeAdvisor passes the signal to the model and destroys the session when it aborts', async () => {
  const request = buildAdvisorRequest(profileData(fintech), inferTransformConfig(fintech), false);
  const original = Reflect.get(globalThis, 'LanguageModel') as unknown;
  const controller = new AbortController();
  const seen: { create?: unknown; prompt?: unknown } = {};
  let destroyed = 0;
  Reflect.set(globalThis, 'LanguageModel', {
    availability: () => Promise.resolve('available'),
    create: (options: unknown) => {
      seen.create = options;
      return Promise.resolve({
        prompt: (_prompt: string, options: { signal: AbortSignal }) => {
          seen.prompt = options;
          // never answers, but stops when the signal aborts, as Chrome does
          return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted by the signal'))));
        },
        destroy: () => { destroyed++; },
      });
    },
  });
  try {
    const asked = chromeAdvisor()(request, controller.signal);
    const rejected = assert.rejects(asked, /aborted by the signal/);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((seen.create as { signal?: unknown }).signal, controller.signal);
    assert.equal((seen.prompt as { signal?: unknown }).signal, controller.signal);
    assert.equal(destroyed, 0);
    controller.abort();
    assert.equal(destroyed, 1, 'the session is destroyed as soon as the signal aborts');
    await rejected;

    // cancelled before it started: the model is not touched
    let created = 0;
    Reflect.set(globalThis, 'LanguageModel', { availability: () => Promise.resolve('available'), create: () => { created++; return Promise.reject(new Error('no')); } });
    await assert.rejects(chromeAdvisor()(request, controller.signal), /cancelled/);
    assert.equal(created, 0);
  } finally {
    if (original === undefined) Reflect.deleteProperty(globalThis, 'LanguageModel');
    else Reflect.set(globalThis, 'LanguageModel', original);
  }
});

test('inferWithAdvisor gives the advisor a signal, aborts it on cancel and on timeout, and keeps the heuristic', async () => {
  const heuristic = inferTransformConfig(fintech);
  const signals: Array<AbortSignal | undefined> = [];
  const hanging: Advisor = (_request, signal) => {
    signals.push(signal as AbortSignal | undefined);
    return new Promise(() => undefined); // ignores the signal
  };

  // cancelled while the advisor is working: returns at once, without waiting for it
  const controller = new AbortController();
  const pending = inferWithAdvisor(fintech, hanging, { timeoutMs: 60_000, signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(signals[0]?.aborted, false);
  controller.abort();
  const cancelled = await pending;
  assert.equal(signals[0]?.aborted, true, 'the advisor is told to stop');
  assert.deepEqual(cancelled.config, heuristic.config);
  assert.match(cancelled.warnings[cancelled.warnings.length - 1], /the request was cancelled/);
  assert.match(cancelled.advisorError ?? '', /cancelled/);

  // too slow: the same abort, with the timeout message (and no timer is left running)
  const slow = await inferWithAdvisor(fintech, hanging, { timeoutMs: 20 });
  assert.equal(signals[1]?.aborted, true);
  assert.match(slow.warnings[slow.warnings.length - 1], /no answer within/);

  // cancelled before it started: the advisor is not asked
  const before = await inferWithAdvisor(fintech, hanging, { signal: controller.signal });
  assert.equal(signals.length, 2);
  assert.match(before.warnings[before.warnings.length - 1], /not asked: the request was cancelled/);
});

// ---------------------------------------------------------------------------
// Regressions found in review: privacy of what is sent, answers that cheat or stall
// ---------------------------------------------------------------------------

/** 36 records in 12 traces from 3 users, with personal and secret fields next to the mapping ones. */
function sensitiveLogs(): LogEntry[] {
  const users = [
    { email: 'alice.smith@corp.com', card: '4111-1111-1111-1111', phone: '+1 555 0100', ip: '10.0.0.12', pass: 'Hunter2!' },
    { email: 'bob@corp.com', card: '5500-0000-0000-0004', phone: '+1 555 0101', ip: '10.0.0.13', pass: 'letmein1' },
    { email: 'carol.jones@corp.com', card: '3400-000000-00009', phone: '+1 555 0102', ip: '10.0.0.14', pass: 'qwerty' },
  ];
  const services = ['api', 'auth', 'db'];
  const logs: LogEntry[] = [];
  for (let t = 0; t < 12; t++) {
    const user = users[t % 3];
    for (let s = 0; s < 3; s++) {
      logs.push({
        ts: new Date(Date.UTC(2026, 0, 1, 0, 0, t, s * 10)).toISOString(),
        traceId: `trace-${t}`, service: services[s], op: ['GET /x', 'login', 'query'][s],
        ...(s > 0 ? { caller: services[s - 1] } : {}),
        user: { email: user.email, card: user.card, phone: user.phone }, clientIp: user.ip, password: user.pass,
        session_token: `tok_${t % 3}a9f`, apiKey: 'sk-live-ABCDEFG12345',
        headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.e30.x' },
        byUser: { [user.email.replace(/\./g, '_')]: 1 },
      } as LogEntry);
    }
  }
  return logs;
}

test('privacy: personal and secret values never leave, even when they repeat; data used as keys drops the field', async () => {
  const logs = sensitiveLogs();
  let sent = '';
  await inferWithAdvisor(logs, (request) => { sent = JSON.stringify(request); return Promise.resolve({}); });
  for (const secret of ['alice.smith@corp.com', 'bob@corp.com', '4111-1111-1111-1111', '+1 555 0100', '10.0.0.12', 'Hunter2!',
    'tok_0a9f', 'sk-live-ABCDEFG12345', 'Bearer eyJ', 'alice_smith@corp_com']) {
    assert.ok(!sent.includes(secret), `sent: ${secret}`);
  }
  // the mapping fields still carry their categories
  assert.ok(sent.includes('"login"') && sent.includes('"auth"'));
});

test('no worse: a trace id that splits every record into its own trace is rejected', async () => {
  const logs = sensitiveLogs().map((record, i) => ({ ...record, seq: `r${i}` }));
  const heuristic = inferTransformConfig(logs);
  const result = await inferWithAdvisor(logs, () => Promise.resolve({ traceIdField: 'seq' }), { heuristic });
  assert.equal(result.config?.traceIdField, heuristic.config?.traceIdField);
  assert.ok(isWorseTrial({ spans: 36, traces: 36, roots: 36, errors: 0, unparsed: 0 }, { spans: 36, traces: 12, roots: 48, errors: 0, unparsed: 0 }));
});

test('span kinds: two kinds for the same value cancel each other, with a note', async () => {
  const fintech = JSON.parse(read('demo/data/fintech-logs.json')) as LogEntry[];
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
