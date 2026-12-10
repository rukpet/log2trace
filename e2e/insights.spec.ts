import { expect, test, type Locator, type Page } from './support/harness.ts';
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

  test('the button toggles the panel; the findings stay', async ({ harness }) => {
    const viz = await mountIncident(harness);
    const button = insightsButton(viz);
    await expect(insightsPanel(viz)).toBeVisible();

    await button.click();
    await expect(insightsPanel(viz)).toBeHidden();
    await expect(button).toHaveAttribute('aria-expanded', 'false');
    await expect(button).toHaveText('Insights · 3');

    await button.click();
    await expect(insightsPanel(viz)).toBeVisible();
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await expect(cardTitle(viz, 'error:inc-00')).toBeFocused(); // opening it by the button puts the keyboard in it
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

/** What a view paints for the selected spans: how many things in it look selected, and whether the primary one is on screen. */
async function selectedInView(viz: Locator, type: string, primary: string): Promise<{ marked: number; primaryShown: boolean }> {
  switch (type) {
    case 'waterfall': {
      const row = viz.locator(`[role="tree"][aria-label="Spans"] [role="treeitem"][data-span-id="${primary}"]`);
      return { marked: await viz.locator('[role="tree"][aria-label="Spans"] [role="treeitem"][aria-selected="true"]').count(), primaryShown: await row.isVisible() };
    }
    case 'lanes': {
      // the bars carry no mark a test can read: the primary's bar is painted, and the plot is wide enough to hold every selected one
      const shown = (await viz.locator(`[data-part="bar"][data-span-id="${primary}"]:visible`).count()) > 0;
      return { marked: shown ? 1 : 0, primaryShown: shown };
    }
    case 'flame':
      return {
        marked: await viz.locator('[part="flame"] div').evaluateAll((boxes) => boxes.filter((box) => {
          const style = getComputedStyle(box);
          return style.outlineStyle === 'solid' && style.outlineWidth === '2px';
        }).length),
        primaryShown: true,
      };
    case 'service':
      return {
        marked: await viz.locator('[part="service"] [data-service-name]').evaluateAll((nodes) => nodes.filter((node) => getComputedStyle(node).boxShadow.includes('0px 0px 0px 2px')).length),
        primaryShown: true,
      };
    case 'sequence':
      return { marked: await viz.locator('[role="treegrid"][aria-label="Sequence diagram"] [role="row"][aria-selected="true"]').count(), primaryShown: true };
    default:
      return { marked: await viz.locator('[role="treegrid"][aria-label="Trace statistics"] [role="row"][aria-selected="true"]').count(), primaryShown: true };
  }
}

async function openTab(viz: Locator, page: Page, tab: string): Promise<void> {
  await viz.locator('[part="tabs"] [role="tab"]', { hasText: tab }).first().click();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

test.describe('Insights: choosing a card', () => {
  for (const { type, tab } of SIX_VIEWS) {
    test(`a card selects its spans and the ${type} view shows them; the same card again works again`, async ({ page, harness }) => {
      const viz = await mountIncident(harness, { children: sixViewCarriers() });
      await recordEvents(page, ['insight-selected']);
      await openTab(viz, page, tab);

      const retry = (await insightsOf(viz)).find((insight) => insight.id === 'retry:inc-att-1-c');
      if (retry === undefined) throw new Error('the incident trace has no retry finding');
      expect(retry.spans.length).toBeGreaterThan(1);

      await cardTitle(viz, 'retry:inc-att-1-c').click();
      // the selection is the finding's spans, its main one first
      await expect.poll(() => selectionOf(viz)).toEqual([retry.primary, ...retry.spans.filter((span) => span !== retry.primary)]);
      await expect(cardTitle(viz, 'retry:inc-att-1-c')).toHaveAttribute('aria-current', 'true');
      await expect(cardTitle(viz, 'error:inc-00')).not.toHaveAttribute('aria-current', 'true');
      await expect(detailAside(viz)).toBeVisible();
      await expect.poll(async () => (await selectedInView(viz, type, retry.primary as string)).marked).toBeGreaterThan(0);
      expect((await selectedInView(viz, type, retry.primary as string)).primaryShown).toBe(true);
      expect(await eventsOf(page, 'insight-selected')).toEqual([{ id: 'retry:inc-att-1-c', spans: await selectionOf(viz), primary: retry.primary }]);

      // someone else selects another span, and the card is no longer the current one; choosing it again selects its spans again
      await viz.evaluate((el) => (el as HTMLElement & { selectSpan(id: string): void }).selectSpan('inc-03'));
      await expect.poll(() => selectionOf(viz)).toEqual(['inc-03']);
      await expect(cardTitle(viz, 'retry:inc-att-1-c')).not.toHaveAttribute('aria-current', 'true');
      await cardTitle(viz, 'retry:inc-att-1-c').click();
      await expect.poll(() => selectionOf(viz)).toEqual([retry.primary, ...retry.spans.filter((span) => span !== retry.primary)]);
      await expect(cardTitle(viz, 'retry:inc-att-1-c')).toHaveAttribute('aria-current', 'true');
      expect(await eventsOf(page, 'insight-selected')).toHaveLength(2);

      // and again with nothing in between: the card is chosen again, and the event says so
      await cardTitle(viz, 'retry:inc-att-1-c').click();
      expect(await eventsOf(page, 'insight-selected')).toHaveLength(3);
      expect((await selectionOf(viz))[0]).toBe(retry.primary);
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
    const viz = await mountIncident(harness);
    await recordEvents(page, ['insight-selected']);

    await insightsButton(viz).click(); // closes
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
});
