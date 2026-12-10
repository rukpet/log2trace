// The kitchen consumes the queue the order service publishes to. It answers the
// publisher at once and brews later: the consumer span starts when the message is
// QUEUED, so the wait before a barista picks it up is part of the span.
// The "kitchen backlog" switch makes that wait several seconds.
import { createService, readJson, sendJson } from '../lib/service.js';
import { LEVEL } from '../lib/log.js';
import { portOf } from '../lib/ports.js';
import { pause, rand, SCALE } from '../lib/util.js';

const svc = createService('kitchen');
const BARISTAS = 6;
const WITH_MILK = new Set(['flat-white', 'cappuccino', 'latte', 'mocha', 'matcha']);
const queue = [];
let busy = 0;

svc.raw('POST', '/queue', async (req, res) => {
  const body = await readJson(req);
  const rc = svc.contextOf(req, body.op ?? 'kitchen.brew', 'sub');
  rc.queuedAt = performance.now();
  rc.items = body.items ?? [];
  rc.log(LEVEL.info, 'order queued');
  sendJson(res, 202, { queued: true });

  // Backlog: the message sits in the queue for a few seconds before it is eligible.
  const delay = rc.chaos.has('kitchenBacklog') ? rand(3000, 5000) * SCALE : 0;
  setTimeout(() => { queue.push(rc); pump(); }, delay);
});

function pump() {
  while (busy < BARISTAS && queue.length > 0) {
    busy++;
    brew(queue.shift()).finally(() => { busy--; pump(); });
  }
}

async function brew(rc) {
  let ok = true;
  try {
    rc.log(LEVEL.info, `picked up after ${Math.round(performance.now() - rc.queuedAt)} ms`);
    await rc.span({ op: 'grind', kind: 'int' }, () => pause(60, 140));
    await rc.span({ op: 'extract', kind: 'int' }, () => pause(100, 240));
    if (rc.items.some(i => WITH_MILK.has(i.id))) await rc.span({ op: 'steam-milk', kind: 'int' }, () => pause(60, 150));
    await rc.call('notify', 'notify.send', { orderId: rc.orderId });
    rc.log(LEVEL.info, 'order ready');
  } catch (e) {
    ok = false;
    rc.log(LEVEL.error, `brewing failed: ${e.message}`, { err: { code: e.code ?? 'ERROR' } });
  }
  // Tell the gateway for its order list. This is a status webhook, not part of the trace.
  await fetch(`http://127.0.0.1:${portOf('gateway')}/internal/status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orderId: rc.orderId, ready: ok }),
  }).catch(() => {});
}

svc.listen();
