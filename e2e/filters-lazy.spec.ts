import { clickCenter, expect, test, waterfallRows, type Locator, type Page } from './support/harness.ts';
import { SAMPLE_TRACE } from './support/fixtures.ts';

/** The filter bar is a file of its own next to the element (`log2trace-filters.js`, `.min.js`). */
const isFiltersChunk = (url: string): boolean => /\/log2trace-filters(?:\.min)?\.js$/.test(new URL(url).pathname);

/** The requests for the filters file, by file name, in order. */
function watchFiltersChunk(page: Page): string[] {
  const requested: string[] = [];
  page.on('request', (request) => {
    if (isFiltersChunk(request.url())) requested.push(new URL(request.url()).pathname.split('/').pop() ?? '');
  });
  return requested;
}

/** Holds back the filters file until `release()`, so a test can look at the element while it loads. */
async function holdChunk(page: Page): Promise<{ release: () => void }> {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/log2trace-filters*.js', async (route) => {
    await held;
    await route.continue();
  });
  return { release };
}

const SPAN_NAME = { tag: 'trace-filter' as const, attrs: { field: 'spanName', label: 'Operation', type: 'text', source: 'local', debounce: '20' } };
const bar = (viz: Locator): Locator => viz.locator('[part="filter-bar"]');
const nameInput = (viz: Locator): Locator => viz.locator('[data-filter-field="spanName"][data-filter-type="text"]');
const status = (viz: Locator): Locator => viz.locator('[role="status"]:not([aria-live])');

/** Press Ctrl+F inside the element and say whether the element took it (and so kept the browser's find from opening). */
const pressFind = (viz: Locator): Promise<boolean> => viz.evaluate((el) => {
  const event = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, composed: true, cancelable: true });
  el.shadowRoot?.querySelector('[part="root"]')?.dispatchEvent(event);
  return event.defaultPrevented;
});

for (const bundle of ['dev', 'min'] as const) {
  test.describe(`The filter bar loads only when the page has filters (${bundle} bundle)`, () => {
    test('a page without filters never requests the filters file and has no bar', async ({ page, harness }) => {
      const requested = watchFiltersChunk(page);
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480' }, traceData: SAMPLE_TRACE });
      await expect(waterfallRows(viz)).toHaveCount(5);
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));

      expect(requested).toEqual([]);
      await expect(bar(viz)).toHaveCount(0);
      expect(await pressFind(viz), 'without a bar the page keeps its own find').toBe(false);
    });

    test('a page with a filter requests the file at once, the bar goes before the tabs, and it filters the rows', async ({ page, harness }) => {
      const requested = watchFiltersChunk(page);
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480' }, children: [SPAN_NAME], traceData: SAMPLE_TRACE });

      await expect(nameInput(viz)).toBeVisible();
      expect(requested).toHaveLength(1);
      expect(await viz.locator('[part="root"] > *').first().getAttribute('part'), 'the bar is the first thing in the element').toBe('filter-bar');

      await nameInput(viz).fill('chargeCard');
      await expect(viz.locator('[role="status"][aria-live="polite"]')).toHaveText('1 of 5 spans match');
      expect(await pressFind(viz)).toBe(true);
      await expect(nameInput(viz)).toBeFocused();
    });

    test('while the file is on its way the data shows and Ctrl+F leaves the page alone; the bar then appears', async ({ page, harness }) => {
      const gate = await holdChunk(page);
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480' }, children: [SPAN_NAME], traceData: SAMPLE_TRACE });

      await expect(waterfallRows(viz)).toHaveCount(5);
      await expect(status(viz)).toBeHidden();
      await expect(bar(viz)).toHaveCount(0);
      expect(await pressFind(viz)).toBe(false);

      gate.release();
      await expect(nameInput(viz)).toBeVisible();
      expect(await pressFind(viz)).toBe(true);
      await expect(waterfallRows(viz)).toHaveCount(5);
    });

    test('a file that cannot be loaded shows an error, the rows still render, and a later change of the filters brings the bar', async ({ page, harness }) => {
      harness.allowConsoleErrors(); // the browser logs the failed request
      let failing = true;
      await page.route('**/log2trace-filters*.js', async (route) => {
        if (failing) await route.abort();
        else await route.continue();
      });
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480' }, children: [SPAN_NAME], traceData: SAMPLE_TRACE });

      // the error is a line in the bar's place: it does not cover the data
      const notice = viz.locator('[role="alert"]');
      await expect(notice).toContainText('Could not load the filter bar code');
      await expect(status(viz)).toBeHidden();
      await expect(waterfallRows(viz)).toHaveCount(5);
      await clickCenter(page, waterfallRows(viz).filter({ hasText: 'chargeCard' }));
      await expect(viz.locator('aside[aria-label="Span details"]')).toContainText('chargeCard'); // the click reached the row
      await expect(bar(viz)).toHaveCount(0);

      failing = false;
      await viz.evaluate((el) => el.querySelector('trace-filter')?.setAttribute('label', 'Name'));
      await expect(nameInput(viz)).toBeVisible();
      await expect(notice).toHaveCount(0);
      await expect(status(viz)).toBeHidden();
      await expect(viz.locator('[part="filter-bar"] label')).toHaveText('Name');
      await nameInput(viz).fill('chargeCard');
      await expect(viz.locator('[role="status"][aria-live="polite"]')).toHaveText('1 of 5 spans match');
    });

    test('a page that waits for a required filter tries the file again on its own, and the bar appears once the file is reachable', async ({ page, harness }) => {
      harness.allowConsoleErrors();
      const requested = watchFiltersChunk(page);
      let failing = true;
      await page.route('**/log2trace-filters*.js', async (route) => {
        if (failing) await route.abort();
        else await route.continue();
      });
      await harness.openBlank({ bundle });
      // one view and no data until the filter is filled in: no data change and no tab click can bring the bar back
      const viz = await harness.mount({
        attrs: { height: '480' },
        children: [{ tag: 'trace-filter', attrs: { field: 'service', label: 'Service', type: 'text', source: 'external', required: '' } }],
      });
      await expect(status(viz)).toContainText('Could not load the filter bar code');
      await expect.poll(() => requested.length, { timeout: 5_000 }).toBeGreaterThan(1); // tried again, still failing

      failing = false;
      await expect(viz.locator('[data-filter-field="service"]')).toBeVisible({ timeout: 10_000 });
      await expect(status(viz)).toContainText('Fill in required fields to load traces');
    });

    test('a page whose data never changes tries the file again when another view is opened', async ({ page, harness }) => {
      harness.allowConsoleErrors();
      const requested = watchFiltersChunk(page);
      let failing = true;
      await page.route('**/log2trace-filters*.js', async (route) => {
        if (failing) await route.abort();
        else await route.continue();
      });
      await harness.openBlank({ bundle });
      const viz = await harness.mount({
        attrs: { height: '480' },
        children: [SPAN_NAME, { tag: 'trace-view', attrs: { type: 'waterfall' } }, { tag: 'trace-view', attrs: { type: 'flame' } }],
        traceData: SAMPLE_TRACE,
      });
      await expect(viz.locator('[role="alert"]')).toContainText('Could not load the filter bar code');

      const tabs = viz.locator('[part="tabs"]');
      const before = requested.length; // the automatic retry may have tried once more already
      await tabs.getByRole('tab', { name: 'Flame graph' }).click(); // still failing: one more try, one more error
      await expect.poll(() => requested.length, { timeout: 500 }).toBeGreaterThan(before); // sooner than the next automatic try
      await expect(viz.locator('[role="alert"]')).toContainText('Could not load the filter bar code');

      failing = false;
      await tabs.getByRole('tab', { name: 'Waterfall' }).click();
      await expect(nameInput(viz)).toBeVisible();
      await expect(viz.locator('[role="alert"]')).toHaveCount(0);
    });
  });
}
