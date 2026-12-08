import type { Page } from '@playwright/test';
import { expect, test, waterfallRows, type Locator } from './support/harness.ts';
import { FINTECH_ATTRS, expectSpans, spanCount } from './support/mapping.ts';

/** The status line of the element (not the live region), which is hidden while a trace is shown. */
const statusOf = (viz: Locator): Locator => viz.locator('[role="status"]:not([aria-live])');
const mappingOf = (viz: Locator): Promise<{ choices: { traceIdField: { source: string } }; config: { spanKindRules?: unknown[] } } | null> =>
  viz.evaluate((el) => (el as HTMLElement & { mapping: never }).mapping);

const FOUR = ['trace-id-field', 'service-name-field', 'span-name-field', 'timestamp-field'] as const;

async function fintechLogs(viz: Locator): Promise<unknown[]> {
  return viz.evaluate(async () => (await fetch('/fixtures/fintech-logs.json')).json() as Promise<unknown[]>);
}

test.describe('Automatic mapping: attributes that change after the load', () => {
  test('auto-mapping with the four required fields still infers the other roles and shows the Mapping button', async ({ harness }) => {
    await harness.openBlank();
    const fields = Object.fromEntries(FOUR.map((name) => [name, FINTECH_ATTRS[name]]));
    const viz = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json', 'auto-mapping': '', ...fields } });
    await expectSpans(viz, 21);
    await expect(viz.getByRole('button', { name: 'Mapping' })).toBeVisible();
    const mapping = await viz.evaluate((el) => (el as HTMLElement & { mapping: { config: { parentSpanLookupFields?: string[]; statusCodeField?: string } } }).mapping);
    expect(mapping.config.parentSpanLookupFields).toEqual(['caller']);
    expect(mapping.config.statusCodeField).toBe('code');

    // as without auto-mapping, the four fields are the whole mapping: flat spans and no button
    const plain = await harness.mount({ id: 'plain', attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json', ...fields } });
    await expectSpans(plain, 61);
    await expect(plain.getByRole('button', { name: 'Mapping' })).toHaveCount(0);
  });

  test('removing auto-mapping after an inferred load clears the mapping and the Mapping button', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json', 'auto-mapping': '' } });
    await expectSpans(viz, 21);
    const button = viz.getByRole('button', { name: 'Mapping' });
    await expect(button).toBeVisible();

    await viz.evaluate((el) => el.removeAttribute('auto-mapping'));
    expect(await mappingOf(viz)).toBeNull();
    await expect(button).toBeHidden();
  });

  test('setting mapping-advisor after an auto-mapping load asks the advisor about the logs on screen', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json', 'auto-mapping': '' } });
    await expectSpans(viz, 21);
    expect((await mappingOf(viz))?.config.spanKindRules).toBeUndefined();

    const requests: string[] = [];
    page.on('request', (request) => { if (request.url().includes('/fixtures/fintech-logs.json')) requests.push(request.url()); });
    await viz.evaluate((el) => el.setAttribute('mapping-advisor', '/fixtures/mapping-advice'));
    await expect.poll(async () => (await mappingOf(viz))?.config.spanKindRules?.length).toBe(7);
    expect(requests, 'the logs are not fetched again').toHaveLength(0);
    await expectSpans(viz, 21);
  });

  test('logData that failed for want of a mapping loads again when auto-mapping is set', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480' } });
    const logs = await fintechLogs(viz);
    await viz.evaluate((el, input) => { (el as HTMLElement & { logData: unknown }).logData = { logs: input }; }, logs);
    await expect(statusOf(viz)).toContainText('auto-mapping');

    await viz.evaluate((el) => el.setAttribute('auto-mapping', ''));
    await expectSpans(viz, 21);
    await expect(statusOf(viz)).toBeHidden();
  });

  test('the attributes the message lists can arrive in separate ticks: the later ones count too', async ({ page, harness }) => {
    await harness.openBlank();
    const pinned = await harness.mount({ id: 'pinned', attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json', ...FINTECH_ATTRS } });
    await expectSpans(pinned, 21);
    await expect(waterfallRows(pinned).first()).toBeVisible();
    const expected = await waterfallRows(pinned).allTextContents();

    const viz = await harness.mount({ id: 'slow', attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json' } });
    await expect(statusOf(viz)).toContainText('plain logs without a complete mapping');
    await setOneByOne(page, FINTECH_ATTRS);
    await expectSpans(viz, 21);
    await expect(waterfallRows(viz).first()).toBeVisible();
    await expect.poll(() => waterfallRows(viz).allTextContents()).toEqual(expected);
    expect(await spanCount(viz)).toBe(21);
  });

  test('once every role is set, later mapping changes after a recovered error do not fetch again', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ id: 'slow', attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json' } });
    await expect(statusOf(viz)).toContainText('plain logs without a complete mapping');
    const fetches: string[] = [];
    page.on('request', (request) => { if (request.url().includes('/fixtures/fintech-logs.json')) fetches.push(request.url()); });
    await viz.evaluate((el, attrs) => { for (const [n, v] of Object.entries(attrs)) el.setAttribute(n, v); }, FINTECH_ATTRS);
    await expectSpans(viz, 21);
    expect(fetches, 'attributes set together cost one fetch').toHaveLength(1);

    await viz.evaluate((el) => el.setAttribute('status-code-field', 'ts'));
    await page.waitForTimeout(100);
    expect(fetches, 'the mapping is complete: an ordinary change, as on main').toHaveLength(1);
  });

  test('a new advisor set together with new logs is asked about the new logs only', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json', 'auto-mapping': '' } });
    await expectSpans(viz, 21);
    const logs = await fintechLogs(viz);
    const asked: string[] = [];
    page.on('request', (request) => { if (request.url().includes('/fixtures/mapping-advice')) asked.push(request.url()); });

    await viz.evaluate((el, input) => {
      el.setAttribute('mapping-advisor', '/fixtures/mapping-advice');
      (el as HTMLElement & { logData: unknown }).logData = { logs: input };
    }, logs);
    await expect.poll(async () => (await mappingOf(viz))?.config.spanKindRules?.length).toBe(7);
    expect(asked, 'no question about the logs being replaced').toHaveLength(1);
  });
});

/** Set the attributes of `#slow` one per task, with a pause that lets each reload finish. */
async function setOneByOne(page: Page, attrs: Record<string, string>): Promise<void> {
  for (const [name, value] of Object.entries(attrs)) {
    await page.evaluate(([n, v]) => document.getElementById('slow')?.setAttribute(n, v), [name, value]);
    await page.waitForTimeout(60);
  }
}
