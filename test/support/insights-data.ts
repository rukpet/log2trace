/**
 * The traces the insight tests share: the OTel demo traces, a seeded 50K-span trace from the
 * perf generator, and a helper that reads the critical path as numbers by (service, name).
 *
 * Not a test itself (the runner only picks up `*.test.ts`).
 */

import { computeCriticalPath } from '../../src/core/insights/critical-path.ts';
import type { CriticalPath } from '../../src/core/insights/types.ts';
import type { TraceData } from '../../src/core/otel/trace.ts';
import { buildSpanIndex, type SpanIndex } from '../../src/core/span-index.ts';
import { readDemoJson } from './demo-data.ts';

/** The five OTel demo traces of `demo/site/data/`, by file name without the extension. */
export const OTEL_DEMOS = ['incident-cascade', 'ai-search-trace', 'worker-pool-trace', 'checkout-trace', 'edge-auth-trace'] as const;

const demoIndexes = new Map<string, SpanIndex>();

/** The index of a demo trace, built once and shared. Treat it as read-only. */
export function demoIndex(name: (typeof OTEL_DEMOS)[number]): SpanIndex {
  let index = demoIndexes.get(name);
  if (index === undefined) {
    index = buildSpanIndex(readDemoJson(`data/${name}.json`) as TraceData);
    demoIndexes.set(name, index);
  }
  return index;
}

// Demo JS is loaded by computed URL so the test type-check does not pull the demo files in.
const perfGen = await import(new URL('../../demo/site/perf-gen.js', import.meta.url).href) as {
  generateTrace: (options: { n: number; seed?: number }) => { traceData: TraceData };
};

const perfIndexes = new Map<number, SpanIndex>();

/** The index of a seeded `perf-gen` trace with `n` spans, built once and shared. */
export function perfIndex(n: number): SpanIndex {
  let index = perfIndexes.get(n);
  if (index === undefined) {
    index = buildSpanIndex(perfGen.generateTrace({ n }).traceData);
    perfIndexes.set(n, index);
  }
  return index;
}

/** Milliseconds of the path per `name (service)`; waits are keyed `queue wait before <name>`. */
export function pathMs(index: SpanIndex, path: CriticalPath = computeCriticalPath(index)): Map<string, number> {
  const t = index.table;
  const sums = new Map<string, number>();
  for (const segment of path.segments) {
    const name = t.names[t.nameId[segment.row]];
    const key = segment.wait ? `queue wait before ${name}` : `${name} (${t.services[t.svc[segment.row]]})`;
    sums.set(key, (sums.get(key) ?? 0) + (segment.to - segment.from));
  }
  return sums;
}

/** Whether a path holds the invariants: ascending, contiguous from the root's start to its clamped end, summing to `totalMs`. */
export function pathProblems(index: SpanIndex, path: CriticalPath): string[] {
  const problems: string[] = [];
  if (path.root < 0) return index.size === 0 ? [] : ['no root for a non-empty trace'];
  const t = index.table;
  let cursor = t.start[path.root];
  let sum = 0;
  for (const segment of path.segments) {
    if (!(segment.to > segment.from)) problems.push(`empty segment of ${segment.spanId}`);
    if (Math.abs(segment.from - cursor) > 1e-9) problems.push(`gap or overlap before ${segment.spanId}: ${cursor} → ${segment.from}`);
    cursor = segment.to;
    sum += segment.to - segment.from;
  }
  if (path.segments.length > 0 && Math.abs(cursor - Math.max(t.end[path.root], t.start[path.root])) > 1e-9) problems.push('does not end at the root end');
  if (Math.abs(sum - path.totalMs) > 1e-6) problems.push(`segments sum to ${sum}, not ${path.totalMs}`);
  return problems;
}
