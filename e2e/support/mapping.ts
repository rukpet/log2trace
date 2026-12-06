import { expect, type Locator } from './harness.ts';

/** How many spans the element holds (the waterfall draws only the rows that fit). */
export function spanCount(viz: Locator): Promise<number> {
  return viz.evaluate((el) => (el as HTMLElement & { store: { state: { data: { index: { size: number } } } } }).store.state.data.index.size);
}

export async function expectSpans(viz: Locator, count: number): Promise<void> {
  await expect.poll(() => spanCount(viz)).toBe(count);
}

/** The complete mapping of the fintech demo logs, written out as attributes. */
export const FINTECH_ATTRS = {
  'trace-id-field': 'trace.id',
  'span-group-fields': 'service.name,operation',
  'span-name-field': 'operation',
  'service-name-field': 'service.name',
  'timestamp-field': 'ts',
  'parent-span-lookup-fields': 'caller',
  'status-code-field': 'code',
};
