import fs from 'node:fs';
import { afterPaint, clickCenter, expect, test, waterfallRows } from './support/harness.ts';
import { SAMPLE_TRACE } from './support/fixtures.ts';

/** The guide's worker-pool dataset: 138 spans, an 8-slot `image-worker` pool, ghost peers `s3.eu-west-1.amazonaws.com` and `postgresql:jobs`. */
const WORKER_POOL_TRACE: unknown = JSON.parse(
  fs.readFileSync(new URL('../demo/site/data/worker-pool-trace.json', import.meta.url), 'utf8'),
);

/** Id of the earliest `process image` span, the first bar of the top level of `image-worker`. */
function firstTaskSpanId(): string {
  const data = WORKER_POOL_TRACE as {
    resourceSpans: { scopeSpans: { spans: { name: string; spanId: string; startTimeUnixNano: string }[] }[] }[];
  };
  const tasks = data.resourceSpans
    .flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans))
    .filter((span) => span.name === 'process image')
    .sort((a, b) => Number(BigInt(a.startTimeUnixNano) - BigInt(b.startTimeUnixNano)));
  return tasks[0].spanId;
}

test.describe('DOM & SVG views and real input gestures', () => {
  test('waterfall (DOM): tree hierarchy, collapse/expand, time window, wheel zoom, and drag pan', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({
      attrs: { height: '520', 'wheel-zoom': '' },
      traceData: SAMPLE_TRACE,
    });

    const rows = waterfallRows(viz);
    const toolbar = viz.locator('[role="toolbar"][aria-label="Trace view controls"]');
    const zoomReadout = toolbar.locator('span[aria-live="off"]');

    // Initial expanded tree renders all 5 spans with expected hierarchy ARIA attributes
    await expect(rows).toHaveCount(5);
    await expect(rows.nth(0)).toHaveAttribute('aria-level', '1');
    await expect(rows.nth(0)).toHaveAttribute('aria-expanded', 'true');
    await expect(rows.nth(2)).toHaveAttribute('aria-level', '2');
    await expect(rows.nth(2)).toHaveAttribute('aria-expanded', 'true');
    await expect(rows.nth(3)).toHaveAttribute('aria-level', '3');

    // Click chevron on createOrder row to collapse its 2 children (SELECT inventory, chargeCard)
    await clickCenter(page, viz.locator('[data-span-id="span-order"] [data-part="chevron"]'));
    await expect(rows).toHaveCount(3);
    await expect(viz.locator('[data-span-id="span-order"]')).toHaveAttribute('aria-expanded', 'false');

    // Programmatic expandAll / collapseAll
    await viz.evaluate((el) => {
      (el as HTMLElement & { expandAll(): void }).expandAll();
    });
    await expect(rows).toHaveCount(5);

    await viz.evaluate((el) => {
      (el as HTMLElement & { collapseAll(): void }).collapseAll();
    });
    await expect(rows).toHaveCount(1);

    await viz.evaluate((el) => {
      (el as HTMLElement & { expandAll(): void }).expandAll();
    });
    await expect(rows).toHaveCount(5);

    // Programmatic setTimeWindow narrows the timeline zoom level
    await expect(zoomReadout).toHaveText('100%');
    await viz.evaluate((el) => {
      (el as HTMLElement & { setTimeWindow(w: { t0: number; t1: number } | null): void })
        .setTimeWindow({ t0: 50, t1: 150 });
    });
    await expect(zoomReadout).toHaveText('200%');

    await viz.evaluate((el) => {
      (el as HTMLElement & { setTimeWindow(w: { t0: number; t1: number } | null): void })
        .setTimeWindow({ t0: 0, t1: 200 });
    });
    await expect(zoomReadout).toHaveText('100%');

    // Real mouse wheel zooms when wheel-zoom attribute is enabled
    const plotBox = await viz.locator('[part="plot"]').boundingBox();
    expect(plotBox).not.toBeNull();
    if (plotBox) {
      const targetX = plotBox.x + plotBox.width * 0.7;
      const targetY = plotBox.y + 80;
      await page.mouse.move(targetX, targetY);
      await page.mouse.wheel(0, -180);
      await expect(zoomReadout).not.toHaveText('100%');

      // Real pointer drag pans the zoomed timeline and shifts rendered span bars horizontally
      const authBar = viz.locator('[data-span-id="span-auth"] [data-part="bar"]');
      const barBeforeDrag = await authBar.boundingBox();
      await page.mouse.move(targetX, targetY);
      await page.mouse.down();
      await page.mouse.move(targetX - 120, targetY, { steps: 6 });
      await page.mouse.up();

      await expect.poll(async () => (await authBar.boundingBox())?.x ?? 0).not.toBe(barBeforeDrag?.x ?? 0);
    }
  });

  test('flame view: call-stack geometry, click selection, double-click/Escape focus, and arrow navigation', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({
      attrs: { height: '520', view: 'flame' },
      children: [{ tag: 'trace-view', attrs: { type: 'flame' } }],
      traceData: SAMPLE_TRACE,
    });

    const flame = viz.locator('[part="flame"][aria-label="Flame graph"]');
    const toolbar = viz.locator('[role="toolbar"][aria-label="Trace view controls"]');
    const readout = toolbar.locator('span[aria-live="off"]');
    await expect(flame).toBeVisible();

    const rootBox = flame.getByText('GET /orders', { exact: true });
    const orderBox = flame.getByText('createOrder', { exact: true });
    const payBox = flame.getByText('chargeCard', { exact: true });

    await expect(rootBox).toBeVisible();
    await expect(orderBox).toBeVisible();
    await expect(payBox).toBeVisible();

    // Vertical call-stack geometry: parent row sits strictly above child row, which sits above grandchild
    const [rRect, oRect, pRect] = await Promise.all([
      rootBox.boundingBox(),
      orderBox.boundingBox(),
      payBox.boundingBox(),
    ]);
    expect(rRect && oRect && pRect).toBeTruthy();
    if (rRect && oRect && pRect) {
      expect(rRect.y).toBeLessThan(oRect.y);
      expect(oRect.y).toBeLessThan(pRect.y);
      expect(rRect.width).toBeGreaterThan(oRect.width);
    }

    // Click selects span and opens detail panel
    await orderBox.click();
    await expect(viz.locator('aside[aria-label="Span details"]')).toContainText('createOrder');

    // Focus selected box with keyboard 'f', then unfocus with Escape
    await flame.focus();
    await page.keyboard.press('f');
    await expect(readout).toHaveText('createOrder');

    const focusedOrderRect = await orderBox.boundingBox();
    expect(focusedOrderRect?.width ?? 0).toBeGreaterThan((oRect?.width ?? 0) + 10);

    await page.keyboard.press('Escape');
    await expect(readout).toHaveText('Whole trace');

    // ArrowUp moves selection from createOrder back to parent GET /orders
    await page.keyboard.press('ArrowUp');
    await expect(viz.locator('aside[aria-label="Span details"]')).toContainText('GET /orders');
  });

  test('service graph view: nodes, inferred peer, SVG edges, selection, and 2D pan/zoom', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({
      attrs: { height: '520', view: 'service' },
      children: [{ tag: 'trace-view', attrs: { type: 'service' } }],
      traceData: SAMPLE_TRACE,
    });

    const serviceView = viz.locator('[part="service"][aria-label="Service dependency graph"]');
    const toolbar = viz.locator('[role="toolbar"][aria-label="Trace view controls"]');
    const zoomReadout = toolbar.locator('span[aria-live="off"]');
    await expect(serviceView).toBeVisible();

    // Renders all 4 instrumented services plus the inferred inventory-db peer node
    const nodes = serviceView.locator('[data-service-name]');
    await expect(nodes).toHaveCount(5);
    await expect(serviceView.locator('[data-service-name="api-gateway"]')).toBeVisible();
    await expect(serviceView.locator('[data-service-name="auth-service"]')).toBeVisible();
    await expect(serviceView.locator('[data-service-name="order-service"]')).toBeVisible();
    await expect(serviceView.locator('[data-service-name="payment-service"]')).toBeVisible();
    await expect(serviceView.locator('[data-service-name="inventory-db"]')).toBeVisible();

    // Directed SVG edges connect caller -> callee
    const edges = serviceView.locator('svg g[data-edge-id]');
    await expect(edges).toHaveCount(4);

    // Click a service node selects its spans and opens details
    await serviceView.locator('[data-service-name="payment-service"]').click();
    await expect(viz.locator('aside[aria-label="Span details"]')).toContainText('chargeCard');

    // Click an edge label selects spans for that call edge
    const edgeLabel = serviceView.locator('div[data-edge-id]').first();
    await edgeLabel.click();
    await expect(viz.locator('aside[aria-label="Span details"]')).toBeVisible();

    // Wheel zoom changes the 2D camera scale readout
    const initialScale = await zoomReadout.textContent();
    const viewBox = await serviceView.boundingBox();
    expect(viewBox).not.toBeNull();
    if (viewBox) {
      await page.mouse.move(viewBox.x + viewBox.width / 2, viewBox.y + viewBox.height / 2);
      await page.mouse.wheel(0, -240);
      await expect(zoomReadout).not.toHaveText(initialScale ?? '');

      // Drag on background pans the world container position
      const gateway = serviceView.locator('[data-service-name="api-gateway"]');
      const beforePan = await gateway.boundingBox();
      await page.mouse.move(viewBox.x + 20, viewBox.y + 20);
      await page.mouse.down();
      await page.mouse.move(viewBox.x + 120, viewBox.y + 80, { steps: 5 });
      await page.mouse.up();
      const afterPan = await gateway.boundingBox();
      expect(beforePan && afterPan).toBeTruthy();
      if (beforePan && afterPan) {
        expect(Math.abs(afterPan.x - beforePan.x) + Math.abs(afterPan.y - beforePan.y)).toBeGreaterThan(20);
      }
    }
  });

  test('sequence diagram view: participant columns, causal message rows, click & keyboard selection', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({
      attrs: { height: '520', view: 'sequence' },
      children: [{ tag: 'trace-view', attrs: { type: 'sequence' } }],
      traceData: SAMPLE_TRACE,
    });

    const seq = viz.locator('[role="treegrid"][aria-label="Sequence diagram"]');
    await expect(seq).toBeVisible();

    // Column headers include the "time" corner plus participant lifelines
    const headers = seq.locator('[role="columnheader"]');
    await expect(headers.first()).toHaveText('time');
    await expect(seq.locator('[role="columnheader"]', { hasText: 'api-gateway' })).toBeVisible();
    await expect(seq.locator('[role="columnheader"]', { hasText: 'order-service' })).toBeVisible();
    await expect(seq.locator('[role="columnheader"]', { hasText: 'payment-service' })).toBeVisible();

    // Message rows (exclude header row by matching rows with aria-level)
    const messageRows = seq.locator('[role="row"][aria-level]');
    const rowCount = await messageRows.count();
    expect(rowCount).toBeGreaterThanOrEqual(4);

    // Click first message row's time gutter to select GET /orders (highlights both request & return rows)
    await messageRows.nth(0).locator('[data-part="gutter"]').click();
    await expect(seq.locator('[role="row"][aria-selected="true"]')).toHaveCount(2);
    await expect(viz.locator('aside[aria-label="Span details"]')).toBeVisible();

    const firstActiveId = await seq.getAttribute('aria-activedescendant');
    expect(firstActiveId).toBeTruthy();

    // ArrowDown advances selection to the next step
    await seq.focus();
    await page.keyboard.press('ArrowDown');
    await expect.poll(() => seq.getAttribute('aria-activedescendant')).not.toBe(firstActiveId);
  });

  test('stats view: column sorting, group selection & expansion, flat Spans mode, filter toggle, and keyboard nav', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({
      attrs: { height: '520', view: 'stats' },
      children: [
        { tag: 'trace-filter', attrs: { field: 'hasError', label: 'Errors Only', type: 'checkbox', source: 'local' } },
        { tag: 'trace-view', attrs: { type: 'stats', active: '' } },
        { tag: 'trace-view', attrs: { type: 'waterfall' } },
      ],
      traceData: SAMPLE_TRACE,
    });

    const stats = viz.locator('[role="treegrid"][aria-label="Trace statistics"]');
    const toolbar = viz.locator('[role="toolbar"][aria-label="Trace view controls"]');
    await expect(stats).toBeVisible();

    // Default grouped mode: 5 distinct (service, operation) rows, sorted by Self Time descending
    const rows = stats.locator('[role="row"][data-display-row]');
    await expect(rows).toHaveCount(5);
    const selfHeader = stats.locator('[role="columnheader"][data-sort-col="self"]');
    await expect(selfHeader).toHaveAttribute('aria-sort', 'descending');

    // Click Errors column header -> sorts chargeCard (1 error) to top row
    const errorsHeader = stats.locator('[role="columnheader"][data-sort-col="errors"]');
    await errorsHeader.click();
    await expect(errorsHeader).toHaveAttribute('aria-sort', 'descending');
    await expect(rows.nth(0)).toContainText('chargeCard');

    // Click row 0 -> selects span and opens DetailPanel
    await rows.nth(0).click();
    await expect(rows.nth(0)).toHaveAttribute('aria-selected', 'true');
    await expect(viz.locator('aside[aria-label="Span details"]')).toContainText('chargeCard');

    // Expand group 0 via chevron -> splices member span row below it (5 -> 6 rows)
    await rows.nth(0).locator('[data-part="chevron"]').click();
    await expect(rows.nth(0)).toHaveAttribute('aria-expanded', 'true');
    await expect(rows).toHaveCount(6);
    await expect(rows.nth(1)).toHaveAttribute('aria-level', '2');

    // Keyboard ArrowDown + ArrowLeft navigates back to parent group and collapses it; hidden pooled slot must not remain visible
    await stats.focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect(rows).toHaveCount(5);
    await expect(stats.locator('[role="row"][aria-level]:visible')).toHaveCount(5);

    // Filter Errors Only: Matches only ON shows 1 visible group; toggling Matches only to dim shows all 5
    await viz.locator('[data-filter-field="hasError"][data-filter-type="checkbox"]').check();
    await expect(rows).toHaveCount(1);
    await expect(stats.locator('[role="row"][aria-level]:visible')).toHaveCount(1);
    await toolbar.getByRole('button', { name: 'Matches only' }).click();
    await expect(rows).toHaveCount(5);
    await viz.locator('[data-filter-field="hasError"][data-filter-type="checkbox"]').uncheck();

    // Cycle Group by to flat Spans mode (service-operation -> service -> operation -> kind -> none)
    const groupBtn = toolbar.getByRole('button', { name: 'Group by' });
    for (let i = 0; i < 4; i++) await groupBtn.click();
    await expect(stats.locator('[role="columnheader"]')).toHaveCount(7);
    await expect(stats.locator('[role="columnheader"][data-sort-col="start"]')).toBeVisible();
    await expect(rows).toHaveCount(5);
    // Flat span rows must hide chevrons and excess metric cells (only 7 visible gridcells per row)
    await expect(rows.nth(0).locator('[data-part="chevron"]')).toBeHidden();
    await expect(rows.nth(0).locator('[role="gridcell"]:visible')).toHaveCount(7);
  });

  test('lanes view: lane per service plus ghost peer lane, select, zoom, collapse, pan, track navigation, and tab switch', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({
      attrs: { height: '620', view: 'lanes' },
      children: [
        { tag: 'trace-view', attrs: { type: 'lanes', active: '' } },
        { tag: 'trace-view', attrs: { type: 'waterfall' } },
      ],
      traceData: WORKER_POOL_TRACE,
    });

    const toolbar = viz.locator('[role="toolbar"][aria-label="Trace view controls"]');
    const zoomReadout = toolbar.locator('span[aria-live="off"]');
    const plot = viz.locator('[part="plot"][aria-label="Trace lanes"]');
    const lane = (name: string) => viz.locator(`[data-part="lane"][data-lane="${name}"]`);
    const selection = () => viz.evaluate((el) => (el as HTMLElement & { selection: string[] }).selection);
    const details = viz.locator('aside[aria-label="Span details"]');
    // The bars are pooled elements that a frame repaints, so the x of every painted bar says whether the last camera change has landed
    // (a bar clipped at the plot edge does not move, hence all of them, sorted: slots are reused in any order). Pooled slots that are
    // out of view stay in the DOM, hidden, with the span id they last showed, so only :visible ones count.
    const barXs = () => viz.locator('[data-part="bar"]:visible').evaluateAll(
      (bars) => bars.map((bar) => Math.round(bar.getBoundingClientRect().x)).sort((p, q) => p - q).join(','),
    );

    // One lane per instrumented service, plus italic ghost peer lanes for uninstrumented callees
    for (const service of ['ingest-api', 'job-scheduler', 'image-worker', 'notifier']) {
      await expect(lane(service)).toBeVisible();
      await expect(lane(service).getByText(service, { exact: true })).not.toHaveCSS('font-style', 'italic');
    }
    const peer = 's3.eu-west-1.amazonaws.com';
    await expect(lane(peer)).toBeVisible();
    await expect(lane(peer).getByText(peer, { exact: true })).toHaveCSS('font-style', 'italic');
    await expect(lane('image-worker')).toContainText('peak 8');
    await expect(lane('image-worker')).toHaveAttribute('aria-expanded', 'true');
    await expect(zoomReadout).toHaveText('100%');

    // Visit the waterfall once, so that the shell reveals a span selected while it is away when it is shown again
    await viz.locator('[part="tabs"] [role="tab"]', { hasText: 'Waterfall' }).click();
    await expect(waterfallRows(viz).first()).toBeVisible();
    await viz.locator('[part="tabs"] [role="tab"]', { hasText: 'Lanes' }).click();
    await expect(lane('image-worker')).toBeVisible();
    await afterPaint(page);

    // Click a bar: selects it and opens the detail panel
    const scheduleBar = viz.locator('[data-part="bar"]', { hasText: 'schedule batch' });
    await clickCenter(page, scheduleBar);
    await expect(details).toContainText('schedule batch');
    await expect.poll(selection).toHaveLength(1);
    // The panel narrows the plot, and the bars follow a frame later: measure them only once they have
    await afterPaint(page);
    const barsAtFullView = await barXs();

    // Double-click a bar zooms to it; Home/0 resets
    const taskId = firstTaskSpanId();
    const taskBar = viz.locator(`[data-part="bar"][data-span-id="${taskId}"]`);
    const taskBox = await taskBar.boundingBox();
    expect(taskBox).not.toBeNull();
    if (taskBox) await page.mouse.dblclick(taskBox.x + taskBox.width / 2, taskBox.y + taskBox.height / 2);
    await expect(zoomReadout).not.toHaveText('100%');
    await plot.focus();
    await page.keyboard.press('0');
    await expect(zoomReadout).toHaveText('100%');
    await expect.poll(barXs).toBe(barsAtFullView);

    // Header click collapses a lane into a concurrency summary (an svg path); a second click expands it again
    await clickCenter(page, lane('image-worker').getByText('image-worker', { exact: true }));
    await expect(lane('image-worker')).toHaveAttribute('aria-expanded', 'false');
    // pooled summary slots stay in the DOM when hidden, so only count the visible ones
    const summaryPath = viz.locator('[data-part="summary"][data-summary="collapsed"]:visible svg path');
    await expect(summaryPath.first()).toHaveAttribute('d', /\S/);
    await clickCenter(page, lane('image-worker').getByText('image-worker', { exact: true }));
    await expect(lane('image-worker')).toHaveAttribute('aria-expanded', 'true');
    await expect(summaryPath).toHaveCount(0);

    // Ctrl+wheel zooms at the cursor, a real drag pans the zoomed camera
    const plotBox = await plot.boundingBox();
    expect(plotBox).not.toBeNull();
    if (plotBox) {
      const x = plotBox.x + plotBox.width * 0.4;
      const y = plotBox.y + 40;
      await page.mouse.move(x, y);
      await page.keyboard.down('Control');
      await page.mouse.wheel(0, -300);
      await page.keyboard.up('Control');
      await expect(zoomReadout).not.toHaveText('100%');

      // the readout changes with the camera, the bars a frame later: take the zoomed bars as the baseline of the drag
      await expect.poll(barXs).not.toBe(barsAtFullView);
      await afterPaint(page);
      const barsBeforeDrag = await barXs();
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x - 120, y, { steps: 6 });
      await page.mouse.up();
      await expect.poll(barXs).not.toBe(barsBeforeDrag);
    }
    await plot.focus();
    await page.keyboard.press('0');
    await expect(zoomReadout).toHaveText('100%');
    // click the bar where the reset has put it, not where the zoomed camera had it
    await expect.poll(barXs).toBe(barsAtFullView);

    // ArrowRight selects the next span on the same track (same row, further right)
    await clickCenter(page, taskBar);
    await expect.poll(selection).toEqual([taskId]);
    const before = await taskBar.boundingBox();
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await selection())[0]).not.toBe(taskId);
    const nextId = (await selection())[0];
    // a bar that left the view stays in the DOM, hidden, with its span id: look at the painted one
    const nextBar = viz.locator(`[data-part="bar"][data-span-id="${nextId}"]:visible`);
    await expect(nextBar).toBeVisible();
    const after = await nextBar.boundingBox();
    expect(before && after).toBeTruthy();
    if (before && after) {
      expect(after.y).toBeCloseTo(before.y, 0);
      expect(after.x).toBeGreaterThan(before.x + before.width - 1);
    }

    // Switching tabs keeps the selection, in the waterfall and back in lanes
    await viz.locator('[part="tabs"] [role="tab"]', { hasText: 'Waterfall' }).click();
    await expect(waterfallRows(viz).and(viz.locator(`[data-span-id="${nextId}"]`))).toHaveAttribute('aria-selected', 'true');
    await expect.poll(selection).toEqual([nextId]);
    await viz.locator('[part="tabs"] [role="tab"]', { hasText: 'Lanes' }).click();
    await expect(plot).toBeVisible();
    await expect.poll(selection).toEqual([nextId]);
    await expect(details).toContainText('process image');
  });

  test('service, flame, and stats views support full toolbar, keyboard, double-click, hover, reveal, theme, and empty states', async ({ page, harness }) => {
    await harness.openBlank();

    // 1. Service view: empty state, then full interactions
    const emptyViz = await harness.mount({
      attrs: { height: '420', view: 'service' },
      children: [{ tag: 'trace-view', attrs: { type: 'service' } }],
      traceData: { resourceSpans: [] },
    });
    await expect(emptyViz.locator('[part="service"]')).toContainText('No spans to show.');

    const svcViz = await harness.mount({
      attrs: { height: '520', view: 'service' },
      children: [
        { tag: 'trace-view', attrs: { type: 'service', active: '' } },
        { tag: 'trace-view', attrs: { type: 'flame' } },
        { tag: 'trace-view', attrs: { type: 'stats' } },
      ],
      traceData: SAMPLE_TRACE,
    });
    const serviceView = svcViz.locator('[part="service"][aria-label="Service dependency graph"]');
    const toolbar = svcViz.locator('[role="toolbar"][aria-label="Trace view controls"]');
    const zoomReadout = toolbar.locator('span[aria-live="off"]');
    const tooltip = svcViz.locator('[role="tooltip"]');

    await expect(serviceView.locator('[data-service-name="api-gateway"]')).toBeVisible();
    await afterPaint(page);

    // Toolbar zoom in/out/fit
    const scaleBefore = await zoomReadout.textContent();
    await toolbar.getByRole('button', { name: 'Zoom in' }).click();
    await expect(zoomReadout).not.toHaveText(scaleBefore ?? '');
    await toolbar.getByRole('button', { name: 'Zoom out' }).click();
    await toolbar.getByRole('button', { name: 'Fit graph to view' }).click();

    // Hover node & edge label to trigger tooltips, then leave
    await serviceView.locator('[data-service-name="order-service"]').hover();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('order-service');
    await serviceView.locator('div[data-edge-id]').first().hover();
    await expect(tooltip).toBeVisible();
    await page.mouse.move(1, 1);
    await expect(tooltip).toBeHidden();

    // Click edge, node, double-click node (focusOnNode), double-click background (fitAll), click background (clear selection)
    await serviceView.locator('div[data-edge-id]').first().click();
    await expect(svcViz.locator('aside[aria-label="Span details"]')).toBeVisible();

    const authNode = serviceView.locator('[data-service-name="auth-service"]');
    await authNode.dblclick();
    await authNode.click();
    await expect(svcViz.locator('aside[aria-label="Span details"]')).toContainText('verifyToken');

    const svcBox = await serviceView.boundingBox();
    if (svcBox) {
      await page.mouse.dblclick(svcBox.x + 12, svcBox.y + 12);
      await page.mouse.click(svcBox.x + 12, svcBox.y + 12);
    }
    await expect(svcViz.locator('aside[aria-label="Span details"]')).toBeHidden();

    // Keyboard nav on service graph: Enter without selection, Arrow keys, +, -, 0, Enter, Space, Escape x2
    await serviceView.focus();
    await page.keyboard.press('Enter');
    for (const key of ['ArrowRight', 'ArrowDown', 'ArrowUp', 'ArrowLeft', '+', '-', '0', 'Enter', ' ', 'Escape', 'Escape']) {
      await page.keyboard.press(key);
    }

    // selectSpan (reveal) + refreshTheme (themeChanged) + tab switch state preserve
    await svcViz.evaluate((el) => {
      const api = el as HTMLElement & { selectSpan(id: string): void; refreshTheme(): void };
      api.selectSpan('span-db');
      api.refreshTheme();
    });
    await afterPaint(page);

    // Swap to smaller single-service trace, let rebuildGraph() paint it, then restore full trace
    await svcViz.evaluate((el) => {
      const api = el as HTMLElement & { traceData: unknown };
      api.traceData = {
        resourceSpans: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'solo-svc' } }] },
            scopeSpans: [
              {
                scope: { name: 'e2e' },
                spans: [
                  {
                    traceId: 'trace-solo',
                    spanId: 'solo-root',
                    name: 'SoloOp',
                    kind: 2,
                    startTimeUnixNano: '1768471200000000000',
                    endTimeUnixNano: '1768471200050000000',
                    attributes: [],
                    status: { code: 1 },
                  },
                ],
              },
            ],
          },
        ],
      };
    });
    await expect(serviceView.locator('[data-service-name="solo-svc"]')).toBeVisible();
    await afterPaint(page);
    await svcViz.evaluate((el, full) => {
      (el as HTMLElement & { traceData: unknown }).traceData = full;
    }, SAMPLE_TRACE);
    await expect(serviceView.locator('[data-service-name="api-gateway"]')).toBeVisible();

    // 2. Flame view: toolbar focus/parent/reset, hover, scroll, double-click, reveal, theme
    await svcViz.locator('[part="tabs"] [role="tab"]', { hasText: 'Flame' }).click();
    const flame = svcViz.locator('[part="flame"][aria-label="Flame graph"]');
    await expect(flame).toBeVisible();
    await afterPaint(page);

    const orderBox = flame.getByText('createOrder', { exact: true });
    await orderBox.hover();
    await expect(tooltip).toBeVisible();
    await page.mouse.move(1, 1);
    await expect(tooltip).toBeHidden();

    await orderBox.click();
    await toolbar.getByRole('button', { name: 'Focus on the selected box' }).click();
    await expect(zoomReadout).toHaveText('createOrder');
    await toolbar.getByRole('button', { name: 'Focus on the parent box' }).click();
    await expect(zoomReadout).toHaveText('GET /orders');
    await toolbar.getByRole('button', { name: 'Show the whole trace' }).click();
    await expect(zoomReadout).toHaveText('Whole trace');

    await flame.evaluate((el) => {
      el.scrollTop = 10;
      el.dispatchEvent(new Event('scroll'));
    });
    await svcViz.evaluate((el) => {
      const api = el as HTMLElement & { selectSpan(id: string): void; refreshTheme(): void };
      api.selectSpan('span-pay');
      api.refreshTheme();
    });

    // 3. Stats view: double-click group row, hover tooltip, Expand groups, Reset, reveal, tab switch state preserve
    await svcViz.locator('[part="tabs"] [role="tab"]', { hasText: 'Stats' }).click();
    const stats = svcViz.locator('[role="treegrid"][aria-label="Trace statistics"]');
    await expect(stats).toBeVisible();
    await afterPaint(page);

    const rows = stats.locator('[role="row"][data-display-row]');
    await rows.nth(0).hover();
    await expect(tooltip).toBeVisible();
    await page.mouse.move(1, 1);
    await expect(tooltip).toBeHidden();

    // Double-click group row to expand, then toolbar Expand groups & Reset
    await rows.nth(0).dblclick();
    await toolbar.getByRole('button', { name: 'Expand groups' }).click();
    await toolbar.getByRole('button', { name: 'Reset' }).click();

    await svcViz.evaluate((el) => {
      (el as HTMLElement & { selectSpan(id: string): void }).selectSpan('span-auth');
    });
    await svcViz.locator('[part="tabs"] [role="tab"]', { hasText: 'Service' }).click();
    await expect(serviceView).toBeVisible();
    await svcViz.locator('[part="tabs"] [role="tab"]', { hasText: 'Stats' }).click();
    await expect(stats).toBeVisible();

    // 4. Deep narrow Flame stack + Waterfall interactions (culling, pool recycling, narrow reveal, empty-click, Waterfall optionsChanged)
    const baseNs = 1768471200000000000n;
    const deepSpans = Array.from({ length: 30 }, (_, d) => ({
      traceId: 'trace-deep',
      spanId: `deep-${d}`,
      ...(d > 0 ? { parentSpanId: `deep-${d - 1}` } : {}),
      name: `Level${d}`,
      kind: 1,
      startTimeUnixNano: String(baseNs + BigInt(d) * 1_000n),
      endTimeUnixNano: String(baseNs + (d === 29 ? BigInt(d) * 1_000n + 10n : 10_000_000_000n - BigInt(d) * 1_000n)),
      attributes: [],
      status: { code: 1 },
    }));
    const deepViz = await harness.mount({
      attrs: { height: '240', view: 'flame' },
      children: [
        { tag: 'trace-view', attrs: { type: 'flame', active: '' } },
        { tag: 'trace-view', attrs: { type: 'waterfall' } },
      ],
      traceData: {
        resourceSpans: [
          {
            resource: { attributes: [{ key: 'service.name', value: { stringValue: 'deep-svc' } }] },
            scopeSpans: [{ scope: { name: 'e2e' }, spans: deepSpans }],
          },
        ],
      },
    });
    const deepFlame = deepViz.locator('[part="flame"][aria-label="Flame graph"]');
    await expect(deepFlame.getByText('Level0', { exact: true })).toBeVisible();
    await afterPaint(page);

    // Scroll deep stack down and back up to cull offscreen boxes and reuse pooled DOM nodes
    await deepFlame.evaluate((el) => {
      el.scrollTop = 450;
      el.dispatchEvent(new Event('scroll'));
    });
    await afterPaint(page);
    await deepFlame.evaluate((el) => {
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
    });
    await afterPaint(page);

    // Reveal the ultra-narrow bottom leaf span (triggers auto-focus in showBox), click empty stage, then key nav
    await deepViz.evaluate((el) => {
      (el as HTMLElement & { selectSpan(id: string): void }).selectSpan('deep-29');
    });
    await afterPaint(page);
    const flameBox = await deepFlame.boundingBox();
    if (flameBox) {
      await page.mouse.click(flameBox.x + flameBox.width - 10, flameBox.y + flameBox.height - 10);
    }
    await deepFlame.focus();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('f');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');

    // Switch to Waterfall: test doubleClick via coordinates (overlay scroller), reveal, Escape, and optionsChanged
    await deepViz.locator('[part="tabs"] [role="tab"]', { hasText: 'Waterfall' }).click();
    await expect(waterfallRows(deepViz).first()).toBeVisible();
    const wfRowBox = await waterfallRows(deepViz).first().boundingBox();
    if (wfRowBox) {
      await page.mouse.dblclick(wfRowBox.x + wfRowBox.width / 2, wfRowBox.y + wfRowBox.height / 2);
    }
    await deepViz.locator('[part="plot"]').focus();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await deepViz.evaluate((el) => {
      const api = el as HTMLElement & { selectSpan(id: string): void };
      api.selectSpan('deep-2');
      const wfCarrier = el.querySelector('trace-view[type="waterfall"]');
      wfCarrier?.setAttribute('span-height', '28');
    });
    await afterPaint(page);
  });
});
