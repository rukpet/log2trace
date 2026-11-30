# log2trace-ui

[![npm version](https://img.shields.io/npm/v/log2trace-ui.svg)](https://www.npmjs.com/package/log2trace-ui)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Zero-dependency Web Component that renders OpenTelemetry traces with built-in log-to-trace transformation.

[**Interactive Guide**](https://rukpet.github.io/log2trace/) &middot;
[**API Reference**](https://rukpet.github.io/log2trace/api/)

---

## What It Is

Most distributed systems already produce structured logs. Tools like Jaeger, Zipkin, and Grafana Tempo visualize traces, but they require adopting new collector infrastructure, exporting data to external backends, and instrumenting services with tracing SDKs.

**Log2Trace** takes a different approach: visualize traces client-side directly in the browser—with zero backend dependencies. It works in two modes:

1. **Native OpenTelemetry traces**: Pass pre-collected OTel `TraceData` JSON directly to `<trace-visualizer>`.
2. **Log-to-trace transformation**: Pass raw logs in any JSON schema. Define a field mapping once via HTML attributes (or JavaScript), and the component groups, timestamps, correlates parent-child hierarchies, and structures spans automatically.

---

## Installation

### Via CDN (no build step)

```html
<script type="module" src="https://unpkg.com/log2trace-ui/dist/log2trace.js"></script>
```

### Via npm

```sh
npm install log2trace-ui
```

---

## Quick Start

### 1. View Existing OpenTelemetry Traces

If you already have standard OpenTelemetry trace data:

```html
<trace-visualizer data-url="./trace.json"></trace-visualizer>
```

### 2. Transform Raw Logs into Traces

Point the element at an array of JSON log records and describe your schema with dot-paths:

```html
<trace-visualizer
  data-url="./logs.json"
  trace-id-field="correlationId"
  span-group-fields="service,operation"
  span-name-field="operation"
  service-name-field="service"
  timestamp-field="timestamp"
  status-code-field="errorCode"
  parent-span-lookup-fields="calledBy"
  show-legend
></trace-visualizer>
```

Each original log line is preserved as an OpenTelemetry event on its corresponding span, so clicking any span reveals the underlying log entries.

### 3. Let the Library Find the Mapping

Add `auto-mapping` and the element works out the fields from the log contents (no span ids needed), then draws the trace:

```html
<trace-visualizer data-url="./logs.json" auto-mapping></trace-visualizer>
```

* Attributes you set always win; the missing fields are inferred around them. A complete mapping is used as it is, with no inference.
* The mapping is inferred once per dataset. Reloads through filters or `fetchCallback` reuse it until a mapping attribute or `auto-mapping` changes; loading other data (`data-url`, `loadTraceData`, `loadAndTransform`, `logData`) infers again.
* A **Mapping** button appears in the toolbar when a field was inferred. It opens a view-only panel with the field, its confidence and the reason for each choice, the runners-up and any warnings, plus **Copy as attributes** to pin the mapping in your markup. The button carries a marker when there are warnings or a low-confidence choice.
* `mapping-applied` fires after inference with `detail: { config, choices, warnings, source }` (`source` is `"heuristic"`); the `mapping` property returns the same result, or `null` when nothing was inferred.

Without `auto-mapping`, logs that have no (complete) mapping are not guessed at. Instead of a confusing error the status shows a message such as:

```
Error: These look like plain logs without a complete mapping. Add the auto-mapping attribute, or set these attributes:
trace-id-field="trace.id"
span-group-fields="service.name,operation"
...
```

The attributes are the ones inference would use, ready to copy.

---

## Multi-View Visualization

`<trace-visualizer>` renders one view at a time or provides switchable tabs when multiple `<trace-view>` children are declared. All views share a single synchronized store for selection, hover, time windows, and filtering:

```html
<trace-visualizer data-url="./logs.json" ...>
  <trace-view type="waterfall" active></trace-view>
  <trace-view type="flame"></trace-view>
  <trace-view type="service"></trace-view>
  <trace-view type="sequence"></trace-view>
  <trace-view type="stats"></trace-view>
  <trace-view type="lanes"></trace-view>
</trace-visualizer>
```

* **`waterfall`** *(default)*: Timeline displaying spans horizontally in execution order. Supports collapsing/expanding subtrees, synchronized tooltips, and time-range scrubbing.
* **`flame`**: Flame graph aggregating cumulative execution time across identical call paths. Identifies bottlenecks answering *"where did the time go"*.
* **`service`**: Directed topology graph displaying services, external peers (databases, queues, HTTP endpoints), request counts, latencies, and error rates.
* **`sequence`**: Causal sequence diagram with participant lifelines, synchronous request/response pairs, asynchronous message flows, and loop folding.
* **`stats`**: Sortable, virtualized trace statistics treegrid aggregating counts, error rates, self-time, recursion-safe totals, and latency percentiles (`Min`, `Avg`, `P50`, `P95`, `Max`) with inline member expansion and a flat `Spans` mode.
* **`lanes`**: Per-service swimlane timeline answering *"who was busy when, and how much ran in parallel"*. Packs concurrent spans into levels with ghost peer lanes for external dependencies, dense-region merging, and collapsed concurrency charts.

Custom views can also be registered at runtime with `registerView()`.

---

## Declarative Filters & Span Classification

Customize filtering and span metadata directly in HTML using child elements:

```html
<trace-visualizer data-url="./logs.json" ...>
  <!-- Classify span kinds based on log properties -->
  <span-kind-rule match-field="layer" match-value="controller" kind="Server"></span-kind-rule>
  <span-kind-rule match-field="layer" match-value="client" kind="Client"></span-kind-rule>
  <span-kind-rule match-field="worker" match-value="queue-consumer" kind="Consumer"></span-kind-rule>

  <!-- Interactive filter bar inputs -->
  <trace-filter field="*" label="Search" type="text" source="local" placeholder="Search all fields..."></trace-filter>
  <trace-filter field="service" label="Service" type="select" source="local" options-source="auto"></trace-filter>
  <trace-filter field="hasError" label="Errors Only" type="checkbox" source="local"></trace-filter>
</trace-visualizer>
```

---

## Programmatic JavaScript API

Control the element or feed data dynamically from JavaScript/TypeScript:

```ts
import 'log2trace-ui';

const visualizer = document.querySelector('trace-visualizer');

// Provide OTel trace directly
visualizer.traceData = myOtelJson;

// Or feed raw logs with a transformation config
visualizer.logData = {
  logs: myLogsArray,
  config: {
    traceIdField: 'correlationId',
    spanNameField: 'operation',
    serviceNameField: 'service',
    timestampField: 'timestamp',
  },
};

// With auto-mapping, the config is optional and the result is inspectable
visualizer.autoMapping = true;
visualizer.logData = { logs: myLogsArray };
visualizer.mapping; // { config, choices, quality, warnings }, or null
visualizer.addEventListener('mapping-applied', (event) => {
  console.log(event.detail.config, event.detail.warnings);
});

// Programmatic navigation & selection
visualizer.selectSpan('span-id-123', { reveal: true });
visualizer.expandAll();
visualizer.collapseAll();
visualizer.setTimeWindow({ startMs: 100, endMs: 800 });

// Listen to events
visualizer.addEventListener('span-selected', (event) => {
  console.log('Selected span:', event.detail.span);
});
```

---

## How the Transformation Works

`transformLogs(logs, config)` converts arbitrary log arrays into OpenTelemetry `TraceData` in five phases:

1. **Group by trace ID**: Clusters records sharing the `traceIdField`.
2. **Group into spans**: Sub-clusters logs within each trace by composite `spanGroupFields`.
3. **Build span objects**: Extracts timestamps (`timestampField`, `endTimeField`), status codes, operation names, and maps all log fields to OTel span attributes.
4. **Resolve call hierarchy**: Links parent-child relationships using `parentSpanIdField` or matches `parentSpanLookupFields` against sibling span groups.
5. **Structure by service**: Organizes spans into `ResourceSpans → ScopeSpans → Spans` following the OpenTelemetry specification.

---

## License

[MIT](LICENSE)
