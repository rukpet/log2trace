// Operational controls: fault-injection toggles, the load test (about 500 orders) and the
// settlement job (the second log source, shown on the Batch jobs page). They talk to the
// gateway through this server's /api/ops proxy.
import { api, h } from '/dom.js';

/** [switch name, label, short note]. The names are the gateway's. */
const FAULTS = [
  ['slowCard', 'Slow card network', 'payment +2–3 s'],
  ['declineCards', 'Decline cards', 'every payment fails'],
  ['flakyInventory', 'Flaky inventory', 'first stock check fails'],
  ['kitchenBacklog', 'Kitchen backlog', 'queue +3–5 s'],
];

function faultRow([name, label, note], on, onToggle) {
  const input = h('input', { type: 'checkbox', checked: on });
  input.addEventListener('change', () => onToggle(name, input.checked, input));
  return h('label', { class: 'switch' }, input, h('span', { class: 'track' }),
    h('span', {}, h('span', { class: 'label', text: label }), h('span', { class: 'hint', text: note })));
}

async function renderFaults(box) {
  const state = await api('/api/ops/chaos').catch(() => ({}));
  box.replaceChildren(...FAULTS.map(spec => faultRow(spec, state[spec[0]] === true, async (name, value, input) => {
    try { await api('/api/ops/chaos', { method: 'POST', body: { [name]: value } }); } catch { input.checked = !value; }
  })));
}

/** Load test button with a progress bar that follows GET /api/ops/rush. */
function loadTest() {
  const bar = h('progress', { max: 1, value: 0, hidden: true });
  const text = h('span', { class: 'hint', text: '500 orders' });
  const button = h('button', { class: 'btn', type: 'button', text: 'Load test' });
  let timer = null;
  let polling = false;

  const failed = s => (s.failed ? `, ${s.failed} failed` : '');
  const poll = async () => {
    if (polling) return;
    polling = true;
    clearTimeout(timer);
    const s = await api('/api/ops/rush').catch(() => null);
    polling = false;
    if (!s) return;
    bar.hidden = !s.running && s.sent === 0;
    bar.max = s.total || 1;
    bar.value = s.sent;
    if (s.running) {
      button.disabled = true;
      text.textContent = `${s.sent} / ${s.total} orders${failed(s)}`;
      timer = setTimeout(poll, 600);
    } else {
      button.disabled = false;
      if (s.sent > 0) text.textContent = `Done: ${s.sent} orders${failed(s)}`;
    }
  };
  button.addEventListener('click', async () => {
    button.disabled = true;
    try { await api('/api/ops/rush', { method: 'POST', body: { count: 500 } }); } catch { /* 409: already running, just follow it */ }
    poll();
  });
  poll(); // pick up a run that was already going when the page opened
  return h('div', { class: 'action' }, h('div', { class: 'action-head' }, h('strong', { text: 'Load test' }), button), bar, text);
}

/** Resolves once the run's root step (no parent job) is in the logs, or after 30 s. */
async function waitForRun(run) {
  for (let i = 0; i < 60; i++) {
    const logs = await api(`/api/logs/settlement?run=${encodeURIComponent(run)}`).catch(() => []);
    if (logs.some(rec => rec.run === run && !rec.job?.up)) return;
    await new Promise(r => setTimeout(r, 500));
  }
}

/** Settlement job: starts the batch and, when it is done, links to its trace on the Batch jobs page. */
function settlementJob() {
  const text = h('span', { class: 'hint' });
  const button = h('button', { class: 'btn', type: 'button', text: 'Run settlement job' });
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const { run } = await api('/api/ops/settlement/run', { method: 'POST', body: {} });
      text.textContent = `${run} running…`;
      // The job writes its root line last, when the whole run is done: link to it only then.
      await waitForRun(run);
      text.replaceChildren(`${run} finished · `,
        h('a', { href: `/jobs#corr=${encodeURIComponent(run)}&op=nightly-settlement`, text: 'Open' }));
    } catch {
      text.textContent = 'Could not start the job.';
    }
    setTimeout(() => { button.disabled = false; }, 1500);
  });
  return h('div', { class: 'action' }, h('div', { class: 'action-head' }, h('strong', { text: 'Settlement' }), button), text);
}

export function startControls({ switches, actions }) {
  renderFaults(switches);
  actions.replaceChildren(loadTest(), settlementJob());
}
