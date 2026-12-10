import { expect, test, type Locator, type Page } from './support/harness.ts';
import fs from 'node:fs';
import { SAMPLE_TRACE } from './support/fixtures.ts';
import { aiSection, eventsOf, insightsButton, insightsOf, insightsPanel, mountIncident, recordEvents } from './support/insights.ts';

const SLOW = '/fixtures/insights-advice-slow?delay=2500';
const RECORDED_ANSWER = fs.readFileSync(new URL('../test/fixtures/insights/incident-answer.json', import.meta.url), 'utf8');

const abortedRequests = async (page: Page, baseUrl: string): Promise<number> =>
  (await (await page.request.get(`${baseUrl}/fixtures/insights-advice-slow-aborted`)).json()) as number;

const analyze = (viz: Locator): Locator => aiSection(viz).locator('[data-action="analyze"]');

test.describe('Insights: an analysis belongs to the trace and the element it was asked for', () => {
  test('Cancel stops the question and goes back to ready; the server sees the request given up', async ({ page, harness }) => {
    const viz = await mountIncident(harness, { attrs: { 'insights-advisor': SLOW } });
    await recordEvents(page, ['trace-analyzed']);
    const before = await abortedRequests(page, harness.baseUrl);

    await analyze(viz).click();
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'running');
    await expect(aiSection(viz)).toContainText('Analysing');
    await expect(aiSection(viz).locator('[data-action="analyze"]')).toHaveCount(0);
    await aiSection(viz).locator('[data-action="cancel"]').click();

    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'idle');
    await expect.poll(() => abortedRequests(page, harness.baseUrl)).toBe(before + 1);
    expect(await viz.evaluate((el) => (el as HTMLElement & { aiAnalysis: unknown }).aiAnalysis)).toBeNull();
    expect(await eventsOf(page, 'trace-analyzed')).toEqual([]); // a cancelled question has no answer to report
    await expect(insightsButton(viz)).toHaveText('Insights · 3');

    // and it can be asked again
    await expect(analyze(viz)).toBeVisible();
  });

  test('removing the element aborts the question and its answer is dropped; moving it does not', async ({ page, harness }) => {
    const viz = await mountIncident(harness, { attrs: { 'insights-advisor': SLOW } });
    await recordEvents(page, ['trace-analyzed']);
    const before = await abortedRequests(page, harness.baseUrl);

    await analyze(viz).click();
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'running');
    // moved: out and in again in the same task
    await viz.evaluate((el) => {
      const parent = el.parentElement;
      if (parent === null) throw new Error('no parent');
      el.remove();
      parent.append(el);
    });
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'running');
    await page.waitForTimeout(300);
    expect(await abortedRequests(page, harness.baseUrl)).toBe(before);
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'done', { timeout: 6_000 }); // the answer of the question that was kept
    expect(await eventsOf(page, 'trace-analyzed')).toHaveLength(1);

    // removed: the question is given up, and no answer is reported
    await aiSection(viz).locator('[data-action="rerun"]').click();
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'running');
    // events of a detached element never reach the document: listen on the element itself, and keep it to look at afterwards
    await viz.evaluate((el) => {
      const kept = window as unknown as { __removed: HTMLElement & { aiAnalysis: unknown }; __removedAnswers: number };
      kept.__removed = el as HTMLElement & { aiAnalysis: unknown };
      kept.__removedAnswers = 0;
      el.addEventListener('trace-analyzed', () => { kept.__removedAnswers++; });
      el.remove();
    });
    await expect.poll(() => abortedRequests(page, harness.baseUrl)).toBe(before + 1);
    await page.waitForTimeout(300);
    expect(await eventsOf(page, 'trace-analyzed')).toHaveLength(1);
    expect(await page.evaluate(() => (window as unknown as { __removedAnswers: number }).__removedAnswers), 'the removed element reported an answer').toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __removed: { aiAnalysis: unknown } }).__removed.aiAnalysis), 'the removed element kept an answer').toBeNull();
  });

  test('an answer that comes after the element was removed is dropped, even from a model that ignores the abort', async ({ page, harness }) => {
    const viz = await mountIncident(harness);
    await viz.evaluate((el, answer) => {
      // a model the page asks itself, which never looks at its signal and answers when the test says so
      const kept = window as unknown as { __answer: () => void; __removed: HTMLElement & { aiAnalysis: unknown }; __removedAnswers: number; __aborted: boolean };
      kept.__aborted = false;
      (el as HTMLElement & { analyzeCallback: unknown }).analyzeCallback = (_request: unknown, signal: AbortSignal): Promise<unknown> => {
        signal.addEventListener('abort', () => { kept.__aborted = true; });
        return new Promise((resolve) => { kept.__answer = () => resolve(JSON.parse(answer) as unknown); });
      };
    }, RECORDED_ANSWER);
    await recordEvents(page, ['trace-analyzed']);
    await analyze(viz).click();
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'running');

    await viz.evaluate((el) => {
      const kept = window as unknown as { __removed: HTMLElement & { aiAnalysis: unknown }; __removedAnswers: number };
      kept.__removed = el as HTMLElement & { aiAnalysis: unknown };
      kept.__removedAnswers = 0;
      el.addEventListener('trace-analyzed', () => { kept.__removedAnswers++; });
      el.remove();
    });
    expect(await page.evaluate(() => (window as unknown as { __aborted: boolean }).__aborted), 'removing the element aborts the question').toBe(true);
    // the model answers anyway
    await page.evaluate(() => (window as unknown as { __answer: () => void }).__answer());
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => (window as unknown as { __removedAnswers: number }).__removedAnswers), 'the removed element reported the late answer').toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __removed: { aiAnalysis: unknown } }).__removed.aiAnalysis), 'the removed element kept the late answer').toBeNull();
    expect(await eventsOf(page, 'trace-analyzed')).toEqual([]);
  });

  test('a load that fails puts the old trace away: no button or panel beside the error, the question is given up and its answer ignored', async ({ page, harness }) => {
    harness.allowConsoleErrors(); // the browser logs the 404
    const viz = await mountIncident(harness, { attrs: { 'insights-advisor': SLOW } });
    await recordEvents(page, ['trace-analyzed', 'insights-changed']);
    const before = await abortedRequests(page, harness.baseUrl);
    await analyze(viz).click();
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'running');

    await viz.evaluate((el) => el.setAttribute('data-url', '/fixtures/missing-404.json'));
    await expect(viz.getByText(/^Error: /)).toBeVisible();
    await expect(insightsButton(viz)).toBeHidden();
    await expect(insightsPanel(viz)).toBeHidden();
    await expect.poll(() => abortedRequests(page, harness.baseUrl)).toBe(before + 1);
    expect(await viz.evaluate((el) => (el as HTMLElement & { insights: unknown[] }).insights)).toEqual([]);
    expect(await eventsOf(page, 'insights-changed')).toContainEqual({ count: 0 });
    expect(await eventsOf(page, 'trace-analyzed')).toEqual([]); // an answer that still came is dropped: see the controller tests
    expect(await viz.evaluate((el) => (el as HTMLElement & { aiAnalysis: unknown }).aiAnalysis)).toBeNull();
  });

  test('new data clears the answer, recomputes the findings and tells the page', async ({ page, harness }) => {
    const viz = await mountIncident(harness, { attrs: { 'insights-advisor': '/fixtures/insights-advice' } });
    await recordEvents(page, ['insights-changed', 'trace-analyzed']);
    await analyze(viz).click();
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'done');
    await expect(aiSection(viz).locator('li[data-ai="true"]')).toHaveCount(4);
    const incident = (await insightsOf(viz)).map((insight) => insight.id);
    expect(incident).toHaveLength(3);

    // another trace through the property
    await viz.evaluate((el, trace) => { (el as HTMLElement & { traceData: unknown }).traceData = trace; }, SAMPLE_TRACE);
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'idle');
    await expect(aiSection(viz).locator('li')).toHaveCount(0);
    await expect(viz.locator('li[data-ai="true"]')).toHaveCount(0);
    await expect(analyze(viz)).toBeVisible();
    expect(await viz.evaluate((el) => (el as HTMLElement & { aiAnalysis: unknown }).aiAnalysis)).toBeNull();
    const sample = (await insightsOf(viz)).map((insight) => insight.id);
    expect(sample).not.toEqual(incident);
    await expect(viz.locator('section[data-section="findings"] [data-summary]')).toContainText('5 spans');
    await expect(insightsButton(viz)).toHaveText(`Insights · ${sample.length}`);
    expect(await eventsOf(page, 'insights-changed')).toContainEqual({ count: sample.length });

    // and asking again gives an answer for this trace
    await analyze(viz).click();
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'done');
    expect(await eventsOf(page, 'trace-analyzed')).toHaveLength(2);
  });

  const NEW_DATA: ReadonlyArray<{ readonly how: string; readonly load: (el: HTMLElement) => unknown }> = [
    { how: 'the data-url attribute', load: (el) => el.setAttribute('data-url', '/fixtures/trace.json') },
    { how: 'loadTraceData()', load: (el) => (el as HTMLElement & { loadTraceData(url: string): Promise<void> }).loadTraceData('/fixtures/trace.json') },
  ];
  for (const { how, load } of NEW_DATA) {
    test(`new data through ${how} clears the answer too, and a question still on its way is given up and its answer ignored`, async ({ page, harness }) => {
      const viz = await mountIncident(harness, { attrs: { 'insights-advisor': SLOW } });
      await recordEvents(page, ['trace-analyzed']);
      const before = await abortedRequests(page, harness.baseUrl);

      await analyze(viz).click();
      await expect(aiSection(viz)).toHaveAttribute('data-phase', 'running');
      await viz.evaluate(load);
      await expect(aiSection(viz)).toHaveAttribute('data-phase', 'idle');
      await expect.poll(() => abortedRequests(page, harness.baseUrl)).toBe(before + 1);
      await page.waitForTimeout(300);
      expect(await eventsOf(page, 'trace-analyzed')).toEqual([]);
      await expect(viz.locator('li[data-ai="true"]')).toHaveCount(0);
    });
  }

  test('changing the advisor drops the answer of the old one', async ({ harness }) => {
    const viz = await mountIncident(harness, { attrs: { 'insights-advisor': '/fixtures/insights-advice' } });
    await analyze(viz).click();
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'done');

    await viz.evaluate((el) => el.removeAttribute('insights-advisor'));
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'none');
    await expect(viz.locator('li[data-ai="true"]')).toHaveCount(0);
    await expect(aiSection(viz)).toContainText('insights-advisor');
    expect(await analyze(viz).count()).toBe(0);
  });
});
