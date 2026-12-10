import { expect, test, type Locator, type Page } from './support/harness.ts';
import { SAMPLE_TRACE } from './support/fixtures.ts';
import { aiSection, eventsOf, insightsButton, insightsOf, mountIncident, recordEvents } from './support/insights.ts';

const SLOW = '/fixtures/insights-advice-slow?delay=2500';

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
    await viz.evaluate((el) => el.remove());
    await expect.poll(() => abortedRequests(page, harness.baseUrl)).toBe(before + 1);
    await page.waitForTimeout(300);
    expect(await eventsOf(page, 'trace-analyzed')).toHaveLength(1);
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

  test('new data through data-url clears the answer too, and a question still on its way is given up and its answer ignored', async ({ page, harness }) => {
    const viz = await mountIncident(harness, { attrs: { 'insights-advisor': SLOW } });
    await recordEvents(page, ['trace-analyzed']);
    const before = await abortedRequests(page, harness.baseUrl);

    await analyze(viz).click();
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'running');
    await viz.evaluate((el) => (el as HTMLElement & { loadTraceData(url: string): Promise<void> }).loadTraceData('/fixtures/trace.json'));
    await expect(aiSection(viz)).toHaveAttribute('data-phase', 'idle');
    await expect.poll(() => abortedRequests(page, harness.baseUrl)).toBe(before + 1);
    await page.waitForTimeout(300);
    expect(await eventsOf(page, 'trace-analyzed')).toEqual([]);
    await expect(viz.locator('li[data-ai="true"]')).toHaveCount(0);
  });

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
