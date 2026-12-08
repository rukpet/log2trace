import { clickCenter, expect, test, waterfallRows } from './support/harness.ts';
import { FINTECH_ATTRS, expectSpans, spanCount } from './support/mapping.ts';

/** Records whose trace id is ambiguous (the span name field `id` and the trace field `op` are a coin flip): inference is unsure. */
const AMBIGUOUS_LOGS = Array.from({ length: 60 }, (_, i) => ({
  id: `t${i % 6}`, svc: `s${i % 3}`, op: `o${i % 4}`, time: 1_700_000_000_000 + i * 1000, status: i % 7 === 0 ? 500 : 200,
}));

test.describe('Automatic mapping', () => {
  test('auto-mapping with no mapping attributes draws the trace: fintech 21 spans, logs.json 94', async ({ harness }) => {
    await harness.openBlank();
    const fintech = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json', 'auto-mapping': '' } });
    await expectSpans(fintech, 21);
    await expect(fintech.locator('[role="status"]:not([aria-live])')).toBeHidden();

    const big = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/demo-logs.json', 'auto-mapping': '' } });
    await expectSpans(big, 94);
  });

  test('without auto-mapping the status says so and lists the attributes to copy', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json' } });

    const status = viz.locator('[role="status"]:not([aria-live])');
    await expect(status).toBeVisible();
    await expect(status).toContainText('plain logs without a complete mapping');
    await expect(status).toContainText('auto-mapping');
    for (const [name, value] of Object.entries(FINTECH_ATTRS)) await expect(status).toContainText(`${name}="${value}"`);
    await expect(status).not.toContainText('not iterable');
    await expect(viz.getByRole('button', { name: 'Mapping' })).toHaveCount(0);
  });

  test('a mapping that is set fully is used as it is: no inference, no button', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json', 'auto-mapping': '', ...FINTECH_ATTRS } });
    await expectSpans(viz, 21);
    await expect(viz.getByRole('button', { name: 'Mapping' })).toHaveCount(0);
    expect(await viz.evaluate((el) => (el as HTMLElement & { mapping: unknown }).mapping)).toBeNull();
  });

  test('mapping-applied bubbles with the config, choices, warnings and source; the mapping getter returns the same', async ({ page, harness }) => {
    await harness.openBlank();
    const detail = await page.evaluate(async () => {
      const root = document.getElementById('root');
      if (root === null) throw new Error('Missing #root');
      const el = document.createElement('trace-visualizer');
      el.id = 'viz';
      el.setAttribute('height', '480');
      el.setAttribute('auto-mapping', '');
      el.setAttribute('data-url', '/fixtures/fintech-logs.json');
      // on the document, not on the element: the event must bubble out of the shadow root
      const applied = new Promise<unknown>((resolve) => document.addEventListener('mapping-applied', (event) => resolve((event as CustomEvent).detail), { once: true }));
      root.append(el);
      return await applied;
    });
    const applied = detail as { config: Record<string, unknown>; choices: Record<string, { path: unknown; source: string }>; warnings: string[]; source: string };
    expect(applied.source).toBe('heuristic');
    expect(applied.config).toMatchObject({ traceIdField: 'trace.id', serviceNameField: 'service.name', spanNameField: 'operation', timestampField: 'ts' });
    expect(applied.choices.traceIdField).toMatchObject({ path: 'trace.id', source: 'heuristic' });
    expect(applied.warnings).toEqual([]);

    const viz = page.locator('trace-visualizer#viz');
    const mapping = await viz.evaluate((el) => (el as HTMLElement & { mapping: { config: unknown; warnings: unknown } | null }).mapping);
    expect(mapping?.config).toEqual(applied.config);
  });

  test('an explicit attribute wins over inference, and is marked as set explicitly', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json', 'auto-mapping': '', 'service-name-field': 'component' } });
    await expect.poll(() => spanCount(viz)).toBeGreaterThan(0);
    const mapping = await viz.evaluate((el) => (el as HTMLElement & { mapping: { config: { serviceNameField: string }; choices: { serviceNameField: { source: string } } } }).mapping);
    expect(mapping.config.serviceNameField).toBe('component');
    expect(mapping.choices.serviceNameField.source).toBe('fixed');
  });

  test('logData without a config is inferred with auto-mapping; without it the status asks for a mapping', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'auto-mapping': '' } });
    const logs = await viz.evaluate(async () => (await fetch('/fixtures/fintech-logs.json')).json() as Promise<unknown[]>);
    await viz.evaluate((el, input) => { (el as HTMLElement & { logData: unknown }).logData = { logs: input }; }, logs);
    await expectSpans(viz, 21);

    await viz.evaluate((el, input) => {
      el.removeAttribute('auto-mapping');
      (el as HTMLElement & { logData: unknown }).logData = { logs: input };
    }, logs);
    await expect(viz.locator('[role="status"]:not([aria-live])')).toContainText('auto-mapping');
  });

  test('loading other logs infers their own mapping; a load without auto-mapping drops the button', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'auto-mapping': '', 'data-url': '/fixtures/fintech-logs.json' } });
    await expectSpans(viz, 21);

    // other logs of another shape: their mapping is worked out again, not the fintech one reused
    const second = await viz.evaluate(async (el) => {
      const host = el as HTMLElement & { mapping: { config: { traceIdField: string } }; loadTraceData(url: string): Promise<void> };
      await host.loadTraceData('/fixtures/demo-logs.json');
      return host.mapping.config.traceIdField;
    });
    expect(second).toBe('text.BTMID');
    await expectSpans(viz, 94);

    // auto-mapping off: the status asks for a mapping, and nothing inferred is left behind
    const third = await viz.evaluate(async (el) => {
      const host = el as HTMLElement & { mapping: unknown; loadTraceData(url: string): Promise<void> };
      host.removeAttribute('auto-mapping');
      await host.loadTraceData('/fixtures/fintech-logs.json');
      return host.mapping;
    });
    expect(third).toBeNull();
    await expect(viz.getByRole('button', { name: 'Mapping' })).toBeHidden();
  });

  test('the Mapping button exists only with inference, and its panel shows fields and reasons; a span replaces it and the button brings it back', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '520', 'auto-mapping': '', 'data-url': '/fixtures/fintech-logs.json' } });
    const button = viz.getByRole('button', { name: 'Mapping' });
    await expect(button).toBeVisible();
    await expect(button).toHaveAttribute('aria-label', 'Mapping');
    await expect(button).toHaveAttribute('aria-expanded', 'false');

    const panel = viz.locator('aside[aria-label="Mapping"]');
    await expect(panel).toBeHidden();
    await button.click();
    await expect(panel).toBeVisible();
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await expect(panel).toContainText('Trace id');
    await expect(panel).toContainText('trace.id');
    await expect(panel).toContainText('Why');
    await expect(panel).toContainText('inferred');
    await expect(panel.getByRole('button', { name: 'Copy as attributes' })).toBeVisible();

    await clickCenter(page, waterfallRows(viz).first());
    const details = viz.locator('aside[aria-label="Span details"]');
    await expect(details).toBeVisible();
    await expect(panel).toBeHidden();
    await expect(button).toHaveAttribute('aria-expanded', 'false');

    await button.click();
    await expect(panel).toBeVisible();
    // closing the mapping panel goes back to the span that is still selected
    await panel.getByRole('button', { name: 'Close details' }).click();
    await expect(details).toBeVisible();
    await expect(panel).toBeHidden();
  });

  test('the button has a marker and says so when inference is unsure', async ({ harness }) => {
    await harness.openBlank();
    const sure = await harness.mount({ attrs: { height: '480', 'auto-mapping': '', 'data-url': '/fixtures/fintech-logs.json' } });
    await expect(sure.getByRole('button', { name: 'Mapping', exact: true })).toBeVisible();

    const unsure = await harness.mount({ attrs: { height: '480', 'auto-mapping': '' }, logData: { logs: AMBIGUOUS_LOGS } });
    const button = unsure.getByRole('button', { name: /^Mapping, .*low-confidence/ });
    await expect(button).toBeVisible();
    await expect(button).toHaveText('Mapping');
  });

  test('Copy as attributes copies attributes that reproduce the same trace', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'auto-mapping': '', 'data-url': '/fixtures/fintech-logs.json' } });
    await expectSpans(viz, 21);
    await expect(waterfallRows(viz).first()).toBeVisible(); // the rows are drawn a frame after the data arrives
    const inferredRows = await waterfallRows(viz).allTextContents();

    await page.evaluate(() => {
      const copied: string[] = [];
      (window as unknown as { __copied: string[] }).__copied = copied;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
    });
    await viz.getByRole('button', { name: 'Mapping' }).click();
    await viz.getByRole('button', { name: 'Copy as attributes' }).click();
    await expect(viz.locator('aside[aria-label="Mapping"] [role="status"]')).toHaveText('Copied');

    const [text] = await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
    const attrs: Record<string, string> = {};
    for (const match of text.matchAll(/([a-z-]+)="([^"]*)"/g)) attrs[match[1]] = match[2];
    expect(attrs).toMatchObject(FINTECH_ATTRS);

    const pinned = await harness.mount({ id: 'pinned', attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json', ...attrs } });
    await expectSpans(pinned, 21);
    await expect(waterfallRows(pinned).first()).toBeVisible();
    expect(await waterfallRows(pinned).allTextContents()).toEqual(inferredRows);
  });

  test('when the clipboard is missing or refuses, the attributes are shown to select and nothing throws', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'auto-mapping': '', 'data-url': '/fixtures/fintech-logs.json' } });
    await expectSpans(viz, 21);
    await viz.getByRole('button', { name: 'Mapping' }).click();
    const panel = viz.locator('aside[aria-label="Mapping"]');
    const fallback = panel.getByRole('textbox', { name: 'Mapping attributes' });
    await expect(fallback).toBeHidden();

    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('denied')) } }));
    await panel.getByRole('button', { name: 'Copy as attributes' }).click();
    await expect(fallback).toBeVisible();
    await expect(fallback).toHaveValue(/trace-id-field="trace\.id"/);
    await expect(panel.locator('[role="status"]')).toContainText('Select the text below');

    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }));
    await panel.getByRole('button', { name: 'Copy as attributes' }).click();
    await expect(fallback).toBeVisible();
  });
});
