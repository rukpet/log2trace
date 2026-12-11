import { clickCenter, expect, test, waterfallRows, type Locator, type Page } from './support/harness.ts';
import { SAMPLE_TRACE } from './support/fixtures.ts';
import { insightsButton, insightsPanel } from './support/insights.ts';

/** The insights code is a file of its own next to the element: any file of the build that has "insights" in its name, whatever the bundler calls it. */
const isChunk = (url: string): boolean => {
  const { pathname } = new URL(url);
  return pathname.startsWith('/dist/') && pathname.includes('insights');
};

/** The URLs of the insights file the page asks for, in order. */
function watchChunkRequests(page: Page): string[] {
  const urls: string[] = [];
  page.on('request', (request) => {
    if (isChunk(request.url())) urls.push(request.url());
  });
  return urls;
}

const notice = (viz: Locator): Locator => viz.locator('div[data-notice="insights"][role="alert"]');

for (const bundle of ['dev', 'min'] as const) {
  test.describe(`The insights code loads only when the page asks for it (${bundle} bundle)`, () => {
    test('a page without insights never requests the file and shows no Insights button; setting the attribute requests it once', async ({ page, harness }) => {
      const requested = watchChunkRequests(page);
      await harness.openBlank({ bundle });
      const viz = await harness.mount({
        attrs: { height: '480' },
        children: [{ tag: 'trace-view', attrs: { type: 'waterfall' } }, { tag: 'trace-view', attrs: { type: 'flame' } }],
        traceData: SAMPLE_TRACE,
      });
      await expect(waterfallRows(viz)).toHaveCount(5);
      await page.waitForTimeout(500);

      expect(requested).toEqual([]);
      await expect(insightsButton(viz)).toBeHidden();
      await expect(insightsPanel(viz)).toHaveCount(0);
      expect(await viz.evaluate((el) => (el as HTMLElement & { insights: unknown[] }).insights)).toEqual([]);
      // the other lazy code did not bring it in either: opening the flame view is not a reason to load the insights
      await viz.locator('[part="tabs"] [role="tab"]', { hasText: 'Flame' }).first().click();
      await expect(viz.locator('[part="flame"]')).toBeVisible();
      expect(requested).toEqual([]);

      await viz.evaluate((el) => el.setAttribute('insights', ''));
      await expect(insightsButton(viz)).toBeVisible();
      await expect(insightsPanel(viz)).toHaveCount(1);
      await expect(insightsPanel(viz)).toBeHidden(); // closed until the button opens it
      expect(requested).toHaveLength(1);
      expect(await viz.evaluate((el) => (el as HTMLElement & { insights: unknown[] }).insights.length)).toBeGreaterThan(0);

      // more data and more attributes load nothing more
      await viz.evaluate((el, trace) => { (el as HTMLElement & { traceData: unknown }).traceData = trace; }, SAMPLE_TRACE);
      await viz.evaluate((el) => el.setAttribute('insights', 'errors'));
      await page.waitForTimeout(200);
      expect(requested).toHaveLength(1);

      // taking the attribute away turns it off again
      await viz.evaluate((el) => el.removeAttribute('insights'));
      await expect(insightsButton(viz)).toBeHidden();
      await expect(insightsPanel(viz)).toHaveCount(0);
      expect(await viz.evaluate((el) => (el as HTMLElement & { insights: unknown[] }).insights)).toEqual([]);
    });

    test('a page with insights requests the file at once, and the panel goes before the stage', async ({ page, harness }) => {
      const requested = watchChunkRequests(page);
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480', insights: '' }, traceData: SAMPLE_TRACE });
      await expect(insightsButton(viz)).toBeVisible();
      expect(requested).toHaveLength(1);
      const order = await viz.evaluate((el) => {
        const panel = el.shadowRoot?.querySelector('[part="insights-panel"]');
        const siblings = panel?.parentElement === null || panel === null || panel === undefined ? [] : [...panel.parentElement.children];
        return siblings.indexOf(panel as Element);
      });
      expect(order).toBe(0);
    });

    test('a file that cannot be loaded shows one line, the trace still works, and a later try without the failure brings the panel', async ({ page, harness }) => {
      harness.allowConsoleErrors(); // the browser logs the failed request
      let failing = true;
      await page.route((url) => isChunk(url.href), async (route) => {
        if (failing) await route.abort();
        else await route.continue();
      });
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480', insights: '' }, traceData: SAMPLE_TRACE });

      await expect(notice(viz)).toContainText(/insights/i);
      await expect(waterfallRows(viz)).toHaveCount(5);
      await expect(insightsButton(viz)).toBeHidden();
      await expect(insightsPanel(viz)).toHaveCount(0);
      await clickCenter(page, waterfallRows(viz).filter({ hasText: 'chargeCard' }));
      await expect(viz.locator('aside[aria-label="Span details"]')).toContainText('chargeCard'); // the click reached the row
      // the line is in front of the tabs, not over the data
      expect(await viz.evaluate((el) => {
        const line = el.shadowRoot?.querySelector('[data-notice="insights"]');
        return line?.nextElementSibling?.getAttribute('part') ?? null;
      })).toBe('tabs');

      // the file is reachable again: a change of the attribute tries it again
      failing = false;
      await viz.evaluate((el) => el.setAttribute('insights', 'errors,retries'));
      await expect(insightsButton(viz)).toBeVisible();
      await expect(notice(viz)).toHaveCount(0);
      await expect(insightsPanel(viz)).toHaveCount(1);
      await expect(waterfallRows(viz)).toHaveCount(5);
    });

    test('a file that failed is tried again when new data arrives', async ({ page, harness }) => {
      harness.allowConsoleErrors();
      let failing = true;
      const requested = watchChunkRequests(page);
      await page.route((url) => isChunk(url.href), async (route) => {
        if (failing) await route.abort();
        else await route.continue();
      });
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480', insights: '' }, traceData: SAMPLE_TRACE });
      await expect(notice(viz)).toBeVisible();
      const before = requested.length;

      failing = false;
      await viz.evaluate((el, trace) => { (el as HTMLElement & { traceData: unknown }).traceData = trace; }, SAMPLE_TRACE);
      await expect(insightsButton(viz)).toBeVisible();
      await expect(notice(viz)).toHaveCount(0);
      expect(requested.length).toBeGreaterThan(before);
    });

    test('while the file is on its way the trace shows without a panel; the panel then appears', async ({ page, harness }) => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route((url) => isChunk(url.href), async (route) => {
        await held;
        await route.continue();
      });
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480', insights: '' }, traceData: SAMPLE_TRACE });
      await expect(waterfallRows(viz)).toHaveCount(5);
      await expect(insightsButton(viz)).toBeHidden();
      await expect(notice(viz)).toHaveCount(0);
      expect(await viz.evaluate((el) => (el as HTMLElement & { insights: unknown[] }).insights)).toEqual([]);

      release();
      await expect(insightsButton(viz)).toBeVisible();
      await expect(insightsPanel(viz)).toHaveCount(1);
    });
  });
}
