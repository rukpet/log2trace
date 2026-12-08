import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Slice, SpanKind, SpanMask, buildSpanIndex, createTraceStore } from '../../../src/core/index.ts';
import { StatsController, StatsDirty } from '../../../src/views/stats/controller.ts';
import { DisplayRowKind } from '../../../src/views/stats/model/projection.ts';
import { span, trace } from '../../support/trace-builder.ts';

function setup() {
  const index = buildSpanIndex(
    trace(
      ['api', [span('root', undefined, 0, 100, { name: 'GET /orders', kind: SpanKind.Server })]],
      [
        'db',
        [
          span('q1', 'root', 10, 30, { name: 'SELECT', kind: SpanKind.Client }),
          span('q2', 'root', 35, 85, { name: 'SELECT', kind: SpanKind.Client, status: { code: 2 } }),
        ],
      ],
    ),
  );
  const store = createTraceStore();
  store.setData(index);
  store.flushSync();

  const scrolls: Array<{ top: number; left?: number }> = [];
  const controller = new StatsController({
    store,
    origin: 'stats-1',
    onScrollTo: (top, left) => scrolls.push({ top, left }),
  });
  controller.setViewport(800, 300);
  return { index, store, controller, scrolls };
}

test('selectDisplayRow syncs group and member spans to TraceStore', () => {
  const { store, controller } = setup();
  const proj = controller.ensureProjection();
  assert.equal(proj.rowCount, 2);

  // Row 0 is db/SELECT (self = 70ms > api/GET /orders self = 30ms)
  controller.selectDisplayRow(0);
  assert.deepEqual([...store.state.selection.ids].sort(), ['q1', 'q2']);
  assert.equal(store.state.selection.primary, 'q2');

  // Expand group 0 and select member span q1
  controller.toggleGroupExpanded(proj.rowIndex[0]);
  const expanded = controller.ensureProjection();
  assert.equal(expanded.rowCount, 4);
  assert.equal(expanded.rowKind[2], DisplayRowKind.Span);
  controller.selectDisplayRow(2);
  assert.deepEqual([...store.state.selection.ids], ['q1']);
  assert.equal(store.state.selection.primary, 'q1');
});

test('keyboard navigation expands, descends, collapses, and clears selection', () => {
  const { store, controller } = setup();
  controller.ensureProjection();

  controller.handleNavigationKey('ArrowDown');
  assert.equal(controller.viewState.focusRow, 0);

  // ArrowRight expands group 0
  controller.handleNavigationKey('ArrowRight');
  assert.equal(controller.ensureProjection().rowCount, 4);

  // Second ArrowRight moves into first member span
  controller.handleNavigationKey('ArrowRight');
  assert.equal(controller.viewState.focusRow, 1);

  // ArrowLeft from member span jumps back to parent group
  controller.handleNavigationKey('ArrowLeft');
  assert.equal(controller.viewState.focusRow, 0);

  // ArrowLeft on expanded group collapses it
  controller.handleNavigationKey('ArrowLeft');
  assert.equal(controller.ensureProjection().rowCount, 2);

  // Escape clears selection
  const esc = controller.handleNavigationKey('Escape');
  assert.equal(esc.handled, true);
  assert.equal(store.state.selection.ids.size, 0);
});

test('supports toolbar actions, filter toggling, and getState/setState round-trip', () => {
  const { index, store, controller } = setup();
  store.setMatched(SpanMask.of(index, ['q2']));
  store.flushSync();
  controller.handleStoreChange({ mask: 16, origin: 'shell', prev: store.state });

  // Matches only ON: 1 group, 1 span
  assert.equal(controller.ensureProjection().rowCount, 1);
  assert.equal(controller.summaryReadout(), '1 group · 1 span');

  // Toggle to dim: 2 groups, 3 spans
  controller.toggleMatchesOnly();
  assert.equal(controller.matchesOnlyReadout(), 'dim');
  assert.equal(controller.ensureProjection().rowCount, 2);

  // Cycle group-by and sort
  controller.cycleGroupBy();
  assert.equal(controller.viewState.groupBy, 'service');
  controller.toggleSort('errors');
  assert.equal(controller.viewState.sort, 'errors');
  assert.equal(controller.viewState.sortDir, 'desc');

  const saved = controller.getState();
  const restored = new StatsController({ store, origin: 'stats-2' });
  restored.setViewport(800, 300);
  restored.setState(saved);
  assert.equal(restored.viewState.groupBy, 'service');
  assert.equal(restored.viewState.sort, 'errors');
  assert.equal(restored.viewState.matchesOnly, false);

  // Reset restores defaults
  const dirty = restored.resetToDefaults();
  assert.equal(dirty, StatsDirty.All);
  assert.equal(restored.viewState.groupBy, 'service-operation');
  assert.equal(restored.viewState.sort, 'self');
  assert.equal(restored.viewState.matchesOnly, true);
});

test('toggleSort resets scrollTop to 0 and applySettings overrides interactive state even when matching prior default', () => {
  const spans = [];
  for (let i = 0; i < 40; i++) {
    spans.push(span(`s-${i}`, undefined, i * 10, i * 10 + (i + 1), { name: `op-${i}`, kind: SpanKind.Internal }));
  }
  const index = buildSpanIndex(trace(['worker', spans]));
  const store = createTraceStore();
  store.setData(index);
  store.flushSync();

  const controller = new StatsController({ store, origin: 'stats-sort' });
  controller.setViewport(800, 180);
  controller.ensureProjection();

  // Clicking sort with focusRow === -1 must keep scrollTop at 0 instead of chasing old row 0
  controller.toggleSort('self');
  assert.equal(controller.viewState.scrollTop, 0);
  controller.setScroll(200, 0);
  controller.toggleSort('name');
  assert.equal(controller.viewState.scrollTop, 0);

  // User cycles groupBy interactively, then host applies settings back to prior default ('service-operation')
  controller.cycleGroupBy();
  assert.equal(controller.viewState.groupBy, 'service');
  controller.applySettings({
    groupBy: 'service-operation',
    sort: 'self',
    sortDir: 'desc',
    matchesOnly: true,
    rowHeight: 28,
  });
  assert.equal(controller.viewState.groupBy, 'service-operation');
  assert.equal(controller.viewState.sort, 'self');
});

test('toggleExpandAll, external store updates, hover, clamping, and full keyboard nav', () => {
  const { index, store, controller } = setup();

  // No-op viewport/scroll calls return None
  assert.equal(controller.setViewport(800, 300), StatsDirty.None);
  assert.equal(controller.setScroll(0, 0), StatsDirty.None);
  assert.equal(controller.setGroupBy('service-operation'), StatsDirty.None);

  // toggleExpandAll expands and collapses all groups
  assert.equal(controller.allGroupsExpanded(), false);
  controller.toggleExpandAll();
  assert.equal(controller.allGroupsExpanded(), true);
  assert.equal(controller.ensureProjection().rowCount, 5);
  controller.toggleExpandAll();
  assert.equal(controller.allGroupsExpanded(), false);

  // Hover group row, span row, clear hover, and describeDisplayRow
  assert.ok(controller.describeDisplayRow(0)?.title.includes('SELECT'));
  assert.equal(controller.describeDisplayRow(-1), null);
  controller.hoverDisplayRow(0);
  assert.equal(store.state.hover?.key, controller.ensureProjection().aggregation.groupKeys[controller.ensureProjection().rowIndex[0]]);
  controller.toggleGroupExpanded(controller.ensureProjection().rowIndex[0]);
  controller.hoverDisplayRow(1);
  assert.ok(controller.describeDisplayRow(1) !== null);
  controller.hoverDisplayRow(-1);
  assert.equal(store.state.hover, null);

  // Focus & hover clamp when filter shrinks projection
  controller.selectDisplayRow(3);
  controller.hoverDisplayRow(3);
  store.setMatched(SpanMask.of(index, ['q2']));
  store.flushSync();
  controller.handleStoreChange({ mask: 16, origin: 'shell', prev: store.state });
  const shrunk = controller.ensureProjection();
  assert.equal(shrunk.rowCount, 2);
  assert.equal(controller.viewState.focusRow, 1);
  assert.equal(controller.viewState.hoveredRow, -1);

  // External selection, hover, theme, and new data generation
  store.setMatched(null);
  store.flushSync();
  controller.handleStoreChange({ mask: Slice.Filter, origin: 'shell', prev: store.state });
  store.setSelection(['root'], { origin: 'other', primary: 'root' });
  store.flushSync();
  const selDirty = controller.handleStoreChange({ mask: Slice.Selection, origin: 'other', prev: store.state });
  assert.notEqual(selDirty & StatsDirty.Selection, 0);
  assert.equal(controller.handleStoreChange({ mask: Slice.Hover, origin: 'other', prev: store.state }), StatsDirty.Hover | StatsDirty.Rows);
  assert.equal(controller.handleStoreChange({ mask: Slice.Theme, origin: 'other', prev: store.state }), StatsDirty.Theme);

  // applySettings changing matchesOnly and rowHeight
  const settingsDirty = controller.applySettings({
    groupBy: 'service-operation',
    sort: 'self',
    sortDir: 'desc',
    matchesOnly: false,
    rowHeight: 34,
  });
  assert.notEqual(settingsDirty & StatsDirty.Data, 0);
  assert.equal(controller.viewState.rowHeight, 34);

  // Flat none mode: summaryReadout, toggleExpandAll no-op, and keyboard Page/Home/End/Up/Down/unknown
  controller.setGroupBy('none');
  assert.equal(controller.summaryReadout(), '3 spans');
  assert.equal(controller.toggleExpandAll(), StatsDirty.None);
  assert.equal(controller.handleNavigationKey('ArrowUp').handled, true);
  assert.equal(controller.handleNavigationKey('End').handled, true);
  assert.equal(controller.viewState.focusRow, 2);
  assert.equal(controller.handleNavigationKey('PageUp').handled, true);
  assert.equal(controller.handleNavigationKey('PageDown').handled, true);
  assert.equal(controller.handleNavigationKey('Home').handled, true);
  assert.equal(controller.viewState.focusRow, 0);
  assert.equal(controller.handleNavigationKey('Unknown').handled, false);

  // New data generation resets expandedGroups and scroll
  store.setData(buildSpanIndex(trace(['empty', []])));
  store.flushSync();
  controller.handleStoreChange({ mask: 1, origin: 'shell', prev: store.state });
  assert.equal(controller.allGroupsExpanded(), false);
  assert.equal(controller.handleNavigationKey('ArrowDown').handled, false);
});

test('stats controller edge cases: unset-focus arrows, invalid setState, and spanId scroll anchor across resort', () => {
  const spans = [];
  for (let i = 0; i < 20; i++) {
    spans.push(
      span(`s-${i}`, i === 0 ? undefined : 's-0', i * 10, i * 10 + 9 + (20 - i), {
        name: `Op-${String(i).padStart(2, '0')}`,
        kind: SpanKind.Internal,
      }),
    );
  }
  const index = buildSpanIndex(trace(['svc', spans]));
  const store = createTraceStore();
  store.setData(index);
  store.flushSync();

  const scrolls: Array<{ top: number; left?: number }> = [];
  const controller = new StatsController({
    store,
    origin: 'stats-anchor',
    onScrollTo: (top, left) => scrolls.push({ top, left }),
  });
  controller.setViewport(800, 120);
  controller.ensureProjection();

  // focusRow < 0 on ArrowLeft / ArrowRight
  assert.equal(controller.viewState.focusRow, -1);
  assert.equal(controller.handleNavigationKey('ArrowLeft').handled, false);
  assert.equal(controller.handleNavigationKey('ArrowRight').handled, true);
  assert.equal(controller.viewState.focusRow, 0);

  // Switch to flat 'none' mode so focused row is a DisplayRowKind.Span and scroll down to trigger spanId anchor
  controller.setGroupBy('none');
  controller.setScroll(120, 40);
  controller.selectDisplayRow(6);
  controller.toggleSort('name');
  assert.ok(scrolls.length > 0);
  // ArrowRight / ArrowLeft on leaf span row in flat mode are no-ops
  assert.equal(controller.handleNavigationKey('ArrowRight').handled, true);
  assert.equal(controller.handleNavigationKey('ArrowLeft').handled, true);

  // setState ignores null and filters non-strings in expandedGroups while clamping scroll
  const before = controller.getState();
  controller.setState(null);
  assert.deepEqual(controller.getState(), before);
  controller.setState({
    ...before,
    groupBy: 'service-operation',
    expandedGroups: ['svc|Op-00', 42],
    scrollTop: 99999,
    scrollLeft: -20,
    focusRow: 0,
  });
  assert.deepEqual(controller.getState().expandedGroups, ['svc|Op-00']);
  assert.equal(controller.viewState.scrollLeft, 0);
});
