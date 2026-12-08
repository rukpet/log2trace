import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { setFileScope } from '@vanilla-extract/css/fileScope';
import {
  SpanKind,
  buildSpanIndex,
  createTraceStore,
  type TraceStore,
} from '../../../src/core/index.ts';
import type { ViewCommand } from '../../../src/kit/commands.ts';
import { createFrameScheduler } from '../../../src/kit/scheduler.ts';
import type { ViewContext, ViewHit } from '../../../src/kit/view.ts';
import type { ViewOptions } from '../../../src/kit/view-options.ts';
import { StatsController } from '../../../src/views/stats/controller.ts';
import { createFakeClock, type FakeClock } from '../../support/fake-frame.ts';
import { FakeElement, FakeResizeObserver, installFakeDom } from '../../support/fake-dom-tree.ts';
import { span, trace } from '../../support/trace-builder.ts';

setFileScope('src/views/stats/view.css.ts');
const { StatsView, statsDefinition } = await import('../../../src/views/stats/view.ts');

class InteractiveStatsElement extends FakeElement {
  clientWidth = 800;
  clientHeight = 360;
  scrollTop = 0;
  scrollLeft = 0;
  focused = false;
  readonly listeners = new Map<string, Set<(event: Event) => void>>();

  override addEventListener(type?: string, listener?: (event: Event) => void): void {
    if (type === undefined || listener === undefined) return;
    let set = this.listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: Record<string, unknown>): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event as unknown as Event);
    }
  }

  get tagName(): string {
    return this.tag.toUpperCase();
  }

  get parentElement(): FakeElement | null {
    return this.parent;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  focus(): void {
    this.focused = true;
  }
}

let restoreDom: () => void;
let savedRaf: unknown;
let savedCaf: unknown;
let savedElement: unknown;

before(() => {
  restoreDom = installFakeDom();
  const globals = globalThis as unknown as Record<string, unknown>;
  savedElement = globals.Element;
  globals.Element = InteractiveStatsElement;
  globals.document = {
    createElement: (tag: string) => new InteractiveStatsElement(tag),
  };
  savedRaf = globals.requestAnimationFrame;
  savedCaf = globals.cancelAnimationFrame;
  globals.requestAnimationFrame = () => 1;
  globals.cancelAnimationFrame = () => undefined;
});

after(() => {
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.Element = savedElement;
  globals.requestAnimationFrame = savedRaf;
  globals.cancelAnimationFrame = savedCaf;
  restoreDom();
});

function buildSampleStore(): TraceStore {
  const spans = [];
  for (let i = 0; i < 30; i++) {
    spans.push(
      span(`s-${i}`, undefined, i * 10, i * 10 + (i + 1), {
        name: `op-${i}`,
        kind: SpanKind.Internal,
        status: i === 0 ? { code: 2 } : { code: 1 },
      }),
    );
  }
  const index = buildSpanIndex(trace(['worker', spans]));
  const store = createTraceStore();
  store.setData(index);
  store.flushSync();
  return store;
}

function makeHarness(store: TraceStore): {
  readonly view: InstanceType<typeof StatsView>;
  readonly host: InteractiveStatsElement;
  readonly clock: FakeClock;
  readonly hovers: Array<ViewHit | null>;
  refreshCount: number;
  setOptions: (opts: Record<string, string>) => void;
} {
  const clock: FakeClock = createFakeClock();
  const scheduler = createFrameScheduler(clock);
  const view = new StatsView(scheduler);
  const host = new InteractiveStatsElement('div');
  const hovers: Array<ViewHit | null> = [];
  let optionMap: Record<string, string> = {};
  const state = { refreshCount: 0 };

  const optionsApi: ViewOptions = {
    config: {},
    attribute: (name) => optionMap[name] ?? null,
    viewAttribute: (name) => optionMap[name] ?? null,
  };

  const ctx: ViewContext = {
    store,
    origin: 'stats-view-test',
    options: () => optionsApi,
    hover: (hit) => hovers.push(hit),
    refreshCommands: () => {
      state.refreshCount++;
    },
  };

  view.mount(host as unknown as HTMLElement, ctx);
  clock.frame();

  return {
    view,
    host,
    clock,
    hovers,
    get refreshCount() {
      return state.refreshCount;
    },
    setOptions: (opts) => {
      optionMap = opts;
    },
  };
}

function keyEvent(key: string, target: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  let prevented = false;
  return {
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    defaultPrevented: false,
    target,
    composedPath: () => [target],
    preventDefault: () => {
      prevented = true;
    },
    get prevented() {
      return prevented;
    },
    ...overrides,
  };
}

test('StatsController revealSpan locates span directly or via owning group and scrolls into view', () => {
  const store = buildSampleStore();
  let scrolledTo = 0;
  const controller = new StatsController({
    store,
    origin: 'stats-test',
    onScrollTo: (top) => {
      scrolledTo = top;
    },
  });
  controller.setViewport(800, 180);
  controller.ensureProjection();

  controller.revealSpan('s-0');
  assert.equal(controller.viewState.focusRow, 29);
  assert.ok(scrolledTo > 0, 'revealing a bottom row scrolls down');
});

test('StatsView lifecycle, resize, scroll, commands, state round-trip, and reveal', () => {
  const store = buildSampleStore();
  const h = makeHarness(store);
  assert.equal(statsDefinition.id, 'stats');
  assert.equal(statsDefinition.create() instanceof StatsView, true);

  const internals = h.view.internals;
  assert.ok(internals !== null);
  const scroller = internals.scroller as unknown as InteractiveStatsElement;

  // ResizeObserver updates viewport
  FakeResizeObserver.instances.at(-1)?.fire(920, 420);
  h.clock.frame();
  assert.equal(internals.controller.viewState.viewWidth, 920);

  // Scroll event updates controller scrollTop
  scroller.scrollTop = 100;
  scroller.dispatch('scroll', {});
  h.clock.frame();
  assert.equal(internals.controller.viewState.scrollTop, 100);

  // focus(), themeChanged(), optionsChanged(), reveal()
  h.view.focus();
  assert.equal(scroller.focused, true);
  h.view.themeChanged();
  h.setOptions({ 'group-by': 'service' });
  h.view.optionsChanged();
  h.clock.frame();
  assert.equal(internals.controller.viewState.groupBy, 'service');

  h.view.reveal('s-0');
  h.clock.frame();
  assert.equal(internals.controller.viewState.focusRow, 0);

  // Commands execute and report readouts
  const cmds: readonly ViewCommand[] = h.view.commands();
  assert.equal(cmds.length, 4);
  for (const cmd of cmds) {
    cmd.readout?.();
    if (cmd.enabled === undefined || cmd.enabled()) cmd.run();
  }
  h.clock.frame();

  // State round-trip across unmount/remount
  const saved = h.view.getState();
  h.view.unmount();
  assert.equal(h.view.internals, null);

  const h2 = makeHarness(store);
  h2.view.setState(saved);
  h2.clock.frame();
  assert.ok(h2.view.internals !== null);
  h2.view.unmount();
});

test('StatsView handles click, double-click, mousemove/mouseleave, and keyboard shortcuts', () => {
  const store = buildSampleStore();
  const h = makeHarness(store);
  const internals = h.view.internals;
  assert.ok(internals !== null);
  const scroller = internals.scroller as unknown as InteractiveStatsElement;

  // Click a header cell to sort by errors
  const headerCell = new InteractiveStatsElement('button');
  headerCell.setAttribute('data-sort-col', 'errors');
  scroller.dispatch('click', { target: headerCell });
  h.clock.frame();
  assert.equal(internals.controller.viewState.sort, 'errors');

  // Double-click group row 0 expands it; double-click header or span row is ignored
  const groupRow = new InteractiveStatsElement('div');
  groupRow.setAttribute('data-display-row', '0');
  groupRow.setAttribute('data-row-kind', 'group');
  groupRow.setAttribute('data-group-idx', String(internals.controller.ensureProjection().rowIndex[0]));
  scroller.dispatch('dblclick', { target: groupRow });
  h.clock.frame();
  assert.equal(internals.controller.ensureProjection().rowCount, 31);

  scroller.dispatch('dblclick', { target: headerCell });
  const spanRow = new InteractiveStatsElement('div');
  spanRow.setAttribute('data-display-row', '1');
  spanRow.setAttribute('data-row-kind', 'span');
  scroller.dispatch('dblclick', { target: spanRow });
  assert.equal(internals.controller.ensureProjection().rowCount, 31);

  // Click chevron toggles back; click row selects
  const chevron = new InteractiveStatsElement('span');
  chevron.setAttribute('data-part', 'chevron');
  groupRow.append(chevron);
  scroller.dispatch('click', { target: chevron });
  h.clock.frame();
  assert.equal(internals.controller.ensureProjection().rowCount, 30);

  scroller.dispatch('click', { target: groupRow });
  h.clock.frame();
  assert.equal(store.state.selection.ids.size, 1);

  // Mousemove over row emits hover; over non-row or invalid row clears hover; mouseleave clears hover
  scroller.dispatch('mousemove', { target: groupRow });
  const lastHover = h.hovers.at(-1);
  assert.ok(lastHover !== null && lastHover !== undefined);
  assert.ok(lastHover.info() !== null);

  const badRow = new InteractiveStatsElement('div');
  badRow.setAttribute('data-display-row', '999');
  scroller.dispatch('mousemove', { target: badRow });
  assert.equal(h.hovers.at(-1), null);

  scroller.dispatch('mousemove', { target: new InteractiveStatsElement('div') });
  assert.equal(h.hovers.at(-1), null);
  scroller.dispatch('mouseleave', {});
  assert.equal(h.hovers.at(-1), null);

  // Keyboard shortcuts (g, m, e, 0, ArrowDown) and form-field guard
  const inputTarget = new InteractiveStatsElement('input');
  const ignoredKey = keyEvent('g', inputTarget);
  scroller.dispatch('keydown', ignoredKey);
  assert.equal(internals.controller.viewState.groupBy, 'service-operation');

  for (const k of ['g', 'm', 'e', '0', 'ArrowDown']) {
    const ev = keyEvent(k, scroller);
    scroller.dispatch('keydown', ev);
    h.clock.frame();
    assert.equal(ev.prevented, true);
  }

  h.view.unmount();
});
