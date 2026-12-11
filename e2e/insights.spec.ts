import { afterPaint, expect, test, type Locator, type Page } from './support/harness.ts';
import { VIEW_ROOT, moveAway, readView, type ViewReading } from './support/insights-views.ts';
import {
  INCIDENT_RULE_IDS,
  SIX_VIEWS,
  aiSection,
  card,
  cardTitle,
  detailAside,
  eventsOf,
  findingsSection,
  insightsButton,
  insightsOf,
  insightsPanel,
  manyFailuresTrace,
  mountIncident,
  openInsights,
  recordEvents,
  selectionOf,
  sixViewCarriers,
} from './support/insights.ts';

test.describe('Insights: rule findings without a model', () => {
  test('the button counts the findings, the panel lists them with the worst first, and the AI section only says how to set a model', async ({ harness }) => {
    const viz = await mountIncident(harness);

    const button = insightsButton(viz);
    await expect(button).toHaveText('Insights · 3');
    await expect(button).toHaveAttribute('data-severity', 'error');
    await expect(button).toHaveAttribute('aria-expanded', 'true');

    const panel = insightsPanel(viz);
    await expect(panel).toBeVisible();
    const ids = await panel.locator('section[data-section="findings"] li[data-insight-id]').evaluateAll((items) => items.map((item) => item.getAttribute('data-insight-id')));
    expect(ids).toEqual([...INCIDENT_RULE_IDS]);
    await expect(card(viz, 'error:inc-00')).toHaveAttribute('data-severity', 'error');
    await expect(card(viz, 'critical-path')).not.toHaveAttribute('data-ai', 'true');
    expect((await insightsOf(viz)).map((insight) => insight.id)).toEqual([...INCIDENT_RULE_IDS]);

    // the line about the trace, and no "No problems found": the trace has problems
    await expect(findingsSection(viz).locator('[data-summary]')).toHaveText('2.84s · 19 spans · 13 errors');
    await expect(findingsSection(viz).locator('[data-clean]')).toHaveCount(0);

    // no model: the hint and no way to ask one
    const ai = aiSection(viz);
    await expect(ai).toHaveAttribute('data-phase', 'none');
    await expect(ai).toContainText('insights-advisor');
    await expect(ai.locator('[data-action="analyze"]')).toHaveCount(0);
    await expect(ai.locator('button')).toHaveCount(0);
  });

  test('the panel starts closed, the button toggles it; the findings stay', async ({ harness }) => {
    const viz = await mountIncident(harness, { closed: true });
    const button = insightsButton(viz);
    await expect(insightsPanel(viz)).toHaveCount(1);
    await expect(insightsPanel(viz)).toBeHidden();
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(button).toHaveText('Insights · 3');

    await button.click();
    await expect(insightsPanel(viz)).toBeVisible();
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await expect(cardTitle(viz, 'error:inc-00')).toBeFocused(); // opening it by the button puts the keyboard in it

    await button.click();
    await expect(insightsPanel(viz)).toBeHidden();
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(button).toHaveText('Insights · 3');
  });

  test('a clean trace says so', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({
      attrs: { height: '480', insights: '' },
      traceData: {
        resourceSpans: [{
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'solo' } }] },
          scopeSpans: [{ scope: { name: 'e2e' }, spans: [{
            traceId: 't', spanId: 'a', name: 'ok', kind: 1, attributes: [], status: { code: 1 },
            startTimeUnixNano: '1768471200000000000', endTimeUnixNano: '1768471200050000000',
          }] }],
        }],
      },
    });
    await expect(findingsSection(viz).locator('[data-clean]')).toHaveText('No problems found');
    await expect(findingsSection(viz).locator('[data-summary]')).toHaveText('50.00ms · 1 span');
  });
});

/** Open a view's tab and wait until the view has painted something. */
async function openTab(viz: Locator, page: Page, tab: string, type: string): Promise<void> {
  await viz.locator('[part="tabs"] [role="tab"]', { hasText: tab }).first().click();
  // visible: the waterfall paints bars too, and is in the DOM from the start
  await viz.locator(`${VIEW_ROOT[type]}:visible`).first().waitFor();
  await afterPaint(page);
}

test.describe('Insights: choosing a card', () => {
  for (const { type, tab } of SIX_VIEWS) {
    test(`a card selects its spans and the ${type} view shows them, and brings them back on screen each time it is chosen`, async ({ page, harness }) => {
      await harness.openBlank();
      const viz = await mountIncident(harness, { attrs: { height: '300' }, children: sixViewCarriers() });
      await insightsButton(viz).waitFor({ state: 'visible' });
      await recordEvents(page, ['insight-selected']);
      await openTab(viz, page, tab, type);

      const retry = (await insightsOf(viz)).find((insight) => insight.id === 'retry:inc-att-1-c');
      if (retry === undefined || retry.primary === null) throw new Error('the incident trace has no retry finding');
      expect(retry.spans.length).toBe(3);
      const primary = retry.primary;
      const chosen = [primary, ...retry.spans.filter((span) => span !== primary)];
      const reading = (): Promise<ViewReading> => readView(viz, type, primary);

      // the views that paint the main span by its id can be moved away before the card is chosen at all
      if (type === 'waterfall' || type === 'lanes') {
        await moveAway(page, viz, type);
        await expect.poll(async () => (await reading()).primaryInClip, { message: 'the main span is out of sight before the card is chosen' }).toBe(false);
      }

      await cardTitle(viz, 'retry:inc-att-1-c').click();
      // the selection is the finding's spans, its main one first
      await expect.poll(() => selectionOf(viz)).toEqual(chosen);
      await expect(cardTitle(viz, 'retry:inc-att-1-c')).toHaveAttribute('aria-current', 'true');
      await expect(cardTitle(viz, 'error:inc-00')).not.toHaveAttribute('aria-current', 'true');
      await expect(detailAside(viz)).toBeVisible();
      await expect.poll(async () => (await reading()).primaryInClip, { message: 'the view brings the main span on screen' }).toBe(true);
      expect((await reading()).marked, 'the view paints the selection').toBeGreaterThan(0);
      expect(await eventsOf(page, 'insight-selected')).toEqual([{ id: 'retry:inc-att-1-c', spans: chosen, primary }]);

      // someone else selects another span, and the card is no longer the current one; choosing it again selects its spans again
      await viz.evaluate((el) => (el as HTMLElement & { selectSpan(id: string): void }).selectSpan('inc-03'));
      await expect.poll(() => selectionOf(viz)).toEqual(['inc-03']);
      await expect(cardTitle(viz, 'retry:inc-att-1-c')).not.toHaveAttribute('aria-current', 'true');
      await cardTitle(viz, 'retry:inc-att-1-c').click();
      await expect.poll(() => selectionOf(viz)).toEqual(chosen);
      await expect(cardTitle(viz, 'retry:inc-att-1-c')).toHaveAttribute('aria-current', 'true');
      expect(await eventsOf(page, 'insight-selected')).toHaveLength(2);

      // and again with the view moved away: the card is chosen again, the event says so, and the span is brought back
      // (the flame can only be moved away by focusing another box, which selects it: there this repeats the step above with the view focused elsewhere)
      await moveAway(page, viz, type);
      await expect.poll(async () => (await reading()).primaryInClip, { message: 'the view was moved away from the main span' }).toBe(false);
      await cardTitle(viz, 'retry:inc-att-1-c').click();
      await expect.poll(async () => (await reading()).primaryInClip, { message: 'choosing the same card again brings the main span back' }).toBe(true);
      expect(await eventsOf(page, 'insight-selected')).toHaveLength(3);
      expect((await selectionOf(viz))[0]).toBe(primary);
    });
  }
});

/**
 * How many things a view paints as selected for a finding of `spans` spans, where a test can count them, and whether that count tells
 * the finding's spans apart from its main span alone (the views that paint one thing per span).
 */
const MARKED_FOR_FINDING: Readonly<Record<string, { readonly count: ((spans: number) => number) | null; readonly perSpan: boolean }>> = {
  waterfall: { count: (spans) => spans, perSpan: true }, // one row per span
  lanes: { count: null, perSpan: false }, // the bars carry no mark a test can read
  flame: { count: () => 1, perSpan: false }, // the three attempts are siblings of one operation: one box
  service: { count: () => 1, perSpan: false }, // all of them are spans of one service: one node
  sequence: { count: (spans) => 2 * spans, perSpan: true }, // a call and a return row per span
  stats: { count: () => 1, perSpan: false }, // one row for the group of the operation
};

test.describe('Insights: what a view paints for a card', () => {
  for (const { type, tab } of SIX_VIEWS) {
    const marks = MARKED_FOR_FINDING[type];
    const what = marks.perSpan ? 'every span of the finding as selected, not only the main one' : 'what stands for the finding as selected';
    test(`the ${type} view paints ${what}`, async ({ page, harness }) => {
      const viz = await mountIncident(harness, { children: sixViewCarriers() });
      await openTab(viz, page, tab, type);
      const retry = (await insightsOf(viz)).find((insight) => insight.id === 'retry:inc-att-1-c');
      if (retry === undefined || retry.primary === null) throw new Error('the incident trace has no retry finding');
      await cardTitle(viz, 'retry:inc-att-1-c').click();
      const expected = marks.count?.(retry.spans.length) ?? null;
      const primary = retry.primary;
      const read = async (): Promise<number> => (await readView(viz, type, primary)).marked;
      if (expected === null) await expect.poll(read).toBeGreaterThan(0);
      else await expect.poll(read).toBe(expected);
      if (marks.perSpan) {
        // the main span alone paints fewer: the count above is the finding's, not the main span's
        await viz.evaluate((el, id) => (el as HTMLElement & { selectSpan(id: string): void }).selectSpan(id), primary);
        await expect.poll(read).toBe((expected ?? 0) / retry.spans.length);
      }
    });
  }
});

test.describe('Insights: what a choice does besides selecting', () => {
  test('a collapsed branch opens to show the chosen span', async ({ harness }) => {
    const viz = await mountIncident(harness);
    const rows = viz.locator('[role="tree"][aria-label="Spans"]').getByRole('treeitem');
    await viz.evaluate((el) => (el as HTMLElement & { collapseAll(): void }).collapseAll());
    await expect(rows).toHaveCount(1);

    await cardTitle(viz, 'retry:inc-att-1-c').click();
    const retry = (await insightsOf(viz)).find((insight) => insight.id === 'retry:inc-att-1-c');
    const primary = retry?.primary as string;
    await expect(rows.and(viz.locator(`[data-span-id="${primary}"]`))).toHaveAttribute('aria-selected', 'true');
    expect(await rows.count()).toBeGreaterThan(3);
  });

  test('Zoom sets the time window to the range of the finding, and choosing the card does not', async ({ page, harness }) => {
    const viz = await mountIncident(harness);
    await recordEvents(page, ['insight-selected']);
    const windowOf = (): Promise<{ t0: number; t1: number } | null> =>
      viz.evaluate((el) => (el as HTMLElement & { store: { state: { window: { t0: number; t1: number } | null } } }).store.state.window);
    const readout = viz.locator('[role="toolbar"][aria-label="Trace view controls"] span[aria-live="off"]');
    const retry = (await insightsOf(viz)).find((insight) => insight.id === 'retry:inc-att-1-c');
    if (retry?.window === undefined) throw new Error('the retry finding has no time range');

    expect(await windowOf()).toBeNull();
    await cardTitle(viz, 'retry:inc-att-1-c').click();
    expect(await windowOf()).toBeNull();

    await card(viz, 'retry:inc-att-1-c').locator('[data-action="zoom"]').click();
    expect(await windowOf()).toEqual(retry.window);
    await expect(readout).not.toHaveText('100%');
    expect(await eventsOf(page, 'insight-selected')).toHaveLength(1); // Zoom is a button of its own: it did not choose the card a second time
  });

  test('the keyboard reaches a card with Tab, Enter chooses it, and Escape in the panel puts the focus back in the view', async ({ page, harness }) => {
    const viz = await mountIncident(harness, { closed: true });
    await recordEvents(page, ['insight-selected']);

    await insightsButton(viz).click(); // opens, and the focus goes to the first card
    await expect(cardTitle(viz, 'error:inc-00')).toBeFocused();

    const target = cardTitle(viz, 'retry:inc-att-1-c');
    for (let presses = 0; presses < 12 && !(await target.evaluate((el) => el === (el.getRootNode() as ShadowRoot).activeElement)); presses++) await page.keyboard.press('Tab');
    await expect(target).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(target).toHaveAttribute('aria-current', 'true');
    expect(await eventsOf(page, 'insight-selected')).toEqual([expect.objectContaining({ id: 'retry:inc-att-1-c' })]);
    expect((await selectionOf(viz)).length).toBeGreaterThan(1);
    await expect(target).toBeFocused(); // choosing a card keeps the keyboard where it was

    await page.keyboard.press('Escape');
    const focusInPanel = await viz.evaluate((el) => {
      const active = el.shadowRoot?.activeElement ?? null;
      return active !== null && el.shadowRoot?.querySelector('[part="insights-panel"]')?.contains(active) === true;
    });
    expect(focusInPanel).toBe(false);
    await expect(viz.locator('[part="plot"]')).toBeFocused();
  });
});

test.describe('Insights: many findings', () => {
  test('a trace with more than 20 findings shows 20 cards and "Show N more", which adds more', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '620', insights: '' }, traceData: manyFailuresTrace(60) });
    const cards = viz.locator('section[data-section="findings"] li[data-insight-id]');
    const more = viz.locator('section[data-section="findings"] [data-action="more"]');
    await expect(insightsButton(viz)).toBeVisible();
    await openInsights(viz);

    const total = await viz.evaluate((el) => (el as HTMLElement & { insights: unknown[] }).insights.length);
    expect(total).toBeGreaterThan(20);
    await expect(insightsButton(viz)).toHaveText(`Insights · ${total}`);
    await expect(cards).toHaveCount(20);
    await expect(more).toBeVisible();
    await expect(more).toContainText(`${Math.min(total - 20, 50)} more`);

    await more.click();
    await expect(cards).toHaveCount(Math.min(total, 70));
    if (total <= 70) await expect(more).toHaveCount(0);
    else await expect(more).toBeVisible();
    // the keyboard goes on from the first new card
    await expect(cards.nth(20).locator('[data-action="focus"]')).toBeFocused();
  });

  test('an analysis that finishes while the keyboard is on "Show N more" leaves the focus there', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '620', insights: '' }, traceData: manyFailuresTrace(60) });
    const more = viz.locator('section[data-section="findings"] [data-action="more"]');
    await openInsights(viz);
    await expect(more).toBeVisible();
    // a model that answers when the test says so
    await viz.evaluate((el) => {
      const kept = window as unknown as { __answer: () => void };
      (el as HTMLElement & { analyzeCallback: unknown }).analyzeCallback = (): Promise<unknown> =>
        new Promise((resolve) => { kept.__answer = () => resolve({ summary: 'Many calls failed.', findings: [] }); });
    });
    await viz.locator('section[data-section="ai"] [data-action="analyze"]').click();
    await expect(viz.locator('section[data-section="ai"]')).toHaveAttribute('data-phase', 'running');
    await more.focus();
    await viz.evaluate(() => (window as unknown as { __answer: () => void }).__answer());
    await expect(viz.locator('section[data-section="ai"]')).not.toHaveAttribute('data-phase', 'running');
    await expect(more).toBeFocused();
  });
});
