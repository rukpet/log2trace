// "Ops switches": the four chaos toggles, Rush hour (about 500 orders, many thousand spans)
// and the nightly settlement batch (the second log source, in the console's other dataset).
import { api, h } from '/dom.js';

/** What each switch does, in terms of what shows up in a trace. */
const SWITCHES = [
  ['slowCard', 'Slow card network', 'The card network takes 2 to 3 s: one long client span under payment.'],
  ['declineCards', 'Decline cards', 'Every payment fails with CARD_DECLINED: error status travels up the trace.'],
  ['flakyInventory', 'Flaky inventory', 'The first stock check fails and is retried: two spans (try 1 and 2) for one call.'],
  ['kitchenBacklog', 'Kitchen backlog', 'Orders wait 3 to 5 s in the queue: a long gap before the kitchen\'s consumer span does any work.'],
];

function switchRow([name, label, help], on, onToggle) {
  const input = h('input', { type: 'checkbox', checked: on });
  input.addEventListener('change', () => onToggle(name, input.checked, input));
  return h('label', { class: 'switch' }, input, h('span', { class: 'track' }),
    h('span', {}, h('span', { class: 'label', text: label }), h('span', { class: 'hint', text: help })));
}

async function renderSwitches(box) {
  const state = await api('/api/shop/chaos').catch(() => ({}));
  box.replaceChildren(...SWITCHES.map(spec => switchRow(spec, state[spec[0]] === true, async (name, value, input) => {
    try { await api('/api/shop/chaos', { method: 'POST', body: { [name]: value } }); } catch { input.checked = !value; }
  })));
}

/** Rush hour button with a progress bar that follows GET /api/shop/rush. */
function rushControl() {
  const bar = h('progress', { max: 1, value: 0, hidden: true });
  const text = h('span', { class: 'hint', text: 'About 500 orders in under a minute: roughly 10 000 spans to browse.' });
  const button = h('button', { class: 'btn', type: 'button', text: 'Rush hour' });
  let timer = null;
  let polling = false;

  const poll = async () => {
    if (polling) return;
    polling = true;
    clearTimeout(timer);
    const s = await api('/api/shop/rush').catch(() => null);
    polling = false;
    if (!s) return;
    bar.hidden = !s.running && s.sent === 0;
    bar.max = s.total || 1;
    bar.value = s.sent;
    if (s.running) {
      button.disabled = true;
      text.textContent = `${s.sent} of ${s.total} orders sent${s.failed ? `, ${s.failed} failed` : ''}`;
      timer = setTimeout(poll, 600);
    } else {
      button.disabled = false;
      if (s.sent > 0) text.textContent = `Rush hour is over: ${s.sent} orders${s.failed ? `, ${s.failed} failed` : ''}. Open the console to browse them.`;
    }
  };
  button.addEventListener('click', async () => {
    button.disabled = true;
    try { await api('/api/shop/rush', { method: 'POST', body: { count: 500 } }); } catch { /* 409: already running, just follow it */ }
    poll();
  });
  poll(); // pick up a rush that was already running when the page opened
  return h('div', { class: 'action' }, h('div', { class: 'action-head' }, h('strong', { text: 'Rush hour' }), button), bar, text);
}

/** Resolves once the run's root step (no parent job) is in the logs, or after 30 s. */
async function waitForRun(run) {
  for (let i = 0; i < 60; i++) {
    const logs = await api(`/api/logs/settlement?run=${encodeURIComponent(run)}`).catch(() => []);
    if (logs.some(rec => rec.run === run && !rec.job?.up)) return;
    await new Promise(r => setTimeout(r, 500));
  }
}

/** Nightly settlement: starts the batch job and links to its traces in the console. */
function settlementControl() {
  const text = h('span', { class: 'hint', text: 'A legacy batch job with its own log format (ids, dd/mm/yyyy times, return codes).' });
  const button = h('button', { class: 'btn', type: 'button', text: 'Run nightly settlement' });
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const { run } = await api('/api/shop/settlement/run', { method: 'POST', body: {} });
      text.textContent = `Run ${run} is running…`;
      // The job writes its root line last, when the whole run is done: link to it only then.
      await waitForRun(run);
      text.replaceChildren(`Run ${run} finished. `,
        h('a', { href: `/console.html#dataset=settlement&corr=${encodeURIComponent(run)}&op=nightly-settlement`, text: 'Open it in the console' }));
    } catch {
      text.textContent = 'Could not start the settlement run.';
    }
    setTimeout(() => { button.disabled = false; }, 1500);
  });
  return h('div', { class: 'action' }, h('div', { class: 'action-head' }, h('strong', { text: 'Batch job' }), button), text);
}

export function startOps({ switches, actions }) {
  renderSwitches(switches);
  actions.replaceChildren(rushControl(), settlementControl());
}
