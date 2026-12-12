/**
 * log2trace-ui — embeddable trace visualization Web Component.
 *
 * Importing this module registers four custom elements as a side
 * effect: `<trace-visualizer>` (the trace view), `<trace-view>`
 * (declarative view tabs and per-view options), `<trace-filter>`
 * (declarative filter inputs), and `<span-kind-rule>` (declarative
 * span-kind classification rules and span-kind colours). After import the component can be
 * used directly from HTML, or driven programmatically via the exports
 * below, which include everything the headless `log2trace-ui/core` entry offers and the types of the
 * `log2trace-ui/mapping` and `log2trace-ui/insights` entries. The mapping functions themselves
 * (`inferTransformConfig` and the rest) are only in that entry: the element loads the mapping code when
 * `auto-mapping` needs it, as a separate file, and the package root does not carry it. The same goes for
 * `detectInsights` and the other insight functions, which are only in `log2trace-ui/insights` (the element loads them as a separate file when a page sets `insights`).
 *
 * @example Declarative usage
 * ```html
 * <script type="module" src="./log2trace.js"></script>
 * <trace-visualizer data-url="./trace.json"></trace-visualizer>
 * ```
 *
 * @example Programmatic usage with raw logs
 * ```ts
 * import 'log2trace-ui';
 * import { transformLogs } from 'log2trace-ui';
 *
 * const el = document.querySelector('trace-visualizer');
 * el.traceData = transformLogs(myLogs, {
 *   traceIdField: 'text.BTMID',
 *   spanNameField: 'text.Action',
 *   serviceNameField: 'text.MachineName',
 *   timestampField: 'text.Timestamp',
 * });
 * ```
 *
 * @module log2trace-ui
 */

// Auto-register <trace-visualizer>, <trace-view>, <trace-filter> and <span-kind-rule> when imported
import './element/carriers.ts';
import './element/trace-visualizer.ts';

export * from './core/index.ts';
// The mapping types and roles only: the functions are the `log2trace-ui/mapping` entry, and the element loads them lazily
export type * from './core/mapping/index.ts';
export { MAPPING_ROLES } from './core/mapping/types.ts';
// The insight types only: `detectInsights` and the rest are the `log2trace-ui/insights` entry; the element loads them with the insights panel, as a separate file, when `insights` is set
export type * from './core/insights/index.ts';
// Both entries have `urlAdvisor` and `chromeAdvisor` (the mapping's are the shared ones narrowed to its request): one name each at the root
export type { urlAdvisor, chromeAdvisor } from './core/model/advisors.ts';
export { TraceVisualizerElement } from './element/trace-visualizer.ts';
export type { LogDataInput, SelectSpanOptions } from './element/trace-visualizer.ts';
export type { AnalyzeCallback } from './element/insights-host.ts';
export type { TraceVisualizerConfig } from './element/config.ts';

// The view contract: register a view of your own next to the waterfall, lanes, flame graph, service map, sequence diagram and stats table
export { getView, listViews, registerView } from './kit/view.ts';
export type { TraceView, ViewContext, ViewDefinition, ViewHit } from './kit/view.ts';
export { choiceOption, flagOption, numberOption, type ViewOptions } from './kit/view-options.ts';
export type { ViewCommand } from './kit/commands.ts';
