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
* The mapping is inferred once per dataset. Reloads through filters or `fetchCallback` reuse it until a mapping attribute, `auto-mapping` or `mapping-advisor` changes; loading other data (`data-url`, `loadTraceData`, `loadAndTransform`, `logData`) infers again.
* A **Mapping** button appears in the toolbar when a field was inferred. It opens a view-only panel with the field, who chose it (inferred, suggested by a model, or set explicitly) and why for each role, and any warnings, plus **Copy as attributes** to pin the mapping in your markup. The button carries a marker when there are warnings or a low-confidence choice, which the panel marks "worth checking". The scores and runners-up are in `mapping.choices` (`confidence`, `alternatives`), not in the panel.
* `mapping-applied` fires after inference with `detail: { config, choices, warnings, source }` (`source` is `"heuristic"`, or `"model"` after a language model refined it, see below); the `mapping` property returns the same result, or `null` when nothing was inferred.

Without `auto-mapping`, logs that have no (complete) mapping are not guessed at. Instead of a confusing error the status shows a message such as:

```
Error: These look like plain logs without a complete mapping. Add the auto-mapping attribute, or set these attributes:
trace-id-field="trace.id"
span-group-fields="service.name,operation"
...
```

The attributes are the ones inference would use, ready to copy.

#### Refining the mapping with a language model (optional)

The heuristic mapping needs no network and no model. If you want a second opinion, for instance to choose between fields whose names tell more than their values, to explain the choices, or to turn the values of a categorical field into span kinds, add `mapping-advisor` next to `auto-mapping`:

```html
<!-- the model built into Chrome: nothing leaves the device -->
<trace-visualizer data-url="./logs.json" auto-mapping mapping-advisor="chrome"></trace-visualizer>

<!-- any endpoint of yours -->
<trace-visualizer data-url="./logs.json" auto-mapping mapping-advisor="/api/mapping-advice"></trace-visualizer>
```

> **Privacy: `mapping-advisor="<url>"` sends data from your logs to that URL.** The request holds the field paths, their types, fill rates and distinct counts, the **real values of short categorical fields** (up to 30 distinct short values, such as `component`), masked examples of all other fields (`pay-trc-901` becomes `aaa-aaa-999`), and the heuristic draft. Real values are sent only for fields the inference weighs for a role, only when every value repeats, and never when a value or the field name looks personal or secret (e-mails, IPs, card or phone numbers, tokens, keys, passwords). It never holds free text (`payload.message`, not even masked), long or unique values, or whole records. Use `chrome` or leave the attribute out if even that is too much.

* `mapping-advisor` counts only together with `auto-mapping`. The value `chrome` uses the Prompt API (`LanguageModel`) of a recent desktop Chrome; any other value is a URL.
* The trace from the heuristic is shown first. When the answer arrives, it is checked and, if it changes the mapping, the trace is rebuilt, the panel shows the source `model`, and `mapping-applied` fires again with `source: "model"`. Every answer that is handled also fires `mapping-advised` with `detail: { changed, source, config, choices, warnings, error? }`: `changed` tells whether the config changed, `source` is `"model"` when the model confirmed or changed a field, and `error` says why the answer could not be used at all (the request failed, or the answer was unusable). The advisor is asked once per inferred mapping, not on reloads through filters. Loading other data, clearing the view, or changing a mapping attribute, `auto-mapping` or `mapping-advisor` drops an answer that is still on its way; a reload through filters keeps it and applies it to the newest logs.
* The answer is never trusted as it stands. A suggested field must exist in the logs, the time field must parse in at least 95% of the sampled records, the status field must not mark more than half of the spans as errors, and the trace built with it must be no worse than the heuristic's (no more spans without a parent per trace, and no fewer spans that have a parent). A suggestion that fails keeps the heuristic's choice and adds a warning such as `Model suggested 'http.status' for status-code-field, rejected because ...`. Fields you set yourself are never changed. If the advisor fails or times out, the heuristic mapping stays and the panel and the button marker show a warning.
* Span kinds come only from the model: it turns values of one categorical field into `<span-kind-rule>`s, and each rule must name a value that occurs in the logs. **Copy as attributes** then copies a whole `<trace-visualizer>` element, with the attributes in its opening tag and the rules as `<span-kind-rule>` children (without rules it copies the attributes alone).

**The URL contract.** The library does not care what the endpoint is:

* request: `POST`, `Content-Type: application/json`, body `{ "prompt": string, "schema": object, "profile": object }`. `prompt` is ready-made text, `schema` is the JSON Schema of the answer (every field role is an `enum` of the real paths), and `profile` is the same data in structured form, for endpoints that build their own prompt;
* response: status `200` and a JSON object that matches `schema`. Any other status, or a body that is not JSON, is an error and the heuristic stays.

`demo/server.js` has an example endpoint, `POST /api/mapping-advice`, that passes the prompt to `claude -p` (no tools, the prompt on standard input). It answers `501` when `claude` is not on the server's PATH and `502` when the command fails.

The same is available without the element, in `log2trace-ui/mapping` (a separate entry from `log2trace-ui/core`, so the headless transform stays small; it also holds `inferTransformConfig`, `assessMapping`, `describeMapping` and `mappingToAttributes`):

```ts
import { inferWithAdvisor, urlAdvisor, chromeAdvisor } from 'log2trace-ui/mapping';

const result = await inferWithAdvisor(logs, urlAdvisor('/api/mapping-advice'), { fixed: { traceIdField: 'trace.id' } });
result.config;   // TransformConfig, ready for transformLogs
result.choices;  // per field: path, reason, source ('fixed' | 'heuristic' | 'model')
result.warnings; // includes what the model suggested and why it was rejected
result.sent;     // exactly what was passed to the advisor
```

An advisor is any `({ prompt, schema, profile }, signal?) => Promise<unknown>`, where `signal` is an `AbortSignal` that aborts when the answer is no longer wanted (the element loaded other data, was removed, or the time limit passed; pass `signal` to `inferWithAdvisor` to cancel it yourself), so a request or a model session can stop; it may resolve to an object or to text with a JSON object in it (plain, in a code fence or between sentences). `inferWithAdvisor` never throws for a failing, slow or confused advisor: it returns the heuristic result with a warning.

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
