// Helpers for tests: read the logs, run the real transform, and describe the spans.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** transformLogs from the repo's built library (npm run build). */
export async function loadTransform() {
  const core = await import(pathToFileURL(join(root, 'dist', 'core.js')).href);
  return core.transformLogs;
}

/** Records of every log file in `dir`, optionally only those of one correlation id / run. */
export function readLogs(dir, { settlement = false } = {}) {
  const records = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.ndjson') || (name === 'settlement.ndjson') !== settlement) continue;
    for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
      if (line) records.push(JSON.parse(line));
    }
  }
  return records;
}

/** Flat description of the spans of TraceData, with the parent resolved to a label "service/name#try". */
export function describeSpans(traceData) {
  const spans = traceData.resourceSpans.flatMap(rs => {
    const service = rs.resource.attributes.find(a => a.key === 'service.name').value.stringValue;
    return rs.scopeSpans.flatMap(ss => ss.spans.map(span => ({ service, span })));
  });
  const byId = new Map(spans.map(s => [s.span.spanId, s]));
  return spans.map(({ service, span }) => {
    const tryNo = span.events[0].attributes.find(a => a.key === 'ctx.try')?.value.intValue;
    const parent = span.parentSpanId ? byId.get(span.parentSpanId) : undefined;
    return {
      id: `${service}/${span.name}${tryNo > 1 ? '#' + tryNo : ''}`,
      parent: parent ? `${parent.service}/${parent.span.name}${labelTry(parent.span)}` : null,
      kind: span.kind,
      error: span.status.code === 2,
      start: BigInt(span.startTimeUnixNano),
      end: BigInt(span.endTimeUnixNano),
      logs: span.events.length,
    };
  });
}

function labelTry(span) {
  const tryNo = span.events[0].attributes.find(a => a.key === 'ctx.try')?.value.intValue;
  return tryNo > 1 ? '#' + tryNo : '';
}
