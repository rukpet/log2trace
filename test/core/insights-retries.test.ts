/**
 * The retries detector: the same call repeated after it failed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectRetries } from '../../src/core/insights/detect-retries.ts';
import type { Span } from '../../src/core/otel/trace.ts';
import { buildSpanIndex } from '../../src/core/span-index.ts';
import { kv, span, trace } from '../support/trace-builder.ts';
import { demoIndex } from '../support/insights-data.ts';

const failed = (message?: string): Partial<Span> => ({ status: { code: 2, message } });
const ok: Partial<Span> = { status: { code: 1 } };
const retriesOf = (spans: Span[]) => detectRetries(buildSpanIndex(trace(['svc', spans])));

test('retries: incident-cascade has one chain of three failed attempts; the server spans are not counted again', () => {
  const [finding, ...rest] = detectRetries(demoIndex('incident-cascade'));
  assert.deepEqual(rest, []);
  assert.equal(finding.id, 'retry:inc-att-1-c');
  assert.equal(finding.kind, 'retry');
  assert.equal(finding.severity, 'warning');
  assert.equal(finding.title, '`Warehouse/LockInventory` retried: 3 attempts, all failed');
  assert.deepEqual(finding.spans, ['inc-att-1-c', 'inc-att-2-c', 'inc-att-3-c']);
  assert.equal(finding.primary, 'inc-att-1-c');
  assert.equal(finding.impactMs, 1560);
  assert.deepEqual(finding.window, { t0: 60, t1: 2380 });
  assert.deepEqual(finding.facts.slice(0, 4), [['Attempts', '3'], ['Failed', '3'], ['Lost before the last attempt', '1.56s'], ['All attempts', '2.32s']]);
  assert.match(finding.summary, /^3 attempts with their pauses took 2\.32s of 2\.84s; 1\.56s \(55% of the request\) passed before the last attempt started\./);
  assert.equal(finding.facts.length, 7);
});

test('retries: ai-search has one retry after a 429, the last attempt succeeded', () => {
  const [finding, ...rest] = detectRetries(demoIndex('ai-search-trace'));
  assert.deepEqual(rest, []);
  assert.equal(finding.id, 'retry:rag-llm-fail-c');
  assert.equal(finding.severity, 'info');
  assert.equal(finding.title, '`LLMGateway/Generate` retried: 2 attempts, the last succeeded');
  assert.equal(finding.impactMs, 122);
  assert.match(finding.summary, /122\.00ms \(9% of the request\)/);
  assert.match(finding.summary, /"429 Too Many Requests from primary region"/);
});

test('retries: the other demo traces have none', () => {
  for (const name of ['checkout-trace', 'edge-auth-trace', 'worker-pool-trace'] as const) {
    assert.deepEqual(detectRetries(demoIndex(name)), [], name);
  }
});

test('retries: polling, repeated calls without a failure or an attempt number, is not a retry', () => {
  const spans = [span('root', undefined, 0, 1000)];
  for (let i = 0; i < 5; i++) spans.push(span(`poll${i}`, 'root', i * 200, i * 200 + 100, { name: 'poll', ...ok }));
  assert.deepEqual(retriesOf(spans), []);
});

test('retries: a failed call followed by the same call is a retry, and a lost share of 10% makes it a warning', () => {
  const spans = [
    span('root', undefined, 0, 2000),
    span('a', 'root', 0, 100, { name: 'call', ...failed('no') }),
    span('b', 'root', 200, 300, { name: 'call', ...ok }),
  ];
  const [finding] = retriesOf(spans);
  assert.equal(finding.severity, 'warning', '200ms of 2000ms is on the 10% line');
  spans[2] = span('b', 'root', 150, 300, { name: 'call', ...ok });
  assert.equal(retriesOf(spans)[0].severity, 'info', '150ms of 2000ms is below it');
});

test('retries: calls that overlap in time are parallel work, not retries, even when one failed', () => {
  assert.deepEqual(retriesOf([
    span('root', undefined, 0, 100),
    span('a', 'root', 0, 50, { name: 'call', ...failed() }),
    span('b', 'root', 20, 80, { name: 'call' }),
  ]), []);
});

test('retries: attempt numbers chain calls that did not fail', () => {
  const attempt = (n: number, key = 'retry.attempt') => ({ ...ok, attributes: [kv(key, String(n))] });
  const [finding] = retriesOf([
    span('root', undefined, 0, 1000),
    span('a', 'root', 0, 100, { name: 'call', ...attempt(1) }),
    span('b', 'root', 150, 250, { name: 'call', ...attempt(2) }),
    span('c', 'root', 300, 400, { name: 'call', ...attempt(3) }),
  ]);
  assert.equal(finding.title, '`call` retried: 3 attempts, the last succeeded');
  assert.deepEqual(finding.spans, ['a', 'b', 'c']);
  assert.equal(finding.severity, 'warning', '300ms before the last attempt is 30% of the request');
});

test('retries: http.request.resend_count counts from zero', () => {
  const resend = (n: number) => ({ ...ok, attributes: [kv('http.request.resend_count', String(n))] });
  const findings = retriesOf([
    span('root', undefined, 0, 1000),
    span('a', 'root', 0, 100, { name: 'get', ...resend(0) }),
    span('b', 'root', 150, 250, { name: 'get', ...resend(1) }),
    span('x', 'root', 500, 600, { name: 'other', ...resend(0) }),
    span('y', 'root', 650, 700, { name: 'other', ...resend(0) }),
  ]);
  assert.deepEqual(findings.map((f) => f.id), ['retry:a']);
});

test('retries: roots count as siblings, and calls under different parents never chain', () => {
  assert.deepEqual(retriesOf([
    span('r1', undefined, 0, 100, { name: 'job', ...failed() }),
    span('r2', undefined, 200, 300, { name: 'job' }),
  ]).map((f) => f.id), ['retry:r1']);

  assert.deepEqual(retriesOf([
    span('root', undefined, 0, 1000),
    span('p1', 'root', 0, 400),
    span('p2', 'root', 500, 900),
    span('a', 'p1', 10, 100, { name: 'call', ...failed() }),
    span('b', 'p2', 510, 600, { name: 'call' }),
  ]), []);
});

test('retries: a failing call retried many times lists the first attempts and counts the rest', () => {
  const spans = [span('root', undefined, 0, 10_000)];
  for (let i = 0; i < 14; i++) spans.push(span(`t${i}`, 'root', i * 100, i * 100 + 50, { name: 'call', ...failed(`e${i}`) }));
  const [finding] = retriesOf(spans);
  assert.equal(finding.title, '`call` retried: 14 attempts, all failed');
  assert.equal(finding.facts.filter(([label]) => label.startsWith('Attempt ')).length, 10);
  assert.deepEqual(finding.facts[finding.facts.length - 1], ['More attempts', '4']);
});
