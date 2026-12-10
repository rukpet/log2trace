/**
 * What the insights panel says, as decisions and texts, without a DOM: the line about the whole trace, the
 * caption of a card, the order of the cards, what the AI section shows in each phase, and a text cut into
 * plain parts, code and links to spans.
 *
 * The panel (`panel.ts`) draws these; a test reads them. It sits in the panel's file (`log2trace-insights.js`)
 * and not in the element, so a page without `insights` does not carry it.
 */

import { formatDuration } from '../../core/format.ts';
import { splitRefs, type AiAnalysis, type Insight, type InsightSeverity } from '../../core/insights/index.ts';
import type { SpanIndex } from '../../core/span-index.ts';
import type { SpanId } from '../../core/span-set.ts';
import { SEVERITY_RANK } from '../insights-model.ts';

/** Where the AI analysis stands: no model to ask, ready to ask, waiting for the answer, answered, or failed. */
export type AiPhase = 'none' | 'idle' | 'running' | 'done' | 'failed';

/** What the panel shows; the controller hands over a new one whenever any of it changes. */
export interface InsightsPanelState {
  /** The loaded trace, for the line about it. */
  readonly index: SpanIndex;
  /** The rule findings, most important first (the order `detectInsights` gives). */
  readonly insights: readonly Insight[];
  /** The state of the AI analysis. */
  readonly ai: { readonly phase: AiPhase; readonly analysis: AiAnalysis | null };
  /** The id of the finding (rule or AI) whose spans are selected, or `null`. */
  readonly current: string | null;
}

/** What the panel tells its owner. */
export interface InsightsPanelEvents {
  /** A card was chosen: select its spans and bring them into view. */
  onFocusInsight(id: string): void;
  /** "Zoom" on a card: show the time range of the finding. */
  onZoom(id: string): void;
  /** A link to a span in a text was chosen. */
  onFocusSpan(spanId: SpanId): void;
  /** "AI analysis", "Retry" or "Re-run": ask the model. */
  onAnalyze(): void;
  /** "Cancel" while the model is working. */
  onCancel(): void;
  /** Escape was pressed in the panel: the focus goes back to the view. */
  onEscape(): void;
}

/** The line shown instead of the "AI analysis" button when no model is set. */
export const NO_MODEL_HINT = 'Set `insights-advisor` (a URL or `chrome`) to ask a model about this trace.';

/** The line that stands for a clean trace. */
export const NO_PROBLEMS = 'No problems found';

/** The word for a severity, as the card says it. */
export const SEVERITY_LABEL: Readonly<Record<InsightSeverity, string>> = { error: 'Error', warning: 'Warning', info: 'Info' };

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

/**
 * The line about the whole trace: how long it took, how many spans, and how many of them failed
 * (left out when none did), e.g. `2.84s · 19 spans · 13 errors`.
 *
 * @param index - The loaded trace.
 * @returns The line, or `No trace loaded` for an empty trace.
 */
export function traceSummaryLine(index: SpanIndex): string {
  if (index.size === 0) return 'No trace loaded';
  const { status, length, extentMs } = index.table;
  let errors = 0;
  for (let row = 0; row < length; row++) if (status[row] === 2) errors++;
  return [formatDuration(extentMs), plural(index.size, 'span'), ...(errors > 0 ? [plural(errors, 'error')] : [])].join(' · ');
}

/**
 * The small line under a rule finding: how many spans it is about and how long that took,
 * e.g. `3 spans · 1.56s`. A finding without spans or without a duration leaves that part out.
 */
export function insightCaption(insight: Pick<Insight, 'spans' | 'impactMs'>): string {
  return captionOf(insight.spans.length, insight.impactMs);
}

/** The caption of a card of the model: its spans (a model gives no duration). */
export function aiCaption(spanCount: number): string {
  return captionOf(spanCount, undefined);
}

function captionOf(spanCount: number, impactMs: number | undefined): string {
  return [...(spanCount > 0 ? [plural(spanCount, 'span')] : []), ...(impactMs !== undefined && impactMs > 0 ? [formatDuration(impactMs)] : [])].join(' · ');
}

/** The findings by severity, errors first, then warnings, then info; the order within a severity is kept. */
export function orderBySeverity<T extends { readonly severity: InsightSeverity }>(items: readonly T[]): T[] {
  return items.map((item, position) => ({ item, position }))
    .sort((a, b) => SEVERITY_RANK[a.item.severity] - SEVERITY_RANK[b.item.severity] || a.position - b.position)
    .map(({ item }) => item);
}

/**
 * Whether the trace has no problem to point at: no findings, or only the critical path, which is a
 * description of where the time went and not a fault.
 */
export function isClean(insights: readonly Insight[]): boolean {
  return insights.every((insight) => insight.kind === 'critical-path');
}

/** What the AI section shows. */
export interface AiSectionModel {
  /** Which controls the section has. */
  readonly phase: AiPhase;
  /** The sentence the section opens with, when it has one: the hint, the progress, or the error. */
  readonly text: string | null;
  /** The summary and the cards, only once the model has answered. */
  readonly analysis: AiAnalysis | null;
}

/**
 * The AI section for a state: the sentence for the phase, and the answer when there is one. A `done`
 * state without an analysis, and a `failed` one without an error, are read as the nearest sensible thing
 * (ready to ask, and a general failure) so the panel never shows an empty section.
 */
export function aiSection(ai: InsightsPanelState['ai']): AiSectionModel {
  switch (ai.phase) {
    case 'none': return { phase: 'none', text: NO_MODEL_HINT, analysis: null };
    case 'idle': return { phase: 'idle', text: null, analysis: null };
    case 'running': return { phase: 'running', text: 'Analysing…', analysis: null };
    case 'done':
      return ai.analysis === null || ai.analysis.error !== undefined
        ? aiSection({ phase: ai.analysis === null ? 'idle' : 'failed', analysis: ai.analysis })
        : { phase: 'done', text: null, analysis: ai.analysis };
    case 'failed': return { phase: 'failed', text: ai.analysis?.error ?? 'The analysis failed', analysis: null };
  }
}

/** A piece of a text: plain, code (the text was between backticks), or a link to a span. */
export type TextSegment =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'ref'; readonly text: string; readonly spanId: SpanId };

/**
 * Cut a text into plain parts, code and span links. `` `name` `` is code (findings put span names in
 * backticks); `[s6]` is a link when `refs` knows `s6` and plain text when it does not.
 *
 * @param text - A summary, an explanation or a hint.
 * @param refs - Ref → span id of the analysis the text belongs to; omit for a rule finding, which has no refs.
 * @returns The segments in order; joining their `text` (with the backticks put back around code) gives the text again.
 */
export function textSegments(text: string, refs?: ReadonlyMap<string, SpanId>): TextSegment[] {
  const segments: TextSegment[] = [];
  const plain = (part: string): void => {
    if (part === '') return;
    if (refs === undefined) {
      segments.push({ kind: 'text', text: part });
      return;
    }
    for (const piece of splitRefs(part, refs)) segments.push('ref' in piece ? { kind: 'ref', text: piece.text, spanId: piece.spanId } : { kind: 'text', text: piece.text });
  };
  let last = 0;
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    plain(text.slice(last, match.index));
    segments.push({ kind: 'code', text: match[1] });
    last = match.index + match[0].length;
  }
  plain(text.slice(last));
  return segments;
}
