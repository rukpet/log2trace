import { expect, test, type Locator } from './support/harness.ts';
import { expectSpans } from './support/mapping.ts';

/** The four fields the page sets in `config`, with the rest left to the element's attributes. */
const FOUR = { traceIdField: 'trace.id', serviceNameField: 'service.name', spanNameField: 'operation', timestampField: 'ts' };
/** The other roles, as the element's attributes set them. */
const REST = { 'span-group-fields': 'service.name,operation', 'parent-span-lookup-fields': 'caller', 'status-code-field': 'code' };
const ALL_SEVEN = { ...FOUR, spanGroupFields: ['service.name', 'operation'], parentSpanLookupFields: ['caller'], statusCodeField: 'code' };
const SERVER = 2;

const mappingOf = (viz: Locator): Promise<{ config: { spanKindRules?: unknown[] }; choices: Record<string, { source: string }> } | null> =>
  viz.evaluate((el) => (el as HTMLElement & { mapping: never }).mapping);

async function fintechLogs(viz: Locator): Promise<unknown[]> {
  return viz.evaluate(async () => (await fetch('/fixtures/fintech-logs.json')).json() as Promise<unknown[]>);
}

/** How many spans have this kind (2 is Server). */
function kindCount(viz: Locator, kind: number): Promise<number> {
  return viz.evaluate((el, wanted) => {
    const { table } = (el as HTMLElement & { store: { state: { data: { index: { table: { kind: Uint8Array; length: number } } } } } }).store.state.data.index;
    let count = 0;
    for (let i = 0; i < table.length; i++) if (table.kind[i] === wanted) count++;
    return count;
  }, kind);
}

test.describe('Automatic mapping: the element\'s own settings count with a config given in code', () => {
  test('logData with a complete config and auto-mapping keeps the attributes of the element', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'auto-mapping': '', ...REST } });
    const logs = await fintechLogs(viz);
    await viz.evaluate((el, input) => { (el as HTMLElement & { logData: unknown }).logData = input; }, { logs, config: FOUR });
    await expectSpans(viz, 21); // hierarchical, as with the attributes alone; not 61 flat root spans
    expect(await mappingOf(viz)).toBeNull();
  });

  test('without auto-mapping a complete config in code is the whole mapping, as on main', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', ...REST } });
    const logs = await fintechLogs(viz);
    await viz.evaluate((el, input) => { (el as HTMLElement & { logData: unknown }).logData = input; }, { logs, config: FOUR });
    await expectSpans(viz, 61);
  });

  test('loadAndTransform with a complete config and auto-mapping keeps the span-kind rules of the element', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({
      attrs: { height: '480', 'auto-mapping': '' },
      children: [{ tag: 'span-kind-rule', attrs: { 'match-field': 'component', 'match-value': 'http-server', kind: 'Server' } }],
    });
    await viz.evaluate((el, config) => (el as HTMLElement & { loadAndTransform(url: string, config: unknown): Promise<void> }).loadAndTransform('/fixtures/fintech-logs.json', config), ALL_SEVEN);
    await expectSpans(viz, 21);
    expect(await kindCount(viz, SERVER), 'the rule of the <span-kind-rule> child applies').toBeGreaterThan(0);
  });

  test('without auto-mapping loadAndTransform uses its config as given, without the span-kind rules of the element', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({
      attrs: { height: '480' },
      children: [{ tag: 'span-kind-rule', attrs: { 'match-field': 'component', 'match-value': 'http-server', kind: 'Server' } }],
    });
    await viz.evaluate((el, config) => (el as HTMLElement & { loadAndTransform(url: string, config: unknown): Promise<void> }).loadAndTransform('/fixtures/fintech-logs.json', config), ALL_SEVEN);
    await expectSpans(viz, 21);
    expect(await kindCount(viz, SERVER)).toBe(0);
  });
});

test.describe('Automatic mapping: auto-mapping and mapping-advisor set through the config property', () => {
  test('a config that sets auto-mapping already on by attribute and a new advisor asks the advisor', async ({ page, harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json', 'auto-mapping': '' } });
    await expectSpans(viz, 21);
    expect((await mappingOf(viz))?.config.spanKindRules).toBeUndefined();

    const asked: string[] = [];
    page.on('request', (request) => { if (request.url().includes('/fixtures/mapping-advice')) asked.push(request.url()); });
    await viz.evaluate((el) => { (el as HTMLElement & { config: unknown }).config = { autoMapping: true, mappingAdvisor: '/fixtures/mapping-advice' }; });
    await expect.poll(async () => (await mappingOf(viz))?.config.spanKindRules?.length).toBe(7);
    expect(asked).toHaveLength(1);
  });

  test('a config that repeats the auto-mapping already in effect does not start over', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json', 'auto-mapping': '', 'mapping-advisor': '/fixtures/mapping-advice' } });
    await expect.poll(async () => (await mappingOf(viz))?.config.spanKindRules?.length).toBe(7);
    const before = await mappingOf(viz);

    // nothing changes in effect: the model's mapping stays, and the page hears nothing new
    await viz.evaluate((el) => {
      (window as unknown as { applied: number }).applied = 0;
      el.addEventListener('mapping-applied', () => { (window as unknown as { applied: number }).applied++; });
      (el as HTMLElement & { config: unknown }).config = { autoMapping: true, mappingAdvisor: '/fixtures/mapping-advice' };
    });
    await viz.page().waitForTimeout(150);
    expect(await mappingOf(viz)).toEqual(before);
    expect(await viz.page().evaluate(() => (window as unknown as { applied: number }).applied)).toBe(0);
  });

  test('removing mapping-advisor brings back the heuristic mapping and tells the page', async ({ harness }) => {
    await harness.openBlank();
    const viz = await harness.mount({ attrs: { height: '480', 'data-url': '/fixtures/fintech-logs.json', 'auto-mapping': '', 'mapping-advisor': '/fixtures/mapping-advice' } });
    await expect.poll(async () => (await mappingOf(viz))?.config.spanKindRules?.length).toBe(7);
    expect(await kindCount(viz, SERVER)).toBeGreaterThan(0);
    await viz.evaluate((el) => {
      (window as unknown as { sources: string[] }).sources = [];
      el.addEventListener('mapping-applied', (event) => { (window as unknown as { sources: string[] }).sources.push((event as CustomEvent<{ source: string }>).detail.source); });
      el.removeAttribute('mapping-advisor');
    });

    expect((await mappingOf(viz))?.config.spanKindRules).toBeUndefined();
    expect(Object.values((await mappingOf(viz))?.choices ?? {}).some((choice) => choice.source === 'model')).toBe(false);
    expect(await viz.page().evaluate(() => (window as unknown as { sources: string[] }).sources)).toEqual(['heuristic']);
    await expectSpans(viz, 21);
    expect(await kindCount(viz, SERVER), 'the trace is built without the model\'s span kinds').toBe(0);
  });
});
