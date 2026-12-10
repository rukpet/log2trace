/**
 * The vocabulary of the AI analysis: the brief that is sent to a model, the request built from it, and
 * what comes back.
 *
 * The brief is plain JSON (it is what leaves the page), so a host can read it, log it or replace parts of
 * it. Spans in it are named by short refs (`s1`, `s2`, …), not by their ids: ids can be long or
 * identifying, and a model copies `s6` more reliably than a 16-digit hex string.
 *
 * Headless: no DOM, no browser globals.
 */

import type { InfoRow } from '../../describe.ts';
import type { AdvisorSignal, ModelRequest } from '../../model/advisors.ts';
import type { SpanId } from '../../span-set.ts';
import type { InsightKind, InsightSeverity } from '../types.ts';

/** Exception details of a span, masked and cut. */
export interface BriefException {
  /** The exception type, e.g. `TimeoutError`. */
  readonly type?: string;
  /** The exception message, with sensitive tokens masked, at most 200 characters. */
  readonly message?: string;
}

/** One span of the brief. */
export interface BriefSpan {
  /** Short name of the span within the brief: `s1`, `s2`, … */
  readonly ref: string;
  /** Ref of the parent span; `null` for a root, and for a span whose parent is not in the brief. */
  readonly parent: string | null;
  /** `true` when the span has a parent that did not make it into the brief. */
  readonly parentOutside?: true;
  /** The span name. */
  readonly name: string;
  /** The service the span ran in. */
  readonly service: string;
  /** The span kind by name: `Server`, `Client`, `Internal`, … */
  readonly kind: string;
  /** Start, in milliseconds after the start of the trace (0.1 ms precision). */
  readonly startMs: number;
  /** Duration in milliseconds (0.1 ms precision). */
  readonly durationMs: number;
  /** Outcome the span reports. */
  readonly status: 'error' | 'ok' | 'unset';
  /** Status message, masked, at most 200 characters. */
  readonly statusMessage?: string;
  /** The first exception event of the span. */
  readonly exception?: BriefException;
  /** Allow-listed attributes (HTTP method and route, database system, …); values are text. */
  readonly attributes?: Readonly<Record<string, string>>;
}

/** One rule-based finding as the model sees it. */
export interface BriefFinding {
  /** The id of the {@link Insight}. */
  readonly id: string;
  /** What the finding is about. */
  readonly kind: InsightKind;
  /** How much it matters. */
  readonly severity: InsightSeverity;
  /** Title, at most 300 characters. */
  readonly title: string;
  /** Summary with the figures, at most 300 characters. */
  readonly summary: string;
  /** Label/value rows with the details. */
  readonly facts: readonly InfoRow[];
  /** Refs of the finding's spans that are in the brief. */
  readonly spans: readonly string[];
  /** How many spans the finding is about in all (some of them may not be in the brief). */
  readonly spanCount: number;
}

/** Figures about the whole trace. */
export interface BriefTotals {
  /** Number of spans in the trace. */
  readonly spans: number;
  /** Length of the trace in milliseconds. */
  readonly durationMs: number;
  /** Number of distinct services. */
  readonly services: number;
  /** Names of the services (the first 20). */
  readonly serviceNames: readonly string[];
  /** Number of spans with an error status. */
  readonly errors: number;
  /** Number of root spans. */
  readonly roots: number;
}

/** Everything that is sent about the trace. */
export interface BriefData {
  /** Figures about the whole trace. */
  readonly totals: BriefTotals;
  /** The rule findings, most important first. */
  readonly findings: readonly BriefFinding[];
  /** The spans that matter, most important first; `s1` is the first. */
  readonly spans: readonly BriefSpan[];
}

/** The brief and the key to read answers: which span each ref stands for. */
export interface InsightBrief {
  /** What is sent. */
  readonly data: BriefData;
  /** Ref (`s6`) → span id, for the spans in `data.spans`. */
  readonly refs: ReadonlyMap<string, SpanId>;
  /** Brief id of a rule finding (`r1`) → the finding's own id (`retry:inc-att-1-c`), for the findings in `data.findings`. */
  readonly findingIds: ReadonlyMap<string, string>;
}

/** Options of `buildInsightBrief`. */
export interface BriefOptions {
  /** At most this many spans (default 40). */
  readonly maxSpans?: number;
  /** At most this many bytes of JSON (UTF-8) in `data` (default 6144). */
  readonly maxBytes?: number;
  /**
   * A last say before a span leaves the page: called with each span after the built-in masking, returns
   * the span to send, or `null` to leave it out. `ref` and `parent` are set by the library afterwards.
   * It shapes the span list only: the texts of the rule findings still name the services and operations
   * they are about, so a host that must hide a service has to leave its findings out too.
   */
  readonly redact?: (span: BriefSpan) => BriefSpan | null;
}

/** What is sent to the model: the prompt (instructions and the data), the schema of the answer, and the data itself. */
export interface AnalysisRequest extends ModelRequest {
  /** Instructions and the data as text. */
  readonly prompt: string;
  /** JSON Schema of the answer. */
  readonly schema: object;
  /** The same data as in the prompt, for endpoints that build their own prompt. */
  readonly brief: BriefData;
}

/** One finding of the model. */
export interface AiFinding {
  /** `ai:1`, `ai:2`, … in the order of the answer. */
  readonly id: string;
  /** Short title. */
  readonly title: string;
  /** How much it matters (an unknown word in the answer reads as `info`). */
  readonly severity: InsightSeverity;
  /** Explanation; refs such as `[s6]` stay in the text (see `splitRefs`). */
  readonly explanation: string;
  /** Ids of the spans the finding is about. */
  readonly spans: readonly SpanId[];
  /** The span to reveal first: the first of `spans`, or `null`. */
  readonly primary: SpanId | null;
  /** The id of the rule finding it builds on, when the model named one that exists. */
  readonly basedOn?: string;
}

/** What `readAnalysis` makes of an answer. */
export interface ReadAnalysis {
  /** The summary, with refs such as `[s6]` in the text. */
  readonly summary: string;
  /** The findings, at most 6. */
  readonly findings: readonly AiFinding[];
}

/** The outcome of `analyzeTrace`. */
export interface AiAnalysis extends ReadAnalysis {
  /** The request the advisor received (the same object); `null` when none was sent. */
  readonly sent: AnalysisRequest | null;
  /** Why there is no analysis, in a short plain sentence. */
  readonly error?: string;
  /** Ref → span id, so that `[s6]` in the text can be linked. */
  readonly refs: ReadonlyMap<string, SpanId>;
}

/** Options of `analyzeTrace`. */
export interface AnalyzeOptions extends BriefOptions {
  /** Cancels the analysis. */
  readonly signal?: AdvisorSignal;
  /** Give up after this many milliseconds (default 120000). */
  readonly timeoutMs?: number;
}

/** A piece of a text: plain, or a ref that stands for a span. */
export type RefSegment =
  | {
    /** The text as written. */
    readonly text: string;
  }
  | {
    /** The text as written, e.g. `[s3]`. */
    readonly text: string;
    /** The ref the text names, e.g. `s3`. */
    readonly ref: string;
    /** The span the ref stands for. */
    readonly spanId: SpanId;
  };
