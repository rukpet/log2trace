import { clickCenter, expect, test, waterfallRows, type Locator, type Page } from './support/harness.ts';
import { SAMPLE_TRACE } from './support/fixtures.ts';

/** The views other than the waterfall are files of their own next to the element (`log2trace-view-<id>.js`, `.min.js`). */
const chunkUrl = (id: string): RegExp => new RegExp(`/log2trace-view-${id}(?:\\.min)?\\.js$`);
const isViewChunk = (url: string): boolean => /\/log2trace-view-[a-z]+(?:\.min)?\.js$/.test(new URL(url).pathname);

/** The view chunks the page asks for (by file name, in the order of the requests) and those that arrived. */
function watchViewChunks(page: Page): { requested: string[]; finished: string[] } {
  const requested: string[] = [];
  const finished: string[] = [];
  const nameOf = (url: string): string => new URL(url).pathname.split('/').pop() ?? '';
  page.on('request', (request) => {
    if (isViewChunk(request.url())) requested.push(nameOf(request.url()));
  });
  page.on('requestfinished', (request) => {
    if (isViewChunk(request.url())) finished.push(nameOf(request.url()));
  });
  return { requested, finished };
}

/** Holds back one view's chunk until `release()`, so a test can look at the element while it loads. */
async function holdChunk(page: Page, id: string): Promise<{ release: () => void }> {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/log2trace-view-${id}*.js`, async (route) => {
    await held;
    await route.continue();
  });
  return { release };
}

/** Lets the browser go idle once, so what the element scheduled for idle time has started. */
async function untilIdle(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => {
    const idle = (window as unknown as { requestIdleCallback?: (run: () => void) => void }).requestIdleCallback;
    setTimeout(() => (idle === undefined ? setTimeout(resolve, 300) : idle(() => setTimeout(resolve, 100))), 300);
  }));
}

const tab = (viz: Locator, name: string): Locator => viz.locator('[part="tabs"]').getByRole('tab', { name });
const loadingNotice = (viz: Locator): Locator => viz.locator('[role="status"]', { hasText: 'Loading view…' });
const lanesPlot = (viz: Locator): Locator => viz.locator('[part="plot"][aria-label="Trace lanes"]');
const flamePlot = (viz: Locator): Locator => viz.locator('[part="flame"][aria-label="Flame graph"]');

const WATERFALL_AND = (...types: string[]): { tag: 'trace-view'; attrs: Record<string, string> }[] => [
  { tag: 'trace-view', attrs: { type: 'waterfall' } },
  ...types.map((type) => ({ tag: 'trace-view' as const, attrs: { type } })),
];

for (const bundle of ['dev', 'min'] as const) {
  test.describe(`The view code loads only when it is needed (${bundle} bundle)`, () => {
    test('a page that declares no views never requests a view chunk', async ({ page, harness }) => {
      const chunks = watchViewChunks(page);
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480' }, traceData: SAMPLE_TRACE });
      await expect(waterfallRows(viz)).toHaveCount(5);
      await untilIdle(page);
      expect(chunks.requested).toEqual([]);
    });

    test('a declared view is fetched when the browser is idle, and its tab then opens at once', async ({ page, harness }) => {
      const chunks = watchViewChunks(page);
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480' }, children: WATERFALL_AND('lanes'), traceData: SAMPLE_TRACE });
      await expect(waterfallRows(viz)).toHaveCount(5);

      await expect.poll(() => chunks.finished.filter((name) => chunkUrl('lanes').test(`/${name}`))).toHaveLength(1);
      expect(chunks.requested.every((name) => chunkUrl('lanes').test(`/${name}`)), 'only the declared view is fetched').toBe(true);

      await tab(viz, 'Lanes').click();
      await expect(lanesPlot(viz)).toBeVisible();
      await expect(loadingNotice(viz)).toHaveCount(0);
      await expect(tab(viz, 'Lanes')).toHaveAttribute('aria-selected', 'true');
      expect(chunks.requested, 'opening the tab did not fetch the chunk again').toHaveLength(1);
    });

    test('a tab opened while its chunk is on its way says so, and shows the view when it arrives', async ({ page, harness }) => {
      const gate = await holdChunk(page, 'lanes');
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480' }, children: WATERFALL_AND('lanes'), traceData: SAMPLE_TRACE });
      await expect(waterfallRows(viz)).toHaveCount(5);

      await tab(viz, 'Lanes').click();
      await expect(loadingNotice(viz)).toBeVisible();
      await expect(tab(viz, 'Lanes')).toHaveAttribute('aria-selected', 'true');
      await expect(waterfallRows(viz)).toHaveCount(0);
      expect(await viz.evaluate((el) => (el as HTMLElement & { view: string }).view)).toBe('lanes');

      gate.release();
      await expect(lanesPlot(viz)).toBeVisible();
      await expect(loadingNotice(viz)).toHaveCount(0);
    });

    test('the view that was left comes back as it was, and the events name it as previous', async ({ page, harness }) => {
      const gate = await holdChunk(page, 'lanes');
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480' }, children: WATERFALL_AND('lanes'), traceData: SAMPLE_TRACE });
      await expect(waterfallRows(viz)).toHaveCount(5);
      await viz.evaluate((el) => {
        const events: Array<{ view: string; previous: string }> = [];
        (window as unknown as Record<string, unknown>).__viewEvents = events;
        el.addEventListener('view-changed', (e) => events.push((e as CustomEvent<{ view: string; previous: string }>).detail));
      });

      await tab(viz, 'Lanes').click();
      await expect(loadingNotice(viz)).toBeVisible();
      gate.release();
      await expect(lanesPlot(viz)).toBeVisible();
      await tab(viz, 'Waterfall').click();
      await expect(waterfallRows(viz)).toHaveCount(5);

      const events = await page.evaluate(() => (window as unknown as { __viewEvents: unknown[] }).__viewEvents);
      expect(events).toEqual([{ view: 'lanes', previous: 'waterfall' }, { view: 'waterfall', previous: 'lanes' }]);
    });

    test('a faster click on another tab wins over the view that was still loading', async ({ page, harness }) => {
      const gate = await holdChunk(page, 'lanes');
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480' }, children: WATERFALL_AND('lanes', 'flame'), traceData: SAMPLE_TRACE });
      await expect(waterfallRows(viz)).toHaveCount(5);

      await tab(viz, 'Lanes').click();
      await expect(loadingNotice(viz)).toBeVisible();
      await tab(viz, 'Flame graph').click();
      await expect(flamePlot(viz)).toBeVisible();
      await expect(loadingNotice(viz)).toHaveCount(0);

      gate.release();
      await untilIdle(page);
      await expect(flamePlot(viz)).toBeVisible();
      await expect(lanesPlot(viz)).toHaveCount(0);
      await expect(tab(viz, 'Flame graph')).toHaveAttribute('aria-selected', 'true');
      expect(await viz.evaluate((el) => (el as HTMLElement & { view: string }).view)).toBe('flame');
    });

    test('a chunk that cannot be loaded shows an error in the surface, and the next click tries again', async ({ page, harness }) => {
      harness.allowConsoleErrors(); // the browser logs the failed request
      let failing = true;
      await page.route('**/log2trace-view-lanes*.js', async (route) => {
        if (failing) await route.abort();
        else await route.continue();
      });
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480' }, children: WATERFALL_AND('lanes'), traceData: SAMPLE_TRACE });
      await expect(waterfallRows(viz)).toHaveCount(5);

      await tab(viz, 'Lanes').click();
      const alert = viz.locator('[role="alert"]');
      await expect(alert).toBeVisible();
      await expect(alert).toContainText('Could not load the Lanes view code');
      await expect(alert).toContainText('log2trace-view-lanes');
      await expect(loadingNotice(viz)).toHaveCount(0);
      await expect(tab(viz, 'Lanes')).toHaveAttribute('aria-selected', 'true');

      failing = false;
      await tab(viz, 'Lanes').click();
      await expect(lanesPlot(viz)).toBeVisible();
      await expect(alert).toHaveCount(0);

      // setting `view` tries again as well
      await tab(viz, 'Waterfall').click();
      await expect(waterfallRows(viz)).toHaveCount(5);
    });

    test('setting view to a failing view and back to the waterfall leaves no notice behind', async ({ page, harness }) => {
      harness.allowConsoleErrors();
      await page.route('**/log2trace-view-flame*.js', (route) => route.abort());
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480' }, children: WATERFALL_AND('flame'), traceData: SAMPLE_TRACE });
      await expect(waterfallRows(viz)).toHaveCount(5);

      await viz.evaluate((el) => { (el as HTMLElement & { view: string }).view = 'flame'; });
      await expect(viz.locator('[role="alert"]')).toBeVisible();
      await viz.evaluate((el) => { (el as HTMLElement & { view: string }).view = 'waterfall'; });
      await expect(waterfallRows(viz)).toHaveCount(5);
      await expect(viz.locator('[role="alert"]')).toHaveCount(0);
    });

    test('a lazy view can be the first one: the view attribute names it at mount', async ({ harness }) => {
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480', view: 'lanes' }, children: WATERFALL_AND('lanes'), traceData: SAMPLE_TRACE });
      await expect(lanesPlot(viz)).toBeVisible();
      await expect(loadingNotice(viz)).toHaveCount(0);
      await expect(tab(viz, 'Lanes')).toHaveAttribute('aria-selected', 'true');
      await expect(viz).toHaveAttribute('view', 'lanes');
    });

    test('the toolbar row keeps its place while a view loads and after a load error', async ({ page, harness }) => {
      harness.allowConsoleErrors();
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => { release = resolve; });
      // the request waits, then fails: the surface shows the notice first and the error after it
      await page.route('**/log2trace-view-lanes*.js', async (route) => {
        await held;
        await route.abort();
      });
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480' }, children: WATERFALL_AND('lanes'), traceData: SAMPLE_TRACE });
      await expect(waterfallRows(viz)).toHaveCount(5);
      const toolbar = viz.locator('[role="toolbar"][aria-label="Trace view controls"]');
      await expect(toolbar).toBeVisible();

      await tab(viz, 'Lanes').click();
      await expect(loadingNotice(viz)).toBeVisible();
      await expect(toolbar).toBeVisible();

      release();
      await expect(viz.locator('[role="alert"]')).toBeVisible();
      await expect(toolbar).toBeVisible();
    });

    test('removing the tab of a view that is still loading drops the stale view attribute', async ({ page, harness }) => {
      const gate = await holdChunk(page, 'lanes');
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480' }, children: WATERFALL_AND('lanes'), traceData: SAMPLE_TRACE });
      await expect(waterfallRows(viz)).toHaveCount(5);

      await tab(viz, 'Lanes').click();
      await expect(loadingNotice(viz)).toBeVisible();
      await expect(viz).toHaveAttribute('view', 'lanes');

      await viz.evaluate((el) => el.querySelector('trace-view[type="lanes"]')?.remove());
      await expect(waterfallRows(viz)).toHaveCount(5);
      await expect(loadingNotice(viz)).toHaveCount(0);
      expect(await viz.getAttribute('view')).not.toBe('lanes');

      gate.release();
      await untilIdle(page);
      await expect(lanesPlot(viz)).toHaveCount(0);
      await expect(waterfallRows(viz)).toHaveCount(5);
    });

    test('the element file alone still renders the waterfall with its details', async ({ page, harness }) => {
      harness.allowConsoleErrors(); // the browser logs the blocked prefetches
      await page.route((url) => isViewChunk(url.href), (route) => route.abort());
      await harness.openBlank({ bundle });
      const viz = await harness.mount({
        attrs: { height: '480', 'detail-panel-width': '340px' },
        children: WATERFALL_AND('lanes', 'flame', 'service', 'sequence', 'stats'),
        traceData: SAMPLE_TRACE,
      });
      await expect(waterfallRows(viz)).toHaveCount(5);
      await untilIdle(page); // the prefetch fails quietly

      await clickCenter(page, waterfallRows(viz).filter({ hasText: 'chargeCard' }));
      const detail = viz.locator('aside[aria-label="Span details"]');
      await expect(detail).toBeVisible();
      await expect(detail).toContainText('chargeCard');
      await expect(viz.locator('[role="alert"]')).toHaveCount(0);
    });
  });
}
