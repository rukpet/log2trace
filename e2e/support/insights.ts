import fs from 'node:fs';
import type { Insight } from '../../src/core/insights/index.ts';
import type { CarrierSpec, Harness, Locator, Page } from './harness.ts';

/** The incident trace of the demo: 19 spans, 13 of them failed. The recorded answer in `test/fixtures/insights/` is about it. */
export const INCIDENT_TRACE: unknown = JSON.parse(
  fs.readFileSync(new URL('../../demo/site/data/incident-cascade.json', import.meta.url), 'utf8'),
);

/** Every span id of the incident trace. */
export const INCIDENT_SPAN_IDS: readonly string[] = (
  INCIDENT_TRACE as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ spanId: string }> }> }> }
).resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans.map((span) => span.spanId)));

/** The trace id of the incident trace. */
export const INCIDENT_TRACE_ID: string = (
  INCIDENT_TRACE as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ traceId: string }> }> }> }
).resourceSpans[0].scopeSpans[0].spans[0].traceId;

/** The rule findings of the incident trace, in the order the panel shows them. */
export const INCIDENT_RULE_IDS = ['error:inc-00', 'retry:inc-att-1-c', 'critical-path'] as const;

/** The six views as carriers: the tab label (what the tab says) and the view type. */
export const SIX_VIEWS: ReadonlyArray<{ readonly type: string; readonly tab: string }> = [
  { type: 'waterfall', tab: 'Waterfall' },
  { type: 'lanes', tab: 'Lanes' },
  { type: 'flame', tab: 'Flame' },
  { type: 'service', tab: 'Service' },
  { type: 'sequence', tab: 'Sequence' },
  { type: 'stats', tab: 'Stats' },
];

export const sixViewCarriers = (): CarrierSpec[] => SIX_VIEWS.map(({ type }) => ({ tag: 'trace-view' as const, attrs: { type } }));

/** The part of the element the test looks at. */
export const insightsButton = (viz: Locator): Locator => viz.locator('button[data-insights-button]');
export const insightsPanel = (viz: Locator): Locator => viz.locator('[part="insights-panel"]');
export const aiSection = (viz: Locator): Locator => viz.locator('section[data-section="ai"]');
export const findingsSection = (viz: Locator): Locator => viz.locator('section[data-section="findings"]');
export const card = (viz: Locator, id: string): Locator => viz.locator(`li[data-insight-id="${id}"]`);
export const cardTitle = (viz: Locator, id: string): Locator => card(viz, id).locator('[data-action="focus"]');
export const detailAside = (viz: Locator): Locator => viz.locator('aside[aria-label="Span details"]');

/** The ids of the selected spans, the main one first. */
export const selectionOf = (viz: Locator): Promise<string[]> =>
  viz.evaluate((el) => [...(el as HTMLElement & { selection: string[] }).selection]);

/** The rule findings the element computed. */
export const insightsOf = (viz: Locator): Promise<Insight[]> =>
  viz.evaluate((el) => (el as HTMLElement & { insights: Insight[] }).insights.map((insight) => ({ ...insight })));

/** The event names the page records on `window.__events` (type and a small summary of the detail). */
export async function recordEvents(page: Page, types: readonly string[]): Promise<void> {
  await page.evaluate((names) => {
    const seen: Array<{ type: string; detail: unknown }> = [];
    (window as unknown as { __events: typeof seen }).__events = seen;
    for (const type of names) {
      document.addEventListener(type, (event) => {
        const detail = (event as CustomEvent).detail as Record<string, unknown>;
        let summary: unknown = detail;
        if (type === 'insights-changed') summary = { count: (detail.insights as unknown[]).length };
        else if (type === 'trace-analyzed') {
          const analysis = detail.analysis as { findings: unknown[]; error?: string };
          summary = { findings: analysis.findings.length, error: analysis.error };
        }
        seen.push({ type, detail: summary });
      });
    }
  }, types);
}

/** What `recordEvents` has seen of one type, in order. */
export const eventsOf = (page: Page, type: string): Promise<unknown[]> =>
  page.evaluate((name) => (window as unknown as { __events: Array<{ type: string; detail: unknown }> }).__events.filter((e) => e.type === name).map((e) => e.detail), type);

export interface MountedInsights {
  readonly viz: Locator;
}

/** Open the Insights panel with its button (it starts closed) and wait until it shows. */
export async function openInsights(viz: Locator): Promise<void> {
  await insightsButton(viz).click();
  await insightsPanel(viz).waitFor({ state: 'visible' });
}

/**
 * Open a blank page and mount the incident trace with `insights`. Extra attributes (e.g. `insights-advisor`) go on top.
 * The panel is opened with the button, unless `closed` is set.
 *
 * @returns The element, once the Insights button shows (and the panel, when it is opened).
 */
export async function mountIncident(
  harness: Harness,
  options: { readonly attrs?: Record<string, string>; readonly children?: readonly CarrierSpec[]; readonly bundle?: 'dev' | 'min'; readonly closed?: boolean } = {},
): Promise<Locator> {
  await harness.openBlank({ bundle: options.bundle ?? 'dev' });
  return mountIncidentHere(harness, options);
}

/** As {@link mountIncident}, on the page that is open. */
export async function mountIncidentHere(
  harness: Harness,
  options: { readonly attrs?: Record<string, string>; readonly children?: readonly CarrierSpec[]; readonly id?: string; readonly closed?: boolean } = {},
): Promise<Locator> {
  const viz = await harness.mount({
    ...(options.id === undefined ? {} : { id: options.id }),
    attrs: { height: '620', insights: '', ...options.attrs },
    ...(options.children === undefined ? {} : { children: options.children }),
    traceData: INCIDENT_TRACE,
  });
  await insightsButton(viz).waitFor({ state: 'visible' });
  if (options.closed !== true) await openInsights(viz);
  return viz;
}

/** A trace of `count` roots, each with one failed child: `2 * count` spans and as many error findings as the detector reports. */
export function manyFailuresTrace(count: number): unknown {
  const base = 1_768_471_200_000n * 1_000_000n;
  const spans: unknown[] = [];
  for (let i = 0; i < count; i++) {
    const start = base + BigInt(i) * 10_000_000n;
    const common = { traceId: `trace-${i}`, kind: 2, attributes: [] as unknown[] };
    spans.push({ ...common, spanId: `root-${i}`, name: `request ${i}`, startTimeUnixNano: String(start), endTimeUnixNano: String(start + 9_000_000n), status: { code: 2, message: `request ${i} failed` } });
    spans.push({ ...common, spanId: `child-${i}`, parentSpanId: `root-${i}`, name: `step ${i}`, startTimeUnixNano: String(start + 1_000_000n), endTimeUnixNano: String(start + 8_000_000n), status: { code: 2, message: `step ${i} failed` } });
  }
  return { resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'bulk-svc' } }] }, scopeSpans: [{ scope: { name: 'e2e' }, spans }] }] };
}
