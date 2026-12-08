/**
 * Changing `mapping-advisor` after an advisor has answered: the new advisor is asked around the clean
 * heuristic mapping, not around what the earlier one left (its warning, its span kind rules, its choices),
 * and removing the advisor brings the heuristic mapping back.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { LogEntry, TransformConfig } from '../../src/core/index.ts';
import type { Advisor, AdvisorRequest, MappingResult } from '../../src/core/mapping/index.ts';
import { mappingSource, MappingState, type MappingChange } from '../../src/element/mapping-state.ts';
import type { TraceVisualizerConfig } from '../../src/element/config.ts';
import { MAPPING_API } from '../support/mapping-api.ts';

const fintech = JSON.parse(readFileSync(new URL('../../demo/site/data/fintech-logs.json', import.meta.url), 'utf8')) as LogEntry[];
const confirm = JSON.parse(readFileSync(new URL('../fixtures/advice/fintech-confirm.json', import.meta.url), 'utf8')) as unknown;
const noRules = JSON.parse(readFileSync(new URL('../fixtures/advice/fintech-improves.json', import.meta.url), 'utf8')) as unknown;

const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
const FAILED = /could not be used/;

interface Rig {
  readonly state: MappingState;
  readonly changes: Array<{ result: MappingResult | null; change: MappingChange }>;
  readonly refined: TransformConfig[];
  readonly requests: AdvisorRequest[];
  /** The page switches to this advisor (the config changes, the state is told). */
  use(answer: () => Promise<unknown>): void;
  /** The page removes `mapping-advisor`. */
  remove(): void;
}

/** A state whose advisor is whatever `use` last set; the element's config follows. */
function rig(): Rig {
  const changes: Rig['changes'] = [];
  const refined: TransformConfig[] = [];
  const requests: AdvisorRequest[] = [];
  let answer: (() => Promise<unknown>) | undefined;
  let config: TraceVisualizerConfig = { autoMapping: true };
  let generation = 0;
  const advisor: Advisor = (request) => {
    requests.push(request);
    return (answer as () => Promise<unknown>)();
  };
  const state = new MappingState((result, change) => changes.push({ result, change }), {
    config: () => config,
    refined: (_logs, next) => refined.push(next),
    advisor: () => (answer === undefined ? undefined : advisor),
  });
  return {
    state, changes, refined, requests,
    use(next) { answer = next; config = { autoMapping: true, mappingAdvisor: `/advisor-${++generation}` }; state.reconsult(); },
    remove() { answer = undefined; config = { autoMapping: true }; state.restoreHeuristic(); },
  };
}

function current(state: MappingState): MappingResult {
  assert.ok(state.result !== null, 'a mapping is applied');
  return state.result;
}

test('a working advisor after a failed one is asked, and answers, around the clean heuristic', async () => {
  const r = rig();
  r.state.resolve(fintech, { autoMapping: true }, MAPPING_API);
  const heuristicWarnings = [...current(r.state).warnings];

  r.use(() => Promise.reject(new Error('the advisor answered 502: claude exited with an error')));
  await settled();
  assert.match(current(r.state).warnings.join('\n'), FAILED, 'the failure is reported');

  r.use(() => Promise.resolve(confirm));
  await settled();
  assert.equal(r.requests.length, 2);
  assert.ok(!FAILED.test(JSON.stringify(r.requests[1])),'the first advisor\'s failure is not part of the question to the second');
  const result = current(r.state);
  assert.equal(mappingSource(result), 'model');
  assert.doesNotMatch(result.warnings.join('\n'), FAILED, 'and does not stay in the result');
  for (const warning of heuristicWarnings) assert.ok(result.warnings.includes(warning), 'the heuristic\'s own warnings stay');
});

test('an advisor that proposes no span kind rules replaces the rules of the one before it', async () => {
  const r = rig();
  r.state.resolve(fintech, { autoMapping: true }, MAPPING_API);

  r.use(() => Promise.resolve(confirm));
  await settled();
  assert.equal(current(r.state).config?.spanKindRules?.length, 7);
  const rules = r.refined.length;

  r.use(() => Promise.resolve(noRules));
  await settled();
  const result = current(r.state);
  assert.equal(result.config?.spanKindRules, undefined, 'the old rules are not kept in the config');
  assert.equal(result.spanKinds, undefined, 'nor shown');
  assert.equal(r.refined.length, rules + 1, 'the trace is built again without the rules');
  assert.equal(r.refined[rules].spanKindRules, undefined);
});

test('removing the advisor restores the heuristic mapping, indexes the logs again and tells the page', async () => {
  const r = rig();
  r.state.resolve(fintech, { autoMapping: true }, MAPPING_API);
  const heuristic = current(r.state);

  r.use(() => Promise.resolve(confirm));
  await settled();
  assert.equal(mappingSource(current(r.state)), 'model');
  const changes = r.changes.length;
  const refined = r.refined.length;

  r.remove();
  assert.equal(mappingSource(current(r.state)), 'heuristic');
  assert.deepEqual(current(r.state).config, heuristic.config);
  assert.deepEqual(current(r.state).choices, heuristic.choices);
  assert.equal(r.refined.length, refined + 1, 'the logs are shown with the heuristic config again');
  assert.deepEqual(r.refined[refined], heuristic.config);
  assert.equal(r.changes.length, changes + 1);
  assert.equal(r.changes[changes].change, 'applied', 'mapping-applied fires');

  r.use(() => Promise.resolve(confirm)); // and the advisor can be set again
  await settled();
  assert.equal(mappingSource(current(r.state)), 'model');
});

test('removing the advisor after one that kept the config only updates the result', async () => {
  const r = rig();
  r.state.resolve(fintech, { autoMapping: true }, MAPPING_API);
  r.use(() => Promise.resolve(noRules));
  await settled();
  assert.equal(mappingSource(current(r.state)), 'model', 'the model confirmed the fields');
  const changes = r.changes.length;

  r.remove();
  assert.equal(mappingSource(current(r.state)), 'heuristic');
  assert.equal(r.refined.length, 0, 'the config is the same: nothing is indexed again');
  assert.equal(r.changes.length, changes + 1);
  assert.equal(r.changes[changes].change, 'updated');
});

test('removing the advisor with its answer still on the way drops the answer', async () => {
  const r = rig();
  r.state.resolve(fintech, { autoMapping: true }, MAPPING_API);
  let release: (value: unknown) => void = () => undefined;
  r.use(() => new Promise((resolve) => { release = resolve; }));
  await settled();
  r.remove();
  release(confirm);
  await settled();
  assert.equal(mappingSource(current(r.state)), 'heuristic');
  assert.equal(r.refined.length, 0);
});
