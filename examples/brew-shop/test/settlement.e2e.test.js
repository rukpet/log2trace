// The legacy batch system: explicit ids, string timestamps, return codes.
import { strict as assert } from 'node:assert';
import { after, before, test } from 'node:test';
import { SETTLEMENT_MAPPING } from '../web/ops/mappings.js';
import { describeSpans, loadTransform, readLogs } from './tree.js';
import { startShop, waitFor } from './harness.js';

let shop;
let transform;

before(async () => {
  transform = await loadTransform();
  shop = await startShop();
});
after(() => shop?.stop());

test('a settlement run builds the expected job tree', async () => {
  const reply = await shop.ops('/settlement/run', { method: 'POST' });
  assert.equal(reply.status, 202);
  const run = reply.body.run;

  // The root job logs last, so its line means the run is complete.
  const lines = await waitFor(() => {
    const found = readLogs(shop.logDir, { settlement: true }).filter(l => l.run === run);
    return found.some(l => l.job.id === 'J01') && found;
  }, { what: 'the settlement run' });
  assert.equal(lines.length, 14);
  assert.ok(lines.every(l => !('ctx' in l) && !('@t' in l)), 'no correlation fields, no epoch time');
  assert.match(lines[0].when, /^\d\d\/\d\d\/\d{4} \d\d:\d\d:\d\d\.\d{3}$/);

  const spans = describeSpans(transform(lines, SETTLEMENT_MAPPING));
  assert.equal(spans.length, 14);
  const parents = Object.fromEntries(spans.map(s => [s.id, s.parent]));
  assert.deepEqual(parents, {
    'LEDGER/nightly-settlement': null,
    'EXTRACT/extract-orders': 'LEDGER/nightly-settlement',
    'EXTRACT/read-order-ledger': 'EXTRACT/extract-orders',
    'EXTRACT/read-refunds': 'EXTRACT/extract-orders',
    'RECON/reconcile': 'LEDGER/nightly-settlement',
    'RECON/match-card-batches': 'RECON/reconcile',
    'RECON/flag-mismatches': 'RECON/reconcile',
    'PAYOUT/post-payouts': 'LEDGER/nightly-settlement',
    'PAYOUT/post-merchant-payouts': 'PAYOUT/post-payouts',
    'PAYOUT/write-payout-file': 'PAYOUT/post-merchant-payouts',
    'PAYOUT/sftp-upload': 'PAYOUT/post-merchant-payouts',
    'PAYOUT/post-fees': 'PAYOUT/post-payouts',
    'ARCHIVE/archive-logs': 'LEDGER/nightly-settlement',
    'ARCHIVE/send-report': 'LEDGER/nightly-settlement',
  });
  // rc 4 (mismatches) is an error on the step and the jobs above it
  assert.deepEqual(spans.filter(s => s.error).map(s => s.id).sort(),
    ['LEDGER/nightly-settlement', 'RECON/flag-mismatches', 'RECON/reconcile']);

  // string timestamps parse, and `done` gives every step a real duration inside its parent.
  // (Not compared with the wall clock: the library reads "10/12/2026 ..." as MM/DD in local
  // time whenever the day is <= 12, which shifts the whole run but not the relative times.)
  const byId = Object.fromEntries(spans.map(s => [s.id, s]));
  for (const s of spans.filter(x => x.parent)) {
    const parent = byId[s.parent];
    assert.ok(s.start >= parent.start && s.end <= parent.end, `${s.id} lies inside ${s.parent}`);
  }
  assert.ok(spans.every(s => s.end - s.start >= 1_000_000n));

  // the collector serves the whole run for the settlement dataset only
  const served = await (await fetch(shop.opsWeb('/api/logs?dataset=settlement&unit=RECON'))).json();
  assert.equal(served.length, 14);
  // the console's form: dataset in the path, so the library can append "?filters"
  assert.equal((await (await fetch(shop.opsWeb('/api/logs/settlement?unit=RECON'))).json()).length, 14);
  assert.deepEqual(await (await fetch(shop.opsWeb('/api/logs'))).json(), []);
  const future = new Date(Date.now() + 3_600_000).toISOString();
  assert.deepEqual(await (await fetch(shop.opsWeb(`/api/logs?dataset=settlement&whenFrom=${future}`))).json(), []);
});
