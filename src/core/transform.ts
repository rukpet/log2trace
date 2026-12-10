/**
 * Data flow step 2: Log-to-Span Transformation
 *
 * Converts arbitrary application log arrays into OTel TraceData
 * using a TransformConfig that describes field mappings.
 */

import {
  SpanKind,
  type TraceData,
  type ResourceSpans,
  type Span,
  type Event,
} from './otel/trace.ts';
import type { KeyValue } from './otel/common.ts';
import type { TransformConfig, SpanKindRule, LogEntry, FieldValue } from './config.ts';

// ---------------------------------------------------------------------------
// Internal utilities
// ---------------------------------------------------------------------------

/**
 * Traverse a dot-separated path on a nested object and return the leaf value.
 *
 * Used throughout the transform and filter layers to read user-configured
 * field paths like `"text.MachineName"` or `"resource.attributes.host"`
 * out of arbitrary log records. Missing intermediate keys yield `undefined`
 * rather than throwing, and non-primitive leaves are stringified so the
 * result always fits the {@link FieldValue} shape.
 *
 * @param obj - Object to traverse (typically a log entry, span, or event).
 * @param path - Dot-separated path. Empty segments are not handled specially.
 * @returns The resolved value, or `undefined` if any segment is missing.
 */
export function getField(obj: object, path: string): FieldValue {
  const parts = path.split('.');
  let current: object | FieldValue = obj;
  let missing = false;
  for (const key of parts) {
    if (current == null || typeof current !== 'object') { missing = true; break; }
    current = (current as Record<string, FieldValue | object>)[key];
  }
  if (!missing && current != null) {
    if (typeof current === 'object') return String(current);
    return current as FieldValue;
  }
  // Nested lookup found nothing: fall back to keys that literally contain dots
  // (`{"service.name": x}`, common in OTel/ECS exports). A path without dots has
  // nothing else to try.
  if (parts.length < 2) return undefined;
  const found = getDottedKey(obj, parts, 0);
  if (found == null) return undefined;
  if (typeof found === 'object') return String(found);
  return found as FieldValue;
}

/**
 * Resolve `parts[start..]` on `obj` where any run of consecutive segments may be
 * a single key containing dots, at any level. Shorter keys are tried first, so
 * `{"resource": {"service.name": x}}` and `{"resource.service.name": x}` both
 * resolve `resource.service.name`.
 */
function getDottedKey(obj: object, parts: string[], start: number): FieldValue | object {
  const record = obj as Record<string, FieldValue | object>;
  // Most objects have no dotted keys at all: then only the plain segment can
  // match, so skip building multi-segment candidates.
  if (!hasDottedKey(obj)) {
    const value = record[parts[start]];
    if (start + 1 === parts.length) return value;
    return value != null && typeof value === 'object' ? getDottedKey(value, parts, start + 1) : undefined;
  }
  // Grow the candidate key one segment at a time: this runs on every miss of a
  // dotted path, so avoid per-candidate array and join allocations.
  let key = parts[start];
  for (let end = start + 1; end <= parts.length; end++) {
    if (end > start + 1) key += '.' + parts[end - 1];
    const value = record[key];
    if (value == null) continue;
    if (end === parts.length) return value;
    if (typeof value === 'object') {
      const nested = getDottedKey(value, parts, end);
      if (nested != null) return nested;
    }
  }
  return undefined;
}

/**
 * Whether `obj` has an own or inherited enumerable key containing a dot.
 * Cached per object, so repeated misses on the same record stay cheap. Log
 * records are treated as immutable input; a key added after the first lookup
 * is not seen by the dotted fallback.
 */
const dottedKeyCache = new WeakMap<object, boolean>();
function hasDottedKey(obj: object): boolean {
  let has = dottedKeyCache.get(obj);
  if (has === undefined) {
    has = false;
    for (const key in obj) {
      if (key.includes('.')) { has = true; break; }
    }
    dottedKeyCache.set(obj, has);
  }
  return has;
}

/** DJB2 hash → 32-bit unsigned integer. */
function djb2(str: string, seed: number = 5381): number {
  let hash = seed;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) >>> 0;
  }
  return hash;
}

/** Deterministic 32-hex-char trace ID (4 × djb2). */
function makeTraceId(input: string): string {
  return [0, 1, 2, 3]
    .map(s => djb2(input, 5381 + s).toString(16).padStart(8, '0'))
    .join('');
}

/** Deterministic 16-hex-char span ID (2 × djb2). */
function makeSpanId(input: string): string {
  return [0, 1]
    .map(s => djb2(input, 5381 + s).toString(16).padStart(8, '0'))
    .join('');
}

const MICRO_BAND = 100_000_000_000_000n;       // 1e14: from here an epoch number is microseconds
const NANO_BAND = 100_000_000_000_000_000n;    // 1e17: from here an epoch number is nanoseconds

/**
 * Convert a timestamp value to nanoseconds (bigint).
 *
 * @returns The parsed time, or `undefined` if the value is not a recognised
 *          timestamp. Used to test whether a field holds timestamps at all.
 */
export function tryParseTimestampNano(value: FieldValue): bigint | undefined {
  if (typeof value === 'bigint') return value;

  // Epoch numbers are told apart by magnitude: a current epoch is about 1.7e12 in
  // milliseconds, 1.7e15 in microseconds and 1.7e18 in nanoseconds. Anything below
  // 1e14 is milliseconds, which keeps small relative values working as they are.
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    if (value >= 1e17) return BigInt(Math.trunc(value));          // nanos
    if (value >= 1e14) return BigInt(Math.trunc(value)) * 1_000n; // micros
    return BigInt(Math.trunc(value)) * 1_000_000n;                 // millis
  }

  if (typeof value === 'string') {
    // Pure numeric string (same bands as numbers)
    if (/^\d+$/.test(value)) {
      const n = BigInt(value);
      if (n >= NANO_BAND) return n;                    // nanos
      if (n >= MICRO_BAND) return n * 1_000n;          // micros
      return n * 1_000_000n;                             // millis
    }
    // DD/MM/YYYY hh:mm:ss.SSS AM/PM  (e.g. "26/02/2026 05:37:21.148 AM"), always day-first
    // and in UTC. This runs before `Date.parse`, which reads slash dates as MM/DD in local
    // time, so "10/12/2026" would otherwise become 12 October.
    const dmyMatch = value.match(
      /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d+))?\s*(AM|PM)?$/i
    );
    if (dmyMatch) {
      const [, dd, mm, yyyy, hh, min, sec, frac, ampm] = dmyMatch;
      let hour = Number(hh);
      if (ampm) {
        const upper = ampm.toUpperCase();
        if (upper === 'PM' && hour < 12) hour += 12;
        if (upper === 'AM' && hour === 12) hour = 0;
      }
      const iso = `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}T${String(hour).padStart(2, '0')}:${min}:${sec}.${(frac ?? '0').padEnd(3, '0').slice(0, 3)}Z`;
      const parsed = Date.parse(iso);
      // A day-first shape with an impossible month (13/13/2026) is not read month-first instead.
      return isNaN(parsed) ? undefined : BigInt(parsed) * 1_000_000n;
    }

    // ISO 8601 — if no timezone suffix, treat as UTC to avoid local-time skew
    const normalized = /^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(value) ? value + 'Z' : value;
    const ms = Date.parse(normalized);
    if (!isNaN(ms)) return BigInt(ms) * 1_000_000n;
  }

  return undefined;
}

/** Convert a timestamp value to nanoseconds; unparsable values become `0n`. */
function parseTimestampNano(value: FieldValue): bigint {
  return tryParseTimestampNano(value) ?? 0n;
}

/** Convert a log object into an OTel Event. */
function logToEvent(log: LogEntry, config: TransformConfig): Event {
  const ts = parseTimestampNano(getField(log, config.timestampField));
  const name = String(getField(log, config.spanNameField) ?? 'log');
  const attributes: KeyValue[] = [];

  // Flatten all log fields into event attributes
  flattenToAttributes(log, '', attributes);

  return { timeUnixNano: ts.toString(), name, attributes };
}

/** Recursively flatten an object into KeyValue attributes with dot-notation keys. */
function flattenToAttributes(obj: LogEntry | FieldValue, prefix: string, out: KeyValue[]): void {
  if (obj == null) return;
  if (typeof obj !== 'object') {
    const key = prefix || 'value';
    if (typeof obj === 'string') {
      out.push({ key, value: { stringValue: obj } });
    } else if (typeof obj === 'number') {
      if (Number.isInteger(obj)) out.push({ key, value: { intValue: obj } });
      else out.push({ key, value: { doubleValue: obj } });
    } else if (typeof obj === 'boolean') {
      out.push({ key, value: { boolValue: obj } });
    } else {
      out.push({ key, value: { stringValue: String(obj) } });
    }
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    if (v != null && typeof v === 'object' && !Array.isArray(v)) {
      flattenToAttributes(v as LogEntry, fullKey, out);
    } else if (v != null) {
      flattenToAttributes(v as FieldValue, fullKey, out);
    }
  }
}

/** Map a string or number to a SpanKind enum value. */
function parseSpanKind(value: string): SpanKind {
  const s = value.toUpperCase().replace('SPAN_KIND_', '');
  const map: Record<string, SpanKind> = {
    UNSPECIFIED: SpanKind.Unspecified,
    INTERNAL: SpanKind.Internal,
    SERVER: SpanKind.Server,
    CLIENT: SpanKind.Client,
    PRODUCER: SpanKind.Producer,
    CONSUMER: SpanKind.Consumer,
  };
  return map[s] ?? SpanKind.Unspecified;
}

/** Evaluate spanKindRules against a group of logs. First matching rule wins. */
function resolveSpanKind(logs: LogEntry[], rules: SpanKindRule[], fallback: SpanKind = SpanKind.Unspecified): SpanKind {
  for (const rule of rules) {
    const entries = Object.entries(rule.match);
    for (const log of logs) {
      if (entries.every(([path, val]) => String(getField(log, path) ?? '') === val)) {
        return parseSpanKind(rule.kind);
      }
    }
  }
  return fallback;
}

/** Pick the most common string from an array. */
function mode(values: string[]): string {
  const counts = new Map<string, number>();
  for (const v of values) {
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  let best = values[0];
  let bestCount = 0;
  for (const [v, c] of counts) {
    if (c > bestCount) { best = v; bestCount = c; }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Main transform
// ---------------------------------------------------------------------------

/**
 * Convert an array of arbitrary log records into OpenTelemetry-shaped {@link TraceData}.
 *
 * This is the entry point of the log-to-trace pipeline that the
 * `<trace-visualizer>` component uses internally when given raw logs
 * via the `logData` setter. It is also exported for callers that want
 * to perform the transformation up-front.
 *
 * The transform runs in five phases:
 *
 * 1. **Group by trace** — bucket logs by `config.traceIdField`.
 * 2. **Group into spans** — within each trace, bucket logs by
 *    `config.spanGroupFields` (composite key) or, if absent, treat each
 *    log as its own span keyed by `config.spanIdField`.
 * 3. **Build spans** — derive name (mode of `spanNameField`), start/end
 *    timestamps from `timestampField` / `endTimeField`, status from
 *    `statusCodeField`, kind from `spanKindRules` / `defaultSpanKind`,
 *    and one OTel `Event` per source log.
 * 4. **Resolve parents** — when `parentSpanLookupFields` is set, link
 *    spans whose lookup values match another span's leading composite-key
 *    components, preferring an encompassing parent and falling back to
 *    the latest span starting before the child.
 * 5. **Group by service** — bucket the resulting spans into
 *    {@link ResourceSpans} keyed by `serviceNameField`.
 *
 * Trace and span IDs are deterministic (DJB2-derived hex), so re-running
 * the transform on the same input yields identical IDs.
 *
 * @param logs - The raw log records to transform. May be empty.
 * @param config - Field-mapping configuration. The four fields
 *   `traceIdField`, `spanNameField`, `serviceNameField`, and
 *   `timestampField` are required by the type.
 * @returns OTel `TraceData` ready for `TraceTree.build` (from `trace-tree.ts`)
 *   or for passing to the `traceData` setter on `<trace-visualizer>`.
 *
 * @example
 * ```ts
 * import { transformLogs } from 'log2trace-ui';
 *
 * const trace = transformLogs(myLogs, {
 *   traceIdField: 'text.BTMID',
 *   spanGroupFields: ['text.InitiatingApplication', 'text.Action'],
 *   spanNameField: 'text.Action',
 *   serviceNameField: 'text.MachineName',
 *   timestampField: 'text.Timestamp',
 * });
 * ```
 */
export function transformLogs(logs: LogEntry[], config: TransformConfig): TraceData {
  if (logs.length === 0) return { resourceSpans: [] };

  const groupFields: string[] = config.spanGroupFields
    ? (typeof config.spanGroupFields === 'string' ? [config.spanGroupFields] : config.spanGroupFields)
    : [];

  const lookupFields: string[] = config.parentSpanLookupFields
    ? (typeof config.parentSpanLookupFields === 'string' ? [config.parentSpanLookupFields] : config.parentSpanLookupFields)
    : [];

  // Phase 1: group logs by trace ID
  const traceGroups = new Map<string, LogEntry[]>();
  for (const log of logs) {
    const traceKey = String(getField(log, config.traceIdField) ?? 'unknown-trace');
    let group = traceGroups.get(traceKey);
    if (!group) { group = []; traceGroups.set(traceKey, group); }
    group.push(log);
  }

  // Accumulate spans keyed by service name
  const serviceSpans = new Map<string, Span[]>();

  for (const [traceKey, traceLogs] of traceGroups) {
    const traceId = makeTraceId(traceKey);

    // Phase 2: group logs into spans
    const spanGroups = new Map<string, LogEntry[]>();

    if (groupFields.length > 0) {
      for (const log of traceLogs) {
        const compositeKey = groupFields
          .map(f => String(getField(log, f) ?? ''))
          .join('\x00');
        let group = spanGroups.get(compositeKey);
        if (!group) { group = []; spanGroups.set(compositeKey, group); }
        group.push(log);
      }
    } else {
      // One log per span
      for (let i = 0; i < traceLogs.length; i++) {
        const log = traceLogs[i];
        const key = config.spanIdField
          ? String(getField(log, config.spanIdField) ?? i)
          : String(i);
        spanGroups.set(key, [log]);
      }
    }

    // Phase 3: build Span objects
    // When lookupFields are configured, collect metadata for Phase 3.5
    const spanEntries: { span: Span; keyParts: string[]; startNano: bigint; endNano: bigint; groupLogs: LogEntry[] }[] = [];

    for (const [compositeKey, groupLogs] of spanGroups) {
      const spanId = makeSpanId(traceKey + '\x00' + compositeKey);

      // Span name: most common value of spanNameField
      const names = groupLogs
        .map(l => String(getField(l, config.spanNameField) ?? ''))
        .filter(n => n !== '');
      const name = names.length > 0 ? mode(names) : '(unnamed)';

      // Timestamps
      let startNano = BigInt('9223372036854775807'); // max i64
      let endNano = 0n;
      for (const log of groupLogs) {
        const ts = parseTimestampNano(getField(log, config.timestampField));
        if (ts < startNano) startNano = ts;
        if (ts > endNano) endNano = ts;

        if (config.endTimeField) {
          const ets = parseTimestampNano(getField(log, config.endTimeField));
          if (ets > endNano) endNano = ets;
        }
      }
      // Ensure visible bar
      if (endNano <= startNano) endNano = startNano + 1_000_000n;

      // Parent span
      let parentSpanId: string | undefined;
      if (config.parentSpanIdField) {
        for (const log of groupLogs) {
          const pv = getField(log, config.parentSpanIdField);
          if (pv != null && String(pv) !== '') {
            parentSpanId = makeSpanId(traceKey + '\x00' + String(pv));
            break;
          }
        }
      }

      // Status: check if any log has a non-zero / truthy error code
      let hasError = false;
      if (config.statusCodeField) {
        for (const log of groupLogs) {
          const code = getField(log, config.statusCodeField);
          if (code != null && code !== 0 && code !== '0' && code !== '' && code !== false) {
            hasError = true;
            break;
          }
        }
      }

      // Convert each log into an OTel Event
      const events = groupLogs.map(log => logToEvent(log, config));

      const span: Span = {
        traceId,
        spanId,
        ...(parentSpanId ? { parentSpanId } : {}),
        name,
        kind: resolveSpanKind(
          groupLogs,
          config.spanKindRules ?? [],
          config.defaultSpanKind ? parseSpanKind(config.defaultSpanKind) : SpanKind.Unspecified,
        ),
        startTimeUnixNano: startNano.toString(),
        endTimeUnixNano: endNano.toString(),
        status: hasError ? { code: 2 } : { code: 1 },
        attributes: [
          { key: 'log2trace.log_count', value: { intValue: groupLogs.length } },
        ],
        events,
      };

      // Service name → group into ResourceSpans later
      const serviceName = String(getField(groupLogs[0], config.serviceNameField) ?? 'unknown-service');
      let bucket = serviceSpans.get(serviceName);
      if (!bucket) { bucket = []; serviceSpans.set(serviceName, bucket); }
      bucket.push(span);

      if (lookupFields.length > 0) {
        spanEntries.push({
          span,
          keyParts: compositeKey.split('\x00'),
          startNano,
          endNano,
          groupLogs,
        });
      }
    }

    // Phase 4: resolve parentSpanLookupFields by partial composite-key match
    if (lookupFields.length > 0) {
      for (const entry of spanEntries) {
        // Skip if parentSpanIdField already resolved a parent
        if (entry.span.parentSpanId) continue;

        // Read lookup values from the first log that has them
        const lookupParts: string[] = [];
        let hasLookup = false;
        for (const log of entry.groupLogs) {
          const parts = lookupFields.map(f => {
            const v = getField(log, f);
            return v != null && String(v) !== '' ? String(v) : '';
          });
          if (parts.some(p => p !== '')) {
            lookupParts.push(...parts);
            hasLookup = true;
            break;
          }
        }
        if (!hasLookup) continue;

        // Skip self-references: if lookup parts match own key parts
        const ownPrefix = entry.keyParts.slice(0, lookupParts.length);
        if (ownPrefix.every((p, i) => p === lookupParts[i])) continue;

        // Find candidates whose composite key starts with lookupParts
        const candidates: typeof spanEntries = [];
        for (const other of spanEntries) {
          if (other === entry) continue;
          const prefix = other.keyParts.slice(0, lookupParts.length);
          if (prefix.length >= lookupParts.length &&
              prefix.every((p, i) => p === lookupParts[i])) {
            candidates.push(other);
          }
        }
        if (candidates.length === 0) continue;

        // Strategy 1: encompassing span (parent fully contains child)
        let parent: typeof spanEntries[0] | undefined;
        for (const c of candidates) {
          if (c.startNano <= entry.startNano && c.endNano >= entry.endNano) {
            // Prefer the tightest encompassing span
            if (!parent || (c.startNano >= parent.startNano && c.endNano <= parent.endNano)) {
              parent = c;
            }
          }
        }

        // Strategy 2 fallback: latest span that starts before current
        if (!parent) {
          for (const c of candidates) {
            if (c.startNano < entry.startNano) {
              if (!parent || c.startNano > parent.startNano) {
                parent = c;
              }
            }
          }
        }

        if (parent) {
          entry.span.parentSpanId = parent.span.spanId;
        }
      }
    }
  }

  // Phase 5: organize into ResourceSpans by service
  const resourceSpans: ResourceSpans[] = [];
  for (const [serviceName, spans] of serviceSpans) {
    resourceSpans.push({
      resource: {
        attributes: [{ key: 'service.name', value: { stringValue: serviceName } }],
      },
      scopeSpans: [{
        scope: { name: 'log2trace' },
        spans,
      }],
    });
  }

  return { resourceSpans };
}
