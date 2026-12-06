import { expect, test, type Locator, type Page } from './support/harness.ts';
import { FINTECH_ATTRS, expectSpans, spanCount } from './support/mapping.ts';

/** The mapping code is a file of its own next to the element (`log2trace-mapping.js`, `.min.js`); the glob matches both. */
const CHUNK = '**/log2trace-mapping*.js';
const isChunk = (url: string): boolean => /\/log2trace-mapping(?:\.min)?\.js$/.test(new URL(url).pathname);

/** The URLs of the mapping chunk the page asks for. */
function watchChunkRequests(page: Page): string[] {
  const urls: string[] = [];
  page.on('request', (request) => {
    if (isChunk(request.url())) urls.push(request.url());
  });
  return urls;
}

/** Holds back the chunk until `release()`, so a test can look at the element while it loads. */
async function holdChunk(page: Page): Promise<{ release: () => void }> {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(CHUNK, async (route) => {
    await held;
    await route.continue();
  });
  return { release };
}

const statusOf = (viz: Locator): Locator => viz.locator('[role="status"]:not([aria-live])');

async function fintechLogs(viz: Locator): Promise<unknown[]> {
  return viz.evaluate(async () => (await fetch('/fixtures/fintech-logs.json')).json() as Promise<unknown[]>);
}

async function setLogData(viz: Locator, logs: unknown[]): Promise<void> {
  await viz.evaluate((el, input) => { (el as HTMLElement & { logData: unknown }).logData = { logs: input }; }, logs);
}

test.describe('The mapping code loads only when it is needed', () => {
  for (const bundle of ['dev', 'min'] as const) {
    test(`${bundle} bundle: pages without auto-mapping and with a complete mapping never request the chunk`, async ({ page, harness }) => {
      const requests = watchChunkRequests(page);

      // declarative page: data-url logs with a complete mapping
      const declarative = await harness.openDeclarative({ bundle });
      await expect.poll(() => spanCount(declarative)).toBeGreaterThan(0);

      // programmatic: trace data, then logs with a complete config in code, then logs with the mapping as attributes
      await harness.openBlank({ bundle });
      const viz = await harness.mount({ attrs: { height: '480', ...FINTECH_ATTRS } });
      const logs = await fintechLogs(viz);
      await viz.evaluate(async (el) => {
        const trace = await (await fetch('/fixtures/trace.json')).json() as unknown;
        (el as HTMLElement & { traceData: unknown }).traceData = trace;
      });
      await expect.poll(() => spanCount(viz)).toBeGreaterThan(0);
      await setLogData(viz, logs);
      await expectSpans(viz, 21);
      await viz.evaluate((el, input) => {
        (el as HTMLElement & { logData: unknown }).logData = { logs: input, config: { traceIdField: 'trace.id', serviceNameField: 'service.name', spanNameField: 'operation', timestampField: 'ts' } };
      }, logs);
      await expect.poll(() => spanCount(viz)).toBeGreaterThan(0);

      expect(requests, 'the mapping chunk was not requested').toEqual([]);
    });
  }

  test('auto-mapping loads the chunk once and shows the loading state until it is there', async ({ page, harness }) => {
    const requests = watchChunkRequests(page);
    const gate = await holdChunk(page);
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'auto-mapping': '' } });
    await setLogData(viz, await fintechLogs(viz));

    await expect(statusOf(viz)).toContainText('Loading trace data');
    expect(await viz.evaluate((el) => (el as HTMLElement & { store: { state: { data: { phase: string } } } }).store.state.data.phase)).toBe('loading');
    expect(await spanCount(viz)).toBe(0);

    gate.release();
    await expectSpans(viz, 21);
    await expect(statusOf(viz)).toBeHidden();
    await expect(viz.getByRole('button', { name: 'Mapping' })).toBeVisible();
    expect(requests, 'one request for the preload and the load together').toHaveLength(1);

    // with the code loaded, the next logs are indexed in the same call, as without auto-mapping
    const synchronous = await viz.evaluate((el, input) => {
      const element = el as HTMLElement & { logData: unknown; store: { state: { data: { index: { size: number } } } } };
      element.logData = { logs: input };
      return element.store.state.data.index.size;
    }, (await fintechLogs(viz)).slice(0, 12));
    expect(synchronous).toBeGreaterThan(0);
    expect(synchronous).toBeLessThan(21);
    expect(requests).toHaveLength(1);
  });

  test('a data-url with auto-mapping waits for the chunk too, and a declared auto-mapping starts loading it at once', async ({ page, harness }) => {
    const requests = watchChunkRequests(page);
    const gate = await holdChunk(page);
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'auto-mapping': '', 'data-url': '/fixtures/fintech-logs.json' } });

    await expect.poll(() => requests.length, { message: 'the preload does not wait for the data' }).toBe(1);
    await expect(statusOf(viz)).toContainText('Loading trace data');
    gate.release();
    await expectSpans(viz, 21);
    expect(requests).toHaveLength(1);
  });

  test('a load that starts while the chunk is on its way wins over the one that waited for it', async ({ page, harness }) => {
    const gate = await holdChunk(page);
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'auto-mapping': '' } });
    await setLogData(viz, await fintechLogs(viz));
    await expect(statusOf(viz)).toContainText('Loading trace data');

    const chunkLoaded = page.waitForResponse((response) => isChunk(response.url()));
    await viz.evaluate(async (el) => {
      const trace = await (await fetch('/fixtures/trace.json')).json() as unknown;
      (el as HTMLElement & { traceData: unknown }).traceData = trace;
    });
    const traceSpans = await spanCount(viz);
    expect(traceSpans).toBeGreaterThan(0);
    gate.release();
    await chunkLoaded;
    await viz.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));

    expect(await spanCount(viz), 'the logs that waited did not replace the newer trace').toBe(traceSpans);
    expect(await viz.evaluate((el) => (el as HTMLElement & { mapping: unknown }).mapping)).toBeNull();
    await expect(viz.getByRole('button', { name: 'Mapping' })).toHaveCount(0);
  });

  test('a chunk that fails to load shows an error, not an unhandled rejection, and the next load tries again', async ({ page, harness }) => {
    harness.allowConsoleErrors(); // the browser logs the failed request
    let failing = true;
    await page.route(CHUNK, async (route) => {
      if (failing) await route.abort();
      else await route.continue();
    });
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'auto-mapping': '' } });
    const logs = await fintechLogs(viz);
    await setLogData(viz, logs);

    await expect(statusOf(viz)).toContainText('Could not load the log mapping code');
    expect(await viz.evaluate((el) => (el as HTMLElement & { store: { state: { data: { phase: string } } } }).store.state.data.phase)).toBe('error');

    failing = false;
    await setLogData(viz, logs);
    await expectSpans(viz, 21);
    await expect(statusOf(viz)).toBeHidden();
  });

  test('without auto-mapping, a mapping file that fails still lists the attributes, and setting them loads the logs', async ({ page, harness }) => {
    harness.allowConsoleErrors(); // the browser logs the failed request
    await page.route(CHUNK, (route) => route.abort());
    await harness.openBlank();
    const viz = await harness.mount({ id: 'slow', attrs: { height: '480' } });
    await setLogData(viz, await fintechLogs(viz));
    await expect(statusOf(viz)).toContainText('trace-id-field');

    await viz.evaluate((el, attrs) => { for (const [n, v] of Object.entries(attrs)) el.setAttribute(n, v); }, FINTECH_ATTRS);
    await expectSpans(viz, 21);
  });

  test('logs without a mapping and without auto-mapping load the chunk for the suggested attributes', async ({ page, harness }) => {
    const requests = watchChunkRequests(page);
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json' } });

    await expect(statusOf(viz)).toContainText('plain logs without a complete mapping');
    for (const [name, value] of Object.entries(FINTECH_ATTRS)) await expect(statusOf(viz)).toContainText(`${name}="${value}"`);
    expect(requests).toHaveLength(1);
  });
});
