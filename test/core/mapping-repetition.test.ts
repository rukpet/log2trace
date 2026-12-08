/**
 * One opaque value in all records is the trace id. When its spans last as long as the trace itself, the
 * file looks like one flow repeated (a batch of independent runs under one job id, requests that all carry
 * a build id): the constant stays, and the field that splits the repetitions is offered with a warning.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { infer } from '../support/mapping-assertions.ts';
import { batch, orders, transaction, type Scenario } from '../support/mapping-repetition.ts';
import { generateFlatLogs } from '../support/mapping-demo.ts';
import { rotationOf } from '../../src/core/mapping/repetition.ts';

const SEEDS = [1, 2, 3];

const WARNING = /look like \d+ repetitions of one flow under one '([^']+)' value, shown as one trace\. To see each repetition as its own trace, set trace-id-field="([^"]+)"\./;

/** The trace id and what was offered, from the warning and the first alternative. */
function outcome(scenario: Scenario): { trace: string | undefined; offered: string | undefined; confidence: number; alternative: string | undefined } {
  const result = infer(scenario.logs);
  const warning = result.warnings.map((text) => WARNING.exec(text)).find(Boolean);
  const choice = result.choices.traceIdField;
  assert.equal(result.config?.traceIdField, choice.path);
  if (warning) assert.equal(warning[1], result.config?.traceIdField, 'the warning names the trace id');
  return { trace: result.config?.traceIdField, offered: warning?.[2], confidence: choice.confidence, alternative: choice.alternatives[0]?.path as string | undefined };
}

test('one transaction, with or without a caller account or load-balanced nodes: the constant, no offer', () => {
  for (const [nodes, id] of [[0, 'F'], [2, 'G2'], [3, 'G3']] as const) {
    for (const seed of SEEDS) {
      const scenario = transaction(id, seed, nodes);
      const { trace, offered, confidence } = outcome(scenario);
      assert.equal(trace, scenario.fields.const, `${id} seed ${seed}`);
      assert.equal(offered, undefined, `${id} seed ${seed}`);
      assert.ok(confidence >= 0.6, `${id} seed ${seed}: ${confidence}`);
    }
  }
});

test('a batch of independent runs under one job id: the job is the trace id, the run item is offered, never a worker or a lane', () => {
  const cases: [string, 'seq' | 'parallel4' | 'pool4', boolean][] = [
    ['B', 'seq', false], ['C', 'parallel4', false], ['C2', 'pool4', false],
  ];
  for (const [id, how, runner] of cases) {
    for (const seed of SEEDS) {
      const scenario = batch(id, seed, how, runner);
      const { trace, offered, confidence, alternative } = outcome(scenario);
      const label = `${id} seed ${seed}`;
      assert.equal(trace, scenario.fields.const, label);
      assert.equal(offered, scenario.fields.item, label);
      assert.equal(alternative, scenario.fields.item, label);
      assert.ok(confidence < 0.6, `${label}: ${confidence}`);
    }
  }
});

test('a batch with a runner that logs the start and the end of the job: the job stays the trace id, a worker or lane is never offered', () => {
  // The runs name the runner as their caller, but the runner's own records have no item: the item's groups
  // leave the runs' top spans without a parent, so their trees are not complete and nothing is offered.
  for (const seed of SEEDS) {
    const scenario = batch('A', seed, 'seq', true);
    const { trace, offered } = outcome(scenario);
    assert.equal(trace, scenario.fields.const);
    assert.notEqual(offered, scenario.fields.worker);
    assert.notEqual(offered, scenario.fields.lane);
  }
});

test('independent requests that all carry a build id: the build is the trace id, the order is offered, never an instance or a customer', () => {
  const cases: [string, 'web' | 'seq', boolean, boolean][] = [
    ['D', 'web', false, false], ['E', 'seq', false, false], ['H', 'web', true, false],
    ['Dopt', 'web', false, true], ['Eopt', 'seq', false, true],
  ];
  for (const [id, how, customer, optional] of cases) {
    for (const seed of SEEDS) {
      const scenario = orders(id, seed, how, customer, {}, optional);
      const { trace, offered, confidence, alternative } = outcome(scenario);
      const label = `${id} seed ${seed}`;
      assert.equal(trace, scenario.fields.const, label);
      assert.equal(offered, scenario.fields.order, label);
      assert.equal(alternative, scenario.fields.order, label);
      assert.ok(confidence < 0.6, `${label}: ${confidence}`);
    }
  }
});

test('the offer names its trial in the alternative and keeps the constant as the trace id of the config', () => {
  const scenario = orders('D', 1, 'web', false);
  const result = infer(scenario.logs);
  assert.equal(result.config?.traceIdField, scenario.fields.const);
  const choice = result.choices.traceIdField;
  assert.match(choice.reason, /which looks like one flow repeated/);
  assert.equal(choice.alternatives[0].path, scenario.fields.order);
  assert.match(choice.alternatives[0].reason, /splits the records into 40 traces of complete trees \(1 root per trace in a trial run\)/);
  assert.ok(choice.alternatives[0].confidence < choice.confidence);
  assert.equal(result.quality?.traces, 1);
});

test('a fixed trace id is never overridden and brings no offer', () => {
  const scenario = orders('D', 1, 'web', false);
  const result = infer(scenario.logs, { fixed: { traceIdField: scenario.fields.instance } });
  assert.equal(result.config?.traceIdField, scenario.fields.instance);
  assert.equal(result.choices.traceIdField.source, 'fixed');
  assert.ok(!result.warnings.some((text) => WARNING.test(text)));
});

test('a constant hash on records with no parent links: one trace would be no tree, so the field that splits the records stays', () => {
  const logs = generateFlatLogs(5000).map(({ traceId, ...rest }) => ({ ...rest, ref: traceId, build: 'a41f9c07d2e85b36' }));
  const result = infer(logs);
  assert.equal(result.config?.traceIdField, 'requestId');
  assert.ok((result.quality?.traces ?? 0) > 1);
  assert.ok(result.choices.traceIdField.alternatives.some((alternative) => alternative.path === 'build'));
  assert.ok(!result.warnings.some((text) => WARNING.test(text)));
});

test('the constant chosen as the trace id is not listed among its own alternatives', () => {
  for (const scenario of [orders('D', 1, 'web', false), transaction('F', 1, 0)]) {
    const choice = infer(scenario.logs).choices.traceIdField;
    assert.ok(choice.alternatives.every((alternative) => alternative.path !== choice.path), scenario.id);
  }
});

test('rotation: a field with two values cannot tell a rotation from runs taking turns', () => {
  const records = Array.from({ length: 20 }, (_, i) => ({ side: i % 2 === 0 ? 'a' : 'b', lane: String(i % 4) }));
  assert.equal(rotationOf(records, 'side'), -1);
  assert.equal(rotationOf(records, 'lane'), 1);
});
