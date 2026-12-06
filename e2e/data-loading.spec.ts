import { clickCenter, expect, test, waterfallRows, type Locator } from './support/harness.ts';
import { SAMPLE_LOGS, SAMPLE_LOG_CONFIG, SAMPLE_TRACE, SAMPLE_TRACE_ID } from './support/fixtures.ts';

test.describe('Data loading & status states', () => {
  test('shows empty status when mounted without data', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '420' } });

    const status = viz.locator('[role="status"]:not([aria-live])');
    await expect(status).toBeVisible();
    await expect(status).toContainText('No trace data loaded');
  });

  test('loads OTel trace from data-url and emits trace-loaded event', async ({ page, harness }) => {
    await harness.openBlank();

    const loadedDetail = await page.evaluate(async () => {
      const root = document.getElementById('root');
      if (root === null) throw new Error('Missing #root');
      const el = document.createElement('trace-visualizer');
      el.id = 'viz';
      el.setAttribute('height', '480');
      el.setAttribute('data-url', '/fixtures/trace.json');

      const detailPromise = new Promise<unknown>((resolve) => {
        el.addEventListener('trace-loaded', (event) => {
          resolve((event as CustomEvent).detail);
        }, { once: true });
      });
      root.append(el);
      return await detailPromise;
    });

    expect(loadedDetail).toEqual({ spans: 5, roots: 1, traceId: SAMPLE_TRACE_ID });

    const viz = page.locator('trace-visualizer#viz');
    await expect(viz.locator('[role="status"]:not([aria-live])')).toBeHidden();
    await expect(waterfallRows(viz)).toHaveCount(5);
  });

  test('loads and transforms raw logs from data-url with <span-kind-rule> children', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({
      attrs: {
        height: '480',
        'data-url': '/fixtures/logs.json',
        'trace-id-field': 'traceId',
        'span-group-fields': 'service,action',
        'span-name-field': 'action',
        'service-name-field': 'service',
        'timestamp-field': 'timestamp',
        'status-code-field': 'status',
        'parent-span-lookup-fields': 'parentService',
      },
      children: [
        { tag: 'span-kind-rule', attrs: { 'match-field': 'layer', 'match-value': 'api', kind: 'Server' } },
        { tag: 'span-kind-rule', attrs: { 'match-field': 'layer', 'match-value': 'client', kind: 'Client' } },
      ],
    });

    const rows = waterfallRows(viz);
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText('handleCheckout');
    await expect(rows.nth(1)).toContainText('captureFunds');

    // Verify span kind classification from <span-kind-rule> carried into store
    const kinds = await viz.evaluate((el) => {
      const store = (el as HTMLElement & {
        store: { state: { data: { index: { table: { names: string[]; nameId: Uint32Array; kind: Uint8Array; length: number } } } } };
      }).store;
      const { names, nameId, kind, length } = store.state.data.index.table;
      const map: Record<string, number> = {};
      for (let i = 0; i < length; i++) map[names[nameId[i]]] = kind[i];
      return map;
    });
    expect(kinds).toEqual({ handleCheckout: 2, captureFunds: 3 });
  });

  test('supports programmatic traceData, logData, loadTraceData, and loadAndTransform', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480' } });
    const rows = waterfallRows(viz);

    // traceData setter
    await viz.evaluate((el, data) => {
      (el as HTMLElement & { traceData: unknown }).traceData = data;
    }, SAMPLE_TRACE);
    await expect(rows).toHaveCount(5);

    // logData setter
    await viz.evaluate((el, input) => {
      (el as HTMLElement & { logData: unknown }).logData = input;
    }, { logs: SAMPLE_LOGS, config: SAMPLE_LOG_CONFIG });
    await expect(rows).toHaveCount(2);

    // loadTraceData(url)
    await viz.evaluate(async (el) => {
      await (el as HTMLElement & { loadTraceData(url: string): Promise<void> }).loadTraceData('/fixtures/trace.json');
    });
    await expect(rows).toHaveCount(5);

    // loadAndTransform(url, config)
    await viz.evaluate(async (el, cfg) => {
      await (el as HTMLElement & { loadAndTransform(url: string, config: unknown): Promise<void> })
        .loadAndTransform('/fixtures/logs.json', cfg);
    }, SAMPLE_LOG_CONFIG);
    await expect(rows).toHaveCount(2);
  });

  test('shows loading spinner for slow responses and error status for HTTP 500 or malformed JSON', async ({ harness }) => {
    harness.allowConsoleErrors();
    await harness.openBlank();

    const viz = await harness.mount({
      attrs: { height: '420', 'data-url': '/fixtures/slow-trace.json?delay=350' },
    });
    const status = viz.locator('[role="status"]:not([aria-live])');
    await expect(status).toBeVisible();
    await expect(status).toContainText('Loading trace data...');
    await expect(waterfallRows(viz)).toHaveCount(5);
    await expect(status).toBeHidden();

    // HTTP 500 error state
    await viz.evaluate(async (el) => {
      await (el as HTMLElement & { loadTraceData(url: string): Promise<void> }).loadTraceData('/fixtures/error');
    });
    await expect(status).toBeVisible();
    await expect(status).toContainText('Error:');

    // Malformed JSON error state
    await viz.evaluate(async (el) => {
      await (el as HTMLElement & { loadTraceData(url: string): Promise<void> }).loadTraceData('/fixtures/bad-json');
    });
    await expect(status).toBeVisible();
    await expect(status).toContainText('Error:');
  });

  test('handles external filters: required status, auto-fetch="false", fetchCallback, and query-param data-url', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({
      attrs: { height: '480', 'auto-fetch': 'false' },
      children: [
        {
          tag: 'trace-filter',
          attrs: {
            field: 'service',
            label: 'Service',
            type: 'text',
            source: 'external',
            required: '',
            debounce: '10',
          },
        },
      ],
    });

    const status = viz.locator('[role="status"]:not([aria-live])');
    await expect(status).toBeVisible();
    await expect(status).toContainText('Fill in required fields to load traces');

    // Attach fetchCallback that records (url, params) and returns SAMPLE_TRACE
    await viz.evaluate((el, trace) => {
      const host = el as HTMLElement & {
        fetchCallback: ((url: string | undefined, params: Record<string, string | string[]>) => Promise<unknown>) | null;
      };
      const calls: Array<Record<string, string | string[]>> = [];
      (window as unknown as Record<string, unknown>).__fetchCalls = calls;
      host.fetchCallback = async (_url, params) => {
        calls.push(params);
        return trace;
      };
    }, SAMPLE_TRACE);

    const filterChangedPromise = viz.evaluate(
      (el) =>
        new Promise<unknown>((resolve) => {
          el.addEventListener('filter-changed', (e) => resolve((e as CustomEvent).detail), { once: true });
        }),
    );

    const input = viz.locator('[data-filter-field="service"][data-filter-source="external"]');
    await input.fill('order-service');

    // Wait for debounce to fire filter-changed; with auto-fetch="false", fetchCallback must still not run
    const filterDetail = await filterChangedPromise;
    expect(filterDetail).toMatchObject({ field: 'service', source: 'external', value: 'order-service' });
    const beforeClick = await page.evaluate(() => (window as unknown as { __fetchCalls: unknown[] }).__fetchCalls.length);
    expect(beforeClick).toBe(0);

    await viz.locator('[data-filter-action="search"]').click();
    await expect(waterfallRows(viz)).toHaveCount(5);
    const recordedCalls = await page.evaluate(() => (window as unknown as { __fetchCalls: Array<Record<string, string>> }).__fetchCalls);
    expect(recordedCalls).toEqual([{ service: 'order-service' }]);

    // Clearing fetchCallback and providing data-url fetches via query parameters
    await viz.evaluate((el) => {
      const host = el as HTMLElement & { fetchCallback: null };
      host.fetchCallback = null;
      host.setAttribute('data-url', '/fixtures/search');
    });
    await viz.locator('[data-filter-action="search"]').click();
    await expect(waterfallRows(viz)).toHaveCount(2);
    await expect(waterfallRows(viz).nth(0)).toContainText('createOrder');
  });
});

/** How many spans the element holds (the waterfall draws only the rows that fit). */
function spanCount(viz: Locator): Promise<number> {
  return viz.evaluate((el) => (el as HTMLElement & { store: { state: { data: { index: { size: number } } } } }).store.state.data.index.size);
}

async function expectSpans(viz: Locator, count: number): Promise<void> {
  await expect.poll(() => spanCount(viz)).toBe(count);
}

/** The complete mapping of the fintech demo logs, written out as attributes. */
const FINTECH_ATTRS = {
  'trace-id-field': 'trace.id',
  'span-group-fields': 'service.name,operation',
  'span-name-field': 'operation',
  'service-name-field': 'service.name',
  'timestamp-field': 'ts',
  'parent-span-lookup-fields': 'caller',
  'status-code-field': 'code',
};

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

  /** Mount a fintech element with `mapping-advisor`, recording every `mapping-applied` detail on `window`. */
  async function mountWithAdvisor(page: import('@playwright/test').Page, advisor: string): Promise<Locator> {
    await page.evaluate((url) => {
      const root = document.getElementById('root');
      if (root === null) throw new Error('Missing #root');
      const seen: unknown[] = [];
      (window as unknown as { __applied: unknown[] }).__applied = seen;
      document.addEventListener('mapping-applied', (event) => seen.push((event as CustomEvent).detail));
      const advised: unknown[] = [];
      (window as unknown as { __advised: unknown[] }).__advised = advised;
      document.addEventListener('mapping-advised', (event) => advised.push((event as CustomEvent).detail));
      const el = document.createElement('trace-visualizer');
      el.id = 'viz';
      el.setAttribute('height', '520');
      el.setAttribute('auto-mapping', '');
      el.setAttribute('mapping-advisor', url);
      el.setAttribute('data-url', '/fixtures/fintech-logs.json');
      root.replaceChildren(el);
    }, advisor);
    return page.locator('trace-visualizer#viz');
  }

  const applied = (page: import('@playwright/test').Page): Promise<Array<{ source: string; config: { spanKindRules?: unknown[] }; warnings: string[] }>> =>
    page.evaluate(() => (window as unknown as { __applied: never[] }).__applied);
  const advised = (page: import('@playwright/test').Page): Promise<Array<{ changed: boolean; source: string; error?: string }>> =>
    page.evaluate(() => (window as unknown as { __advised: never[] }).__advised);

  test('mapping-advisor re-applies the mapping with source model and emits mapping-applied a second time', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await mountWithAdvisor(page, '/fixtures/mapping-advice');
    await expectSpans(viz, 21);
    await expect.poll(async () => (await applied(page)).length).toBe(2);

    const [first, second] = await applied(page);
    expect(first.source).toBe('heuristic');
    expect(first.config.spanKindRules).toBeUndefined();
    expect(second.source).toBe('model');
    expect(second.config.spanKindRules).toHaveLength(7);
    await expectSpans(viz, 21);
    // mapping-advised reports the answer once
    expect(await advised(page)).toEqual([expect.objectContaining({ changed: true, source: 'model' })]);
    expect((await advised(page))[0].error).toBeUndefined();

    const mapping = await viz.evaluate((el) => (el as HTMLElement & { mapping: { choices: { traceIdField: { source: string } } } }).mapping);
    expect(mapping.choices.traceIdField.source).toBe('model');

    // the panel shows the model as the source, its rules, and the markup to copy carries them
    await viz.getByRole('button', { name: /^Mapping/ }).click();
    const panel = viz.locator('aside[aria-label="Mapping"]');
    await expect(panel).toContainText('suggested by a model');
    await expect(panel).toContainText('Span kinds');
    await expect(panel).toContainText('component = kafka-producer');

    // what went out: the prompt, the schema and the profile; real categorical values, no free text
    const sent = await (await page.request.get(`${harness.baseUrl}/fixtures/mapping-advice-last`)).json() as { prompt: string; schema: object; profile: { fields: unknown[] } };
    expect(Object.keys(sent).sort()).toEqual(['profile', 'prompt', 'schema']);
    expect(sent.prompt).toContain('grpc-server');
    expect(sent.prompt).not.toContain('Received capture request');
    expect(sent.profile.fields.length).toBeGreaterThan(5);
  });

  test('mapping-advisor without auto-mapping does nothing', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'mapping-advisor': '/fixtures/mapping-advice', 'data-url': '/fixtures/fintech-logs.json' } });
    await expect(viz.locator('[role="status"]:not([aria-live])')).toContainText('auto-mapping');
    await page.waitForTimeout(200);
    const sent = await (await page.request.get(`${harness.baseUrl}/fixtures/mapping-advice-last`)).json() as unknown;
    expect(sent).toBeNull();
  });

  test('a failing mapping-advisor keeps the heuristic mapping and shows a warning', async ({ page, harness }) => {
    harness.allowConsoleErrors(); // the browser logs the 502
    await harness.openBlank();
    const viz = await mountWithAdvisor(page, '/fixtures/mapping-advice-fail');
    await expectSpans(viz, 21);
    const button = viz.getByRole('button', { name: /^Mapping/ });
    await expect(button).toHaveAttribute('aria-label', 'Mapping, has warnings or low-confidence fields');

    const events = await applied(page);
    expect(events).toHaveLength(1);
    expect(events[0].source).toBe('heuristic');

    await button.click();
    const panel = viz.locator('aside[aria-label="Mapping"]');
    await expect(panel).toContainText('the advisor answered 502: claude exited with an error');
    await expect(panel).toContainText('inferred');
    await expect(panel).not.toContainText('suggested by a model');
    expect((await applied(page))).toHaveLength(1);
    // the failed answer is still reported, with why it was not used
    const [outcome] = await advised(page);
    expect(outcome).toMatchObject({ changed: false, source: 'heuristic' });
    expect(outcome.error).toContain('502');
  });

  test('a failed load drops the previous mapping: no button, no panel, no mapping next to the error', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'auto-mapping': '', 'data-url': '/fixtures/fintech-logs.json' } });
    await expectSpans(viz, 21);
    const button = viz.getByRole('button', { name: 'Mapping' });
    await button.click();
    const panel = viz.locator('aside[aria-label="Mapping"]');
    await expect(panel).toBeVisible();

    harness.allowConsoleErrors(); // the browser logs the 500
    await viz.evaluate((el) => (el as HTMLElement & { loadTraceData(url: string): Promise<void> }).loadTraceData('/fixtures/error'));
    await expect(viz.getByText(/^Error: /)).toBeVisible();
    await expect(button).toBeHidden();
    await expect(panel).toBeHidden();
    expect(await viz.evaluate((el) => (el as HTMLElement & { mapping: unknown }).mapping)).toBeNull();
  });

  /** The details panel text, and the Kind row of it. */
  const details = (viz: Locator): Locator => viz.locator('aside[aria-label="Span details"]');

  test('Span details follow a refined mapping: the kind rules of the advisor reach the open details', async ({ page, harness }) => {
    await harness.openBlank();
    // which spans get a kind from the recorded answer (the fast endpoint), and what it is called
    const first = await mountWithAdvisor(page, '/fixtures/mapping-advice');
    await expect.poll(async () => (await applied(page)).length).toBe(2);
    const target = await first.evaluate((el) => {
      const { index } = (el as HTMLElement & { store: { state: { data: { index: { table: { kind: Uint8Array; length: number; ids: string[] } } } } } }).store.state.data;
      const row = Array.from({ length: index.table.length }, (_, i) => i).find((i) => index.table.kind[i] !== 0);
      return row === undefined ? null : { id: index.table.ids[row], kind: index.table.kind[row] };
    });
    if (target === null) throw new Error('The recorded answer gives no span a kind');
    const label = ['', 'Internal', 'Server', 'Client', 'Producer', 'Consumer'][target.kind];

    // the same logs with the slow endpoint: select the span while the answer is on its way
    const viz = await mountWithAdvisor(page, '/fixtures/mapping-advice-slow?delay=900');
    await expectSpans(viz, 21);
    await viz.evaluate((el, id) => (el as HTMLElement & { selectSpan(id: string): void }).selectSpan(id), target.id);
    await expect(details(viz)).toBeVisible();
    await expect(details(viz)).not.toContainText(label);

    // the answer arrives and the bars take the kind: so do the details, without selecting again
    await expect.poll(async () => (await advised(page)).length).toBe(1);
    await expect(details(viz)).toContainText(label);
    expect(await viz.evaluate((el) => (el as HTMLElement & { selection: string[] }).selection)).toEqual([target.id]);
  });

  test('choosing the selected span again brings back its details: a click, Enter on the plot, and selectSpan', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '520', 'auto-mapping': '', 'data-url': '/fixtures/fintech-logs.json' } });
    await expectSpans(viz, 21);
    const button = viz.getByRole('button', { name: 'Mapping' });
    const panel = viz.locator('aside[aria-label="Mapping"]');
    await clickCenter(page, waterfallRows(viz).first());
    await expect(details(viz)).toBeVisible();

    // a click on the same span
    await button.click();
    await expect(panel).toBeVisible();
    await clickCenter(page, waterfallRows(viz).first());
    await expect(details(viz)).toBeVisible();
    await expect(panel).toBeHidden();
    await expect(button).toHaveAttribute('aria-expanded', 'false');

    // Enter on the focused plot
    await button.click();
    await expect(panel).toBeVisible();
    await viz.evaluate((el) => (el as HTMLElement & { internals: { plot: HTMLElement } }).internals.plot.focus());
    await page.keyboard.press('Enter');
    await expect(details(viz)).toBeVisible();
    await expect(panel).toBeHidden();

    // selectSpan with the id that is selected already
    await button.click();
    await expect(panel).toBeVisible();
    await viz.evaluate((el) => {
      const host = el as HTMLElement & { selection: string[]; selectSpan(id: string): void };
      host.selectSpan(host.selection[0]);
    });
    await expect(details(viz)).toBeVisible();
    await expect(panel).toBeHidden();
  });

  test('removing the element cancels the question to the advisor and ignores its answer', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await mountWithAdvisor(page, '/fixtures/mapping-advice-slow?delay=2500');
    await expectSpans(viz, 21);
    const aborted = async (): Promise<number> => (await (await page.request.get(`${harness.baseUrl}/fixtures/mapping-advice-slow-aborted`)).json()) as number;
    expect(await aborted()).toBe(0);
    await viz.evaluate((el) => el.remove());
    await expect.poll(aborted).toBe(1);
    expect(await advised(page)).toEqual([]);
  });

  test('logs that failed for want of a mapping load again once auto-mapping or a mapping attribute is set', async ({ page, harness }) => {
    await harness.openBlank();
    const requests: string[] = [];
    page.on('request', (request) => { if (request.url().includes('/fixtures/fintech-logs.json')) requests.push(request.url()); });
    const viz = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json' } });
    const status = viz.locator('[role="status"]:not([aria-live])');
    await expect(status).toContainText('auto-mapping');
    expect(requests).toHaveLength(1);

    // an attribute that has nothing to do with the mapping loads nothing
    await viz.evaluate((el) => el.setAttribute('span-height', '30'));
    await page.waitForTimeout(100);
    expect(requests).toHaveLength(1);

    // the one the message offered: the same URL is loaded again, and inferred
    await viz.evaluate((el) => el.setAttribute('auto-mapping', ''));
    await expectSpans(viz, 21);
    expect(requests).toHaveLength(2);
    await expect(status).toBeHidden();

    // with data on screen, changing a mapping field does not fetch again
    await viz.evaluate((el) => el.setAttribute('service-name-field', 'component'));
    await page.waitForTimeout(100);
    expect(requests).toHaveLength(2);

    // the other way out of the message: the whole mapping as attributes
    const pinned = await harness.mount({ id: 'pinned', attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json' } });
    await expect(pinned.locator('[role="status"]:not([aria-live])')).toContainText('plain logs without a complete mapping');
    const before = requests.length;
    await pinned.evaluate((el, attrs) => { for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value); }, FINTECH_ATTRS);
    await expectSpans(pinned, 21);
    expect(requests).toHaveLength(before + 1);
  });

  test('with span kind rules, Copy as attributes gives a whole element that can be pasted as it is', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await mountWithAdvisor(page, '/fixtures/mapping-advice');
    await expect.poll(async () => (await applied(page)).length).toBe(2);
    await viz.getByRole('button', { name: /^Mapping/ }).click();
    const panel = viz.locator('aside[aria-label="Mapping"]');

    // clipboard missing: the element is shown to select, named for what it is
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }));
    await panel.getByRole('button', { name: 'Copy as attributes' }).click();
    const fallback = panel.getByRole('textbox', { name: 'Mapping element' });
    await expect(fallback).toBeVisible();
    const shown = await fallback.inputValue();
    expect(shown).toMatch(/^<trace-visualizer\n {2}trace-id-field="trace\.id"/);
    expect(shown).toMatch(/<span-kind-rule match-field="component" match-value="http-server" kind="Server"><\/span-kind-rule>\n/);
    expect(shown.endsWith('</trace-visualizer>')).toBe(true);

    // clipboard working: the same text is copied, and pasting it into a page gives the same kinds
    await page.evaluate(() => {
      const copied: string[] = [];
      (window as unknown as { __copied: string[] }).__copied = copied;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
    });
    await panel.getByRole('button', { name: 'Copy as attributes' }).click();
    await expect(panel.locator('[role="status"]')).toHaveText('Copied');
    const [text] = await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);
    expect(text).toBe(shown);

    const kinds = (el: HTMLElement): number[] => Array.from((el as HTMLElement & { store: { state: { data: { index: { table: { kind: Uint8Array } } } } } }).store.state.data.index.table.kind);
    const expected = await viz.evaluate(kinds);
    await page.evaluate((markup) => {
      const root = document.getElementById('root');
      if (root === null) throw new Error('Missing #root');
      // as a page author would paste it: markup in, parsed by the browser
      const pasted = markup.replace('<trace-visualizer', '<trace-visualizer id="pasted" height="480" data-url="/fixtures/fintech-logs.json"');
      root.replaceChildren(new DOMParser().parseFromString(pasted, 'text/html').body.firstElementChild ?? '');
    }, text);
    const pasted = page.locator('trace-visualizer#pasted');
    await expectSpans(pasted, 21);
    expect(await pasted.evaluate(kinds)).toEqual(expected);
    expect(expected.some((kind) => kind !== 0)).toBe(true);
  });
});
