/**
 * The brief: what is sent to a model about one trace. Not the trace itself (a real one is megabytes and
 * full of identifiers), but the rule findings and the few dozen spans they are about, each cut down to the
 * facts that explain a problem: name, service, timing, outcome, and a short list of attributes that
 * describe the operation rather than the people or data in it.
 *
 * What may leave is decided here, in one place:
 * - only allow-listed attributes are copied (never URLs, query strings, statements, headers, user ids), and
 *   their values are masked like messages;
 * - status and exception messages have sensitive tokens (e-mail addresses, credentials, keys, ids, numbers
 *   that look like cards) replaced by placeholders, and are cut to 200 characters;
 * - raw span ids never leave: spans are named by refs (`s6`), rule findings by brief ids (`r1`), and facts
 *   that hold an id are left out;
 * - the page may have the last word per span with `redact` (it shapes the span list only: the findings'
 *   texts still name the services and operations they are about);
 * - the whole thing is kept under a size cap.
 *
 * The same index and findings always give the same brief with the same refs, so a host can compare and cache.
 *
 * Headless: no DOM, no browser globals.
 */

import type { InfoRow } from '../../describe.ts';
import { extractAnyValue } from '../../format.ts';
import type { KeyValue } from '../../otel/common.ts';
import { spanKindName, type Span } from '../../otel/trace.ts';
import { maskSensitiveText } from '../../privacy.ts';
import type { SpanIndex } from '../../span-index.ts';
import type { SpanId } from '../../span-set.ts';
import { computeCriticalPath } from '../critical-path.ts';
import type { Insight } from '../types.ts';
import { fitBrief } from './fit.ts';
import type { BriefData, BriefException, BriefFinding, BriefOptions, BriefSpan, InsightBrief } from './types.ts';

/** At most this many spans unless asked otherwise. */
const DEFAULT_MAX_SPANS = 40;
/** At most this many bytes of JSON unless asked otherwise: small enough for a modest on-device model. */
const DEFAULT_MAX_BYTES = 6144;
const MAX_MESSAGE = 200;
const MAX_TEXT = 300;
const MAX_NAME = 120;
const MAX_ATTRIBUTE = 100;
const MAX_SERVICES = 20;
const MAX_FINDINGS = 20;
const MAX_FACTS = 6;
/** A finding lists at most this many of its spans; `spanCount` has the full number. */
const MAX_FINDING_REFS = 8;
/** A finding puts at most this many spans, besides its primary, ahead of the critical path in the choice of spans. */
const MAX_SPANS_PER_FINDING = 6;

/** Attributes that are copied as they are (their values are still checked). */
const ATTRIBUTES = new Set([
  'http.request.method', 'http.method', 'http.route', 'http.response.status_code', 'http.status_code',
  'db.system', 'db.system.name', 'db.name', 'db.namespace', 'db.operation', 'db.operation.name',
  'messaging.system', 'messaging.destination.name', 'messaging.operation', 'messaging.operation.type',
  'peer.service', 'server.address', 'gen_ai.system', 'gen_ai.request.model', 'retry.attempt', 'error.type',
  // named one by one: other `rpc.*` keys of log-derived spans may hold metadata (headers) or payloads
  'rpc.system', 'rpc.service', 'rpc.method', 'rpc.grpc.status_code', 'rpc.jsonrpc.error_code', 'rpc.connect_rpc.error_code',
]);

/** A fact whose label names an id (`Parent span id`): raw ids from logs are often order or user ids, so they stay home. */
const ID_LABEL = /\bids?$/i;

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function briefFindings(insights: readonly Insight[], refOf: ReadonlyMap<SpanId, string>): BriefFinding[] {
  return insights.slice(0, MAX_FINDINGS).map((insight, i) => briefFinding(insight, `r${i + 1}`, refOf));
}

function rounded(ms: number): number {
  return Math.round(ms * 10) / 10;
}

/** The text of a message or name: whitespace folded, sensitive tokens masked, cut to `max` characters. */
function safeText(text: string, max: number): string {
  const folded = maskSensitiveText(text.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim());
  return folded.length > max ? `${folded.slice(0, max - 1)}…` : folded;
}

function attributeValue(attributes: readonly KeyValue[], key: string): string | undefined {
  for (const attribute of attributes) if (attribute.key === key) return extractAnyValue(attribute.value);
  return undefined;
}

/** The allow-listed attributes of a span, as text; none when nothing qualifies. */
function briefAttributes(span: Span): Record<string, string> | undefined {
  const found: Record<string, string> = {};
  for (const attribute of span.attributes) {
    if (!ATTRIBUTES.has(attribute.key) || attribute.key in found) continue;
    const value = extractAnyValue(attribute.value).trim();
    // The allow-list is the check on the name; sensitive parts of the value are masked like in a message
    // (dropping the value on any long digit run would lose `gpt-4o-2024-08-06` or `orders_20241015`).
    const masked = value === '' ? '' : safeText(value, MAX_ATTRIBUTE);
    // a value that was nothing but an address or a token says nothing once masked
    if (masked === '' || /^<\w+>$/.test(masked)) continue;
    found[attribute.key] = masked;
  }
  return Object.keys(found).length === 0 ? undefined : found;
}

/** The first `exception` event of a span, masked. */
function briefException(span: Span): BriefException | undefined {
  for (const event of span.events ?? []) {
    if (event.name !== 'exception') continue;
    const type = attributeValue(event.attributes, 'exception.type');
    const message = attributeValue(event.attributes, 'exception.message');
    const result = {
      ...(type ? { type: safeText(type, MAX_NAME) } : {}),
      ...(message ? { message: safeText(message, MAX_MESSAGE) } : {}),
    };
    return Object.keys(result).length === 0 ? undefined : result;
  }
  return undefined;
}

const STATUS = ['unset', 'ok', 'error'] as const;

/** The brief entry of one row; `parentRef` is the ref of its parent when that is in the brief. */
function briefSpan(index: SpanIndex, row: number, ref: string, parentRef: string | undefined): BriefSpan {
  const t = index.table;
  const span = index.ordered[row].span;
  const hasParent = t.parent[row] >= 0;
  const message = span.status?.message ? safeText(span.status.message, MAX_MESSAGE) : '';
  const exception = briefException(span);
  const attributes = briefAttributes(span);
  return {
    ref,
    parent: parentRef ?? null,
    ...(hasParent && parentRef === undefined ? { parentOutside: true as const } : {}),
    name: safeText(t.names[t.nameId[row]], MAX_NAME),
    service: safeText(t.services[t.svc[row]], MAX_NAME),
    kind: spanKindName(t.kind[row]) ?? 'Unspecified',
    startMs: rounded(t.start[row]),
    durationMs: rounded(Math.max(0, t.end[row] - t.start[row])),
    status: STATUS[t.status[row]] ?? 'unset',
    ...(message === '' ? {} : { statusMessage: message }),
    ...(exception === undefined ? {} : { exception }),
    ...(attributes === undefined ? {} : { attributes }),
  };
}

/**
 * The rows to describe, most important first, at most `limit`: the primary span of each finding (in
 * finding order), then more spans of the findings (a few per finding, so one long list cannot crowd out
 * the rest), then the spans of the critical path by share of the time (largest first), then error spans.
 */
function chooseRows(index: SpanIndex, insights: readonly Insight[], limit: number): number[] {
  const chosen: number[] = [];
  const seen = new Set<number>();
  const add = (row: number | undefined): void => {
    if (row === undefined || chosen.length >= limit || seen.has(row)) return;
    seen.add(row);
    chosen.push(row);
  };
  const rowOf = (id: SpanId | null): number | undefined => (id === null ? undefined : index.spans.get(id)?.idx);
  for (const insight of insights) add(rowOf(insight.primary));
  for (const insight of insights) {
    let added = 0;
    for (const id of insight.spans) {
      if (added === MAX_SPANS_PER_FINDING) break;
      const row = rowOf(id);
      if (row === undefined || seen.has(row)) continue;
      add(row);
      added++;
    }
  }
  const share = new Map<number, number>();
  for (const segment of computeCriticalPath(index).segments) share.set(segment.row, (share.get(segment.row) ?? 0) + segment.to - segment.from);
  for (const [row] of [...share].sort((a, b) => b[1] - a[1] || a[0] - b[0])) add(row);
  for (let row = 0; row < index.table.length; row++) if (index.table.status[row] === 2) add(row);
  return chosen;
}

function briefFinding(insight: Insight, id: string, refOf: ReadonlyMap<SpanId, string>): BriefFinding {
  const facts: InfoRow[] = insight.facts
    .filter(([label]) => !ID_LABEL.test(label.trim()))
    .slice(0, MAX_FACTS)
    .map(([label, value]) => [safeText(label, 80), safeText(value, MAX_MESSAGE)]);
  return {
    id,
    kind: insight.kind,
    severity: insight.severity,
    title: safeText(insight.title, MAX_TEXT),
    summary: safeText(insight.summary, MAX_TEXT),
    facts,
    spans: insight.spans.flatMap((id) => refOf.get(id) ?? []).slice(0, MAX_FINDING_REFS),
    spanCount: insight.spans.length,
  };
}

/**
 * Build the brief for a trace: its figures, the rule findings, and the spans that matter.
 *
 * Spans get refs `s1`, `s2`, … in the order they were chosen (finding primaries, other finding spans,
 * critical-path spans by share of the time, error spans), so the same index and findings always give the
 * same refs; the list is cut at `maxSpans`. A finding lists at most 8 of its spans (`spanCount` has the
 * full number) and at most 6 facts, and at most 20 findings are described.
 *
 * When the data is longer than `maxBytes` of JSON (UTF-8), it is cut as `fitBrief` says: spans are dropped
 * from the end (not below 8), together with their refs in the findings; if that is not enough, facts, then
 * findings, then spans below 8, then service names are dropped from the end; spans are added back as far
 * as the cap allows once the findings are short enough.
 *
 * @param index - The loaded trace.
 * @param insights - The rule findings of that trace (from `detectInsights`).
 * @param options - `maxSpans` (40), `maxBytes` (6144) and the `redact` hook.
 * @returns The data to send and the key from refs to span ids.
 */
export function buildInsightBrief(index: SpanIndex, insights: readonly Insight[], options: BriefOptions = {}): InsightBrief {
  const maxSpans = Math.max(0, Math.floor(finiteOr(options.maxSpans, DEFAULT_MAX_SPANS)));
  const maxBytes = Math.max(0, finiteOr(options.maxBytes, DEFAULT_MAX_BYTES));
  const t = index.table;

  // Describe the chosen rows once with provisional refs, let the host redact them, then number what is left.
  const rows = chooseRows(index, insights, maxSpans);
  const provisional = new Map(rows.map((row, i) => [row, `s${i + 1}`]));
  const described: { row: number; span: BriefSpan }[] = [];
  for (const row of rows) {
    const span = briefSpan(index, row, provisional.get(row) as string, provisional.get(t.parent[row]));
    const result = options.redact === undefined ? span : options.redact(span);
    if (result !== null) described.push({ row, span: result });
  }
  const refOfRow = new Map(described.map(({ row }, i) => [row, `s${i + 1}`]));
  const spans = described.map(({ row, span }) => {
    const parentRef = refOfRow.get(t.parent[row]);
    const out: Record<string, unknown> = { ...span, ref: refOfRow.get(row), parent: parentRef ?? null };
    if (t.parent[row] >= 0 && parentRef === undefined) out.parentOutside = true;
    else delete out.parentOutside;
    return out as unknown as BriefSpan;
  });
  const refOfId = new Map(described.map(({ row }) => [t.ids[row], refOfRow.get(row) as string]));

  let errors = 0;
  for (let row = 0; row < t.length; row++) if (t.status[row] === 2) errors++;
  const data: BriefData = {
    totals: {
      spans: index.size,
      durationMs: rounded(t.extentMs),
      services: t.services.length,
      serviceNames: t.services.slice(0, MAX_SERVICES).map((name) => safeText(name, MAX_NAME)),
      errors,
      roots: index.roots.length,
    },
    // Rule findings get ids of the brief (`r1`, …): the detectors' ids carry span ids, which stay home.
    findings: briefFindings(insights, refOfId),
    spans,
  };
  const fitted = fitBrief(data, maxBytes);
  const refs = new Map<string, SpanId>();
  for (const [i, span] of fitted.spans.entries()) refs.set(span.ref, t.ids[described[i].row]);
  const findingIds = new Map<string, string>();
  for (const finding of fitted.findings) findingIds.set(finding.id, insights[Number(finding.id.slice(1)) - 1].id);
  return { data: fitted, refs, findingIds };
}
