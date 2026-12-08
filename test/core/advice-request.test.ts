/**
 * Language model advice: what is sent to the advisor, and what never leaves (masking, privacy).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LogEntry } from '../../src/core/index.ts';
import { MAPPING_ROLES, inferTransformConfig, inferWithAdvisor } from '../../src/core/mapping/index.ts';
import { maskValue } from '../../src/core/mapping/privacy.ts';
import { buildAdvisorRequest } from '../../src/core/mapping/request.ts';
import { profileData } from '../../src/core/mapping/profile.ts';
import { SpanKind } from '../../src/core/otel/trace.ts';
import { fintech, logsJson, sensitiveLogs } from '../support/advice-fixtures.ts';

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
// Regressions found in review: privacy of what is sent
// ---------------------------------------------------------------------------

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

test('privacy: a field excluded from the request is not named by the draft, its reasons or its warnings', async () => {
  const logs = sensitiveLogs();
  const hidden = 'byUser.alice_smith@corp_com';
  const inferred = inferTransformConfig(logs);
  assert.ok(inferred.config !== null);
  // The heuristic would not pick this field on its own, so the result is built by hand with the field in the draft.
  const choices = { ...inferred.choices };
  choices.statusCodeField = { path: hidden, confidence: 0.9, reason: `'${hidden}' is zero when the call worked`, alternatives: [], source: 'heuristic' };
  choices.spanGroupFields = { path: ['service', hidden], confidence: 0.8, reason: 'service and operation', alternatives: [], source: 'heuristic' };
  choices.spanNameField = { ...choices.spanNameField, reason: 'varies like alice_smith@corp_com does within a trace' };
  const heuristic = {
    ...inferred,
    choices,
    config: { ...inferred.config, statusCodeField: hidden, spanGroupFields: ['service', hidden] },
    warnings: [...inferred.warnings, `status-code-field '${hidden}' marks no span as an error`, 'a warning that names no field'],
  };

  const data = profileData(logs);
  const request = buildAdvisorRequest(data, heuristic, false);
  const sent = JSON.stringify(request);
  for (const secret of [hidden, 'alice_smith@corp_com', 'alice_smith']) assert.ok(!sent.includes(secret), `sent: ${secret}`);
  assert.ok(request.prompt.includes('a warning that names no field'), 'harmless warnings stay');
  const draft = request.profile.draft;
  assert.equal(draft.config.statusCodeField, null);
  assert.equal(draft.config.spanGroupFields, null);
  assert.ok(draft.roles.statusCodeField.reason.includes('not shared'));
  assert.ok(draft.roles.spanNameField.reason.includes('not shared'));
  assert.equal(draft.config.traceIdField, heuristic.choices.traceIdField.path, 'the other roles are as they were');

  // The model sees null, and a null answer must not remove the heuristic's real choice.
  let asked = '';
  const merged = await inferWithAdvisor(logs, (req) => {
    asked = JSON.stringify(req);
    return Promise.resolve({ statusCodeField: null, spanGroupFields: null, reasons: { statusCodeField: 'none fits' } });
  }, { heuristic });
  assert.ok(!asked.includes('alice_smith'));
  assert.equal(merged.choices.statusCodeField.path, hidden);
  assert.equal(merged.choices.statusCodeField.source, 'heuristic');
  assert.deepEqual(merged.choices.spanGroupFields.path, ['service', hidden]);
  assert.equal(merged.config?.statusCodeField, hidden);
  assert.ok(!merged.warnings.some((w) => w.includes('rejected')), merged.warnings.join('|'));
});

test('privacy: only paths that hold data are hidden; a fixed plain name and the reasons around it are sent as they are', () => {
  // `span` is not in the fintech logs, so it is not in the field list, but it is a name, not data.
  const heuristic = inferTransformConfig(fintech, { fixed: { spanNameField: 'span' } });
  const { draft } = buildAdvisorRequest(profileData(fintech), heuristic, false).profile;
  assert.equal(draft.config.spanNameField, 'span');
  for (const role of MAPPING_ROLES) assert.equal(draft.roles[role].reason, heuristic.choices[role].reason, role);
  assert.deepEqual(draft.warnings, heuristic.warnings);
});
