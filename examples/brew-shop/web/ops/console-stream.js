// Log stream: the last lines the services wrote, as they are on disk (newest at the
// bottom), with just enough colour to see the shape: keys, strings, numbers, null.
import { api, h } from '/dom.js';

const POLL_MS = 1000;
const LINES = 24;
const TOKEN = /("(?:[^"\\]|\\.)*")(\s*:)?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\bnull\b|\btrue\b|\bfalse\b/g;

/** One log line as DOM: tokens become <span class="t-…">, everything is set as text. */
export function highlight(line) {
  const out = h('div', { class: 'log-line' });
  let last = 0;
  for (const m of line.matchAll(TOKEN)) {
    if (m.index > last) out.append(line.slice(last, m.index));
    const kind = m[1] ? (m[2] ? 'key' : 'str') : m[0] === 'null' ? 'nil' : 'num';
    out.append(h('span', { class: `t-${kind}`, text: m[1] ?? m[0] }));
    if (m[2]) out.append(m[2]);
    last = m.index + m[0].length;
  }
  if (last < line.length) out.append(line.slice(last));
  return out;
}

export function startStream({ pre, pause, clear, onClear }) {
  let paused = false;
  let lastKey = '';

  async function poll() {
    if (!paused && !document.hidden) {
      try {
        const lines = await api(`/api/tail?n=${LINES}`);
        const key = `${lines.length}|${lines.at(-1)}`;
        if (key !== lastKey) {
          lastKey = key;
          const pinned = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40; // follow only when already at the bottom
          pre.replaceChildren(...lines.map(highlight));
          if (pinned) pre.scrollTop = pre.scrollHeight;
        }
      } catch { /* the server is not up: keep what is shown */ }
    }
    setTimeout(poll, POLL_MS);
  }

  pause.addEventListener('click', () => {
    paused = !paused;
    pause.setAttribute('aria-pressed', String(paused));
    pause.textContent = paused ? 'Resume' : 'Pause';
  });
  clear.addEventListener('click', async () => {
    if (!confirm('Delete all log files and the order list?')) return;
    await api('/api/logs', { method: 'DELETE' }).catch(() => {});
    lastKey = '';
    pre.replaceChildren();
    onClear?.();
  });
  poll();
}
