/**
 * The runtime surface of the `log2trace-ui/core` entry. A name appearing or
 * disappearing here is an API change: update the list on purpose, together with the docs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import * as core from '../src/core/index.ts';
import * as insights from '../src/core/insights/index.ts';
import * as mapping from '../src/core/mapping/index.ts';

const EXPECTED_EXPORTS = [
  'API_ORIGIN',
  'EMPTY_SPAN_SET',
  'MIXED_ORIGIN',
  'Slice',
  'SpanKind',
  'SpanMask',
  'areRequiredExternalFiltersFilled',
  'buildQueryParams',
  'buildSpanIndex',
  'compileFilters',
  'createTraceStore',
  'defineSelector',
  'describeSpan',
  'extractAnyValue',
  'filterSpanIds',
  'formatAbsoluteTime',
  'formatDuration',
  'formatOffset',
  'getField',
  'hoveredSpan',
  'matchSpans',
  'matchSummary',
  'normalizeOptions',
  'selectedSpan',
  'spanKindName',
  'spanSetOf',
  'touches',
  'transformLogs',
];

/** The names of `log2trace-ui/mapping`, which `log2trace-ui/core` must not carry. */
const EXPECTED_MAPPING_EXPORTS = [
  'MAPPING_ROLES',
  'assessMapping',
  'chromeAdvisor',
  'describeMapping',
  'inferTransformConfig',
  'inferWithAdvisor',
  'mappingToAttributes',
  'profileLogs',
  'urlAdvisor',
];

/** The names of `log2trace-ui/insights`, which `log2trace-ui/core` must not carry. */
const EXPECTED_INSIGHTS_EXPORTS = [
  'INSIGHT_DETECTORS',
  'analyzeTrace',
  'buildAnalysisRequest',
  'buildInsightBrief',
  'chromeAdvisor',
  'computeCriticalPath',
  'createInsightsSelector',
  'detectInsights',
  'readAnalysis',
  'splitRefs',
  'urlAdvisor',
];

test('core exports exactly the documented names', () => {
  assert.deepEqual(Object.keys(core).sort(), EXPECTED_EXPORTS);
});

test('mapping exports exactly the documented names', () => {
  assert.deepEqual(Object.keys(mapping).sort(), EXPECTED_MAPPING_EXPORTS);
});

test('insights exports exactly the documented names', () => {
  assert.deepEqual(Object.keys(insights).sort(), EXPECTED_INSIGHTS_EXPORTS);
});

test('the core bundle does not contain the mapping code', async () => {
  const result = await esbuild.build({
    entryPoints: [fileURLToPath(new URL('../src/core/index.ts', import.meta.url))],
    bundle: true,
    write: false,
    metafile: true,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
  });
  const inputs = Object.keys(result.metafile.inputs);
  assert.ok(inputs.some((path) => /core[\\/]transform\.ts$/.test(path)), 'the core bundle has the transform');
  assert.deepEqual(inputs.filter((path) => /core[\\/]mapping[\\/]/.test(path)), []);
});

test('the core bundle does not contain the insights code', async () => {
  const result = await esbuild.build({
    entryPoints: [fileURLToPath(new URL('../src/core/index.ts', import.meta.url))],
    bundle: true,
    write: false,
    metafile: true,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
  });
  assert.deepEqual(Object.keys(result.metafile.inputs).filter((path) => /core[\\/]insights[\\/]/.test(path)), []);
});

test('package.json declares zero runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as Record<string, unknown>;
  assert.equal(pkg.dependencies, undefined, 'log2trace-ui is a zero-dependency library; use devDependencies only');
});
