import { clickCenter, expect, test, waterfallRows, type Locator } from './support/harness.ts';
import { FINTECH_ATTRS, expectSpans } from './support/mapping.ts';

test.describe('Automatic mapping', () => {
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
