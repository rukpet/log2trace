// The status strip above the element: what is loaded (from `trace-loaded`), how long it took,
// and whether auto-refresh is on.
import { duration, h } from '/dom.js';

export function createStatus(root) {
  const summary = h('span', { class: 'status-main', text: 'No data yet' });
  const detail = h('span', { class: 'muted' });
  const live = h('span', { class: 'pill live', hidden: true, text: 'Auto-refresh' });
  root.replaceChildren(summary, detail, h('span', { class: 'spacer' }), live);

  let startedAt = performance.now();
  let lines = 0;

  return {
    /** A load starts (ours, or a server-side filter change the element is about to fetch). */
    loading() { startedAt = performance.now(); lines = 0; summary.classList.remove('bad'); },
    fetched(count) { lines = count; },
    /** `trace-loaded`: spans and traces on screen. Traces are counted from the spans themselves. */
    loaded(index) {
      const traces = new Set(index.ordered.map(s => s.span.traceId)).size;
      const took = performance.now() - startedAt;
      summary.classList.remove('bad');
      summary.textContent = `${index.size.toLocaleString()} spans in ${traces.toLocaleString()} trace${traces === 1 ? '' : 's'}`;
      detail.textContent = `loaded in ${duration(took)}${lines ? ` · ${lines.toLocaleString()} log lines` : ''} · ${new Date().toLocaleTimeString()}`;
    },
    failed(message) { summary.classList.add('bad'); summary.textContent = message; detail.textContent = ''; },
    setLive(on) { live.hidden = !on; },
  };
}
