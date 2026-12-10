import { afterPaint, type Locator, type Page } from './harness.ts';
import { INCIDENT_TRACE } from './insights.ts';

/** The service and the name of a span of the incident trace. */
export function incidentSpan(spanId: string): { service: string; name: string } {
  const trace = INCIDENT_TRACE as {
    resourceSpans: Array<{
      resource: { attributes: Array<{ key: string; value: { stringValue: string } }> };
      scopeSpans: Array<{ spans: Array<{ spanId: string; name: string }> }>;
    }>;
  };
  for (const resourceSpans of trace.resourceSpans) {
    const service = resourceSpans.resource.attributes.find((attribute) => attribute.key === 'service.name')?.value.stringValue ?? '';
    for (const scope of resourceSpans.scopeSpans) {
      const found = scope.spans.find((span) => span.spanId === spanId);
      if (found !== undefined) return { service, name: found.name };
    }
  }
  throw new Error(`the incident trace has no span ${spanId}`);
}

/** What a view paints for a selection, measured against the box that clips it. */
export interface ViewReading {
  /** How many things in the view look selected. */
  readonly marked: number;
  /** Whether the thing that stands for the main span is inside the box that clips the view (not just in the DOM, e.g. as an overscan row). */
  readonly primaryInClip: boolean;
}

/** The part of a view that a test waits for, so a lazily loaded view has painted before a card is chosen. */
export const VIEW_ROOT: Readonly<Record<string, string>> = {
  waterfall: '[role="tree"][aria-label="Spans"]',
  lanes: '[data-part="bar"]',
  flame: '[part="flame"] div',
  service: '[part="service"] [data-service-name]',
  sequence: '[role="treegrid"][aria-label="Sequence diagram"] [role="row"]',
  stats: '[role="treegrid"][aria-label="Trace statistics"] [role="row"]',
};

/**
 * Read what the view of `type` paints for the selected spans, and whether the main one is on screen.
 *
 * The waterfall and the lanes paint the main span by its id. The flame draws sibling spans of one operation as one box and the service
 * view draws a service as one node, so there the main span is the outlined box that carries its name, or the selected node of its service.
 * The sequence diagram and the statistics paint no id on a row: there it is any selected row inside the box that clips the view.
 */
export function readView(viz: Locator, type: string, primary: string): Promise<ViewReading> {
  const { service, name } = incidentSpan(primary);
  return viz.evaluate((host, { type: view, primary: id, service: serviceName, name: spanName }) => {
    const root = host.shadowRoot;
    if (root === null) throw new Error('no shadow root');
    const visible = (selector: string): Element[] => [...root.querySelectorAll(selector)].filter((node) => node.getBoundingClientRect().width > 0);
    const clipOf = (selector: string): DOMRect => {
      const clip = visible(selector)[0];
      if (clip === undefined) throw new Error(`no ${selector} on screen`);
      return clip.getBoundingClientRect();
    };
    const inside = (node: Element, clip: DOMRect): boolean => {
      const box = node.getBoundingClientRect();
      return box.width > 0 && box.top >= clip.top - 0.5 && box.bottom <= clip.bottom + 0.5 && box.left < clip.right && box.right > clip.left;
    };
    switch (view) {
      case 'waterfall': {
        const clip = clipOf('[part="plot"]');
        return {
          marked: root.querySelectorAll('[role="tree"][aria-label="Spans"] [role="treeitem"][aria-selected="true"]').length,
          primaryInClip: visible(`[role="treeitem"][data-span-id="${id}"]`).some((row) => inside(row, clip)),
        };
      }
      case 'lanes': {
        const clip = clipOf('[part="plot"]');
        const bars = visible(`[data-part="bar"][data-span-id="${id}"]`);
        // the bars carry no mark a test can read: the main span's bar is the thing to look for
        return { marked: bars.length > 0 ? 1 : 0, primaryInClip: bars.some((bar) => inside(bar, clip)) };
      }
      case 'flame': {
        const clip = clipOf('[part="flame"]');
        const outlined = visible('[part="flame"] div').filter((box) => {
          const style = getComputedStyle(box);
          return style.outlineStyle === 'solid' && style.outlineWidth === '2px';
        });
        return { marked: outlined.length, primaryInClip: outlined.some((box) => (box.textContent ?? '').includes(spanName) && inside(box, clip)) };
      }
      case 'service': {
        const clip = clipOf('[part="service"]');
        const nodes = visible('[part="service"] [data-service-name]').filter((node) => getComputedStyle(node).boxShadow.includes('0px 0px 0px 2px'));
        return { marked: nodes.length, primaryInClip: nodes.some((node) => node.getAttribute('data-service-name') === serviceName && inside(node, clip)) };
      }
      default: {
        const grid = view === 'sequence' ? 'Sequence diagram' : 'Trace statistics';
        const clip = clipOf('[part="plot"][role="treegrid"]');
        const rows = visible(`[role="treegrid"][aria-label="${grid}"] [role="row"][aria-selected="true"]`);
        return { marked: rows.length, primaryInClip: rows.some((row) => inside(row, clip)) };
      }
    }
  }, { type, primary, service, name });
}

/**
 * Put what the selection shows out of sight, the way a user would: shorten the time window and scroll the waterfall and the lanes
 * to their end, scroll the sequence diagram and the statistics to the other end, focus the flame on a small box that the finding
 * does not contain, pan the service graph away.
 */
export async function moveAway(page: Page, viz: Locator, type: string): Promise<void> {
  switch (type) {
    case 'waterfall':
    case 'lanes':
      // a 1% window at the start of the trace, or at its end when the view is there already (the main span of the finding is in neither)
      await viz.evaluate((host) => {
        const el = host as HTMLElement & { setTimeWindow(window: { t0: number; t1: number }): void; store: { state: { window: { t0: number } | null } } };
        el.setTimeWindow(el.store.state.window?.t0 === 0 ? { t0: 2811.6, t1: 2840 } : { t0: 0, t1: 28.4 });
        const plot = host.shadowRoot?.querySelector('[part="plot"]');
        if (plot instanceof HTMLElement) plot.scrollTop = plot.scrollHeight;
      });
      break;
    case 'sequence':
    case 'stats':
      await viz.evaluate((host) => {
        const plot = host.shadowRoot?.querySelector('[part="plot"][role="treegrid"]');
        if (plot instanceof HTMLElement) plot.scrollTop = plot.scrollTop < plot.scrollHeight / 4 ? plot.scrollHeight : 0;
      });
      break;
    case 'flame':
      // another span selected and the view focused on its box: the boxes of the finding are no longer drawn
      await viz.evaluate((host) => (host as HTMLElement & { selectSpan(id: string): void }).selectSpan('inc-03'));
      await viz.getByRole('button', { name: 'Focus on the selected box' }).click();
      break;
    default: {
      // drag the graph far to the left
      const box = await viz.locator('[part="service"]').boundingBox();
      if (box === null) throw new Error('the service view has no box');
      await page.mouse.move(box.x + box.width - 20, box.y + box.height - 12);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 20 - 900, box.y + box.height - 12, { steps: 8 });
      await page.mouse.up();
    }
  }
  await afterPaint(page);
}
