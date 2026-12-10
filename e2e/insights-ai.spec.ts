import fs from 'node:fs';
import { expect, test, type Locator, type Page } from './support/harness.ts';
import {
  INCIDENT_RULE_IDS,
  INCIDENT_SPAN_IDS,
  INCIDENT_TRACE_ID,
  aiSection,
  card,
  cardTitle,
  detailAside,
  eventsOf,
  insightsButton,
  mountIncident,
  recordEvents,
  selectionOf,
} from './support/insights.ts';

const RECORDED_ANSWER = fs.readFileSync(new URL('../test/fixtures/insights/incident-answer.json', import.meta.url), 'utf8');

/** What the model sent back, as the element keeps it. */
interface AnalysisView {
  readonly summary: string;
  readonly findings: ReadonlyArray<{ id: string; title: string; severity: string; spans: string[]; primary: string | null; basedOn?: string }>;
  readonly sent: { prompt: string; schema: unknown; brief: unknown };
  readonly error?: string;
}

const analysisOf = (viz: Locator): Promise<AnalysisView | null> =>
  viz.evaluate((el) => {
    const { aiAnalysis } = el as HTMLElement & { aiAnalysis: (AnalysisView & { refs?: unknown }) | null };
    if (aiAnalysis === null) return null;
    return JSON.parse(JSON.stringify({ summary: aiAnalysis.summary, findings: aiAnalysis.findings, sent: aiAnalysis.sent, error: aiAnalysis.error })) as AnalysisView;
  });

/** Records every `data-phase` the AI section shows, in order, on `window.__phases`. */
async function recordPhases(viz: Locator): Promise<void> {
  await viz.evaluate((el) => {
    const phases: string[] = [];
    (window as unknown as { __phases: string[] }).__phases = phases;
    const root = el.shadowRoot;
    if (root === null) throw new Error('no shadow root');
    const note = (): void => {
      const phase = root.querySelector('section[data-section="ai"]')?.getAttribute('data-phase');
      if (phase !== null && phase !== undefined && phases[phases.length - 1] !== phase) phases.push(phase);
    };
    note();
    new MutationObserver(note).observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-phase'] });
  });
}

const phasesOf = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as { __phases: string[] }).__phases);

const analyze = (viz: Locator): Locator => aiSection(viz).locator('[data-action="analyze"]');

test.describe('Insights: AI analysis', () => {
  test('Analyse asks the model: running, then a summary with span links and AI cards; the cards and links select spans; only the brief is sent', async ({ page, harness }) => {
    let asked = 0;
    page.on('request', (request) => { if (new URL(request.url()).pathname === '/fixtures/insights-advice') asked++; });
    const viz = await mountIncident(harness, { attrs: { 'insights-advisor': '/fixtures/insights-advice' } });
    await recordEvents(page, ['trace-analyzed']);
    await recordPhases(viz);

    // nothing is asked until the button is pressed
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'idle');
    await page.waitForTimeout(150);
    expect(asked).toBe(0);
    expect(await analysisOf(viz)).toBeNull();

    // everything the page requests from the click to the answer
    const requests: Array<{ method: string; path: string; body: string }> = [];
    page.on('request', (request) => requests.push({ method: request.method(), path: new URL(request.url()).pathname, body: request.postData() ?? '' }));
    await analyze(viz).click();
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'done');
    expect(await phasesOf(page)).toEqual(['idle', 'running', 'done']);
    expect(await eventsOf(page, 'trace-analyzed')).toEqual([{ findings: 4, error: undefined }]);

    // the summary: its span refs are links
    const summary = viz.locator('[data-ai-summary]');
    await expect(summary).toContainText('failed after 2840ms');
    await expect(summary.locator('[data-action="span-link"]')).toHaveCount(4);
    await expect(aiSection(viz).locator('[data-action="rerun"]')).toBeVisible();

    // four cards, marked AI, the worst first
    const analysis = await analysisOf(viz);
    if (analysis === null) throw new Error('no analysis');
    expect(analysis.findings.map((finding) => finding.title)).toEqual([
      'Root cause: row lock wait timeout on inventory_slots',
      'Failure got worse: pool exhausted, then circuit open',
      '3 retries of LockInventory, all failed, took most of the request',
      'Idempotency lock was not the problem',
    ]);
    const aiCards = aiSection(viz).locator('li[data-ai="true"]');
    await expect(aiCards).toHaveCount(4);
    expect(await aiCards.evaluateAll((cards) => cards.map((c) => c.getAttribute('data-severity')))).toEqual(['error', 'error', 'warning', 'info']);
    await expect(aiCards.first().locator('span[title="Written by a language model"]')).toHaveText('AI');
    // the rule findings are still there, and are not AI
    await expect(viz.locator('section[data-section="findings"] li[data-insight-id]')).toHaveCount(INCIDENT_RULE_IDS.length);
    await expect(viz.locator('section[data-section="findings"] li[data-ai="true"]')).toHaveCount(0);

    // a card selects its spans, the main one first, and the detail follows the main one: the first card is about the query of the first attempt
    await cardTitle(viz, analysis.findings[0].id).click();
    await expect(detailAside(viz)).toContainText('SELECT FOR UPDATE inventory_slots');
    expect(analysis.findings[0].primary).toBe('inc-att-1-db'); // three spans have that name: this is the first attempt's
    expect((await selectionOf(viz))[0]).toBe('inc-att-1-db');
    expect(analysis.findings[0].spans.length).toBeGreaterThan(1);
    expect((await selectionOf(viz)).length).toBe(analysis.findings[0].spans.length);

    const second = analysis.findings[1];
    expect(second.spans.length).toBeGreaterThan(1);
    await cardTitle(viz, second.id).click();
    await expect.poll(() => selectionOf(viz)).toEqual([second.primary, ...second.spans.filter((span) => span !== second.primary)]);
    await expect(cardTitle(viz, second.id)).toHaveAttribute('aria-current', 'true');
    await expect(detailAside(viz)).toBeVisible();

    // "Based on" goes to the rule finding the model named
    await card(viz, analysis.findings[0].id).locator('[data-action="based-on"]').click();
    await expect(cardTitle(viz, 'error:inc-00')).toHaveAttribute('aria-current', 'true');
    expect((await selectionOf(viz)).length).toBeGreaterThan(1);

    // a link to a span selects that span alone, and no card is the current one then
    await summary.locator('[data-action="span-link"]').first().click();
    await expect.poll(() => selectionOf(viz)).toEqual(['inc-00']);
    await expect(detailAside(viz)).toContainText('POST /orders/fulfill'); // the first link of the summary is [s6]
    await expect(viz.locator('[data-insight-id] [aria-current="true"]')).toHaveCount(0);

    // what left the page: one request, to the advisor, with the prompt, the schema and a brief of at most 6 KB, and no span id or trace id
    expect(requests.map(({ method, path: route }) => `${method} ${route}`)).toEqual(['POST /fixtures/insights-advice']);
    const raw = requests[0].body;
    const body = JSON.parse(raw) as { prompt: string; schema: unknown; brief: unknown };
    expect(Object.keys(body).sort()).toEqual(['brief', 'prompt', 'schema']);
    expect(Buffer.byteLength(JSON.stringify(body.brief), 'utf8')).toBeLessThanOrEqual(6144);
    expect(Buffer.byteLength(JSON.stringify(body.brief), 'utf8')).toBeGreaterThan(500);
    test.info().annotations.push({ type: 'brief bytes', description: String(Buffer.byteLength(JSON.stringify(body.brief), 'utf8')) });
    for (const id of INCIDENT_SPAN_IDS) expect(raw, `the request holds the span id ${id}`).not.toContain(id);
    expect(raw, 'the request holds the trace id').not.toContain(INCIDENT_TRACE_ID);
    // ... and the host can read exactly what was sent
    expect(analysis.sent).toEqual(body);
  });

  test('a failed answer shows one line and Retry; switching the advisor then asks again', async ({ page, harness }) => {
    harness.allowConsoleErrors(); // the browser logs the 502
    const viz = await mountIncident(harness, { attrs: { 'insights-advisor': '/fixtures/insights-advice-fail' } });
    await recordEvents(page, ['trace-analyzed']);

    await analyze(viz).click();
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'failed');
    await expect(aiSection(viz).locator('[data-ai-error]')).toContainText('502');
    await expect(aiSection(viz).locator('[data-ai-error]')).toContainText('claude exited with an error');
    await expect(aiSection(viz).locator('[data-action="retry"]')).toBeVisible();
    await expect(aiSection(viz).locator('li')).toHaveCount(0);
    expect(await eventsOf(page, 'trace-analyzed')).toEqual([{ findings: 0, error: expect.stringContaining('502') }]);
    expect((await analysisOf(viz))?.error).toContain('502');
    // the rule findings do not depend on the model
    await expect(insightsButton(viz)).toHaveText('Insights · 3');

    // another model: the failure belongs to the old one
    await viz.evaluate((el) => el.setAttribute('insights-advisor', '/fixtures/insights-advice'));
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'idle');
    expect(await analysisOf(viz)).toBeNull();
    await analyze(viz).click();
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'done');
    await expect(aiSection(viz).locator('li[data-ai="true"]')).toHaveCount(4);
    expect(await eventsOf(page, 'trace-analyzed')).toHaveLength(2);
  });

  test('Retry asks the same model again and a good answer replaces the failure', async ({ page, harness }) => {
    harness.allowConsoleErrors();
    let asked = 0;
    await page.route('**/fixtures/insights-advice-flaky', async (route) => {
      asked++;
      if (asked === 1) await route.fulfill({ status: 502, contentType: 'text/plain', body: 'overloaded' });
      else await route.fulfill({ status: 200, contentType: 'application/json', body: RECORDED_ANSWER });
    });
    const viz = await mountIncident(harness, { attrs: { 'insights-advisor': '/fixtures/insights-advice-flaky' } });

    await analyze(viz).click();
    await expect(aiSection(viz).locator('[data-ai-error]')).toContainText('overloaded');
    await aiSection(viz).locator('[data-action="retry"]').click();
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'done');
    await expect(aiSection(viz).locator('li[data-ai="true"]')).toHaveCount(4);
    await expect(aiSection(viz).locator('[data-ai-error]')).toHaveCount(0);
    expect(asked).toBe(2);

    // Re-run asks a third time
    await aiSection(viz).locator('[data-action="rerun"]').click();
    await expect.poll(() => asked).toBe(3);
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'done');
  });

  test('without a model analyzeTrace() asks nothing and resolves null', async ({ page, harness }) => {
    const viz = await mountIncident(harness);
    await recordEvents(page, ['trace-analyzed']);
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'none');
    expect(await viz.evaluate((el) => (el as HTMLElement & { analyzeTrace(): Promise<unknown> }).analyzeTrace())).toBeNull();
    expect(await eventsOf(page, 'trace-analyzed')).toEqual([]);
  });

  test('the page can ask: analyzeCallback replaces the insights-advisor attribute and gets an AbortSignal; analyzeTrace() resolves with the answer', async ({ page, harness }) => {
    // the attribute points at an endpoint that fails: any request to it would show
    let asked = 0;
    page.on('request', (request) => { if (new URL(request.url()).pathname === '/fixtures/insights-advice-fail') asked++; });
    const viz = await mountIncident(harness, { attrs: { 'insights-advisor': '/fixtures/insights-advice-fail' } });
    await recordEvents(page, ['trace-analyzed']);
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'idle');

    const result = await viz.evaluate(async (el, answer) => {
      const host = el as HTMLElement & { analyzeCallback: unknown; analyzeTrace(): Promise<{ findings: unknown[]; sent: { brief: unknown } } | null> };
      const seen: unknown[] = [];
      const signals: unknown[] = [];
      host.analyzeCallback = async (request: unknown, signal: unknown): Promise<unknown> => { seen.push(request); signals.push(signal); return JSON.parse(answer) as unknown; };
      const analysis = await host.analyzeTrace();
      return { findings: analysis?.findings.length ?? -1, requests: seen.length, same: seen[0] === analysis?.sent, signal: signals[0] instanceof AbortSignal };
    }, RECORDED_ANSWER);
    expect(result).toEqual({ findings: 4, requests: 1, same: true, signal: true });
    expect(asked, 'the callback replaces the attribute: nothing is requested from its URL').toBe(0);
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'done');
    await expect(aiSection(viz).locator('li[data-ai="true"]')).toHaveCount(4);
    expect(await eventsOf(page, 'trace-analyzed')).toHaveLength(1);
  });
});
