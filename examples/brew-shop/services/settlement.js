// The "legacy batch system": a nightly settlement run. It knows nothing about
// correlation ids or services. Each step writes ONE line when it finishes, with its own
// job id and the id of the job above it (job.id / job.up), string timestamps in
// DD/MM/YYYY hh:mm:ss.SSS (UTC), and a return code (rc, 0 = ok).
//   POST /run -> starts a run in the background, answers {run} at once.
import { createService, sendJson } from '../lib/service.js';
import { buildBatchRecord } from '../lib/log.js';
import { pause } from '../lib/util.js';

const svc = createService('settlement');

// The job tree: [id, unit, step, rc, children]. rc 4 = "mismatches found", passed upwards like JCL does.
const JOBS = ['J01', 'LEDGER', 'nightly-settlement', 4, [
  ['J02', 'EXTRACT', 'extract-orders', 0, [
    ['J03', 'EXTRACT', 'read-order-ledger', 0, []],
    ['J04', 'EXTRACT', 'read-refunds', 0, []],
  ]],
  ['J05', 'RECON', 'reconcile', 4, [
    ['J06', 'RECON', 'match-card-batches', 0, []],
    ['J07', 'RECON', 'flag-mismatches', 4, []],
  ]],
  ['J08', 'PAYOUT', 'post-payouts', 0, [
    ['J09', 'PAYOUT', 'post-merchant-payouts', 0, [
      ['J10', 'PAYOUT', 'write-payout-file', 0, []],
      ['J11', 'PAYOUT', 'sftp-upload', 0, []],
    ]],
    ['J12', 'PAYOUT', 'post-fees', 0, []],
  ]],
  ['J13', 'ARCHIVE', 'archive-logs', 0, []],
  ['J14', 'ARCHIVE', 'send-report', 0, []],
]];

async function runJob([id, unit, step, rc, children], run, up) {
  const start = new Date();
  await pause(30, 90);
  for (const child of children) await runJob(child, run, id);
  await pause(40, 160);
  const msg = rc === 0 ? `${step} completed` : `${step} completed with return code ${rc}`;
  svc.logger.append(buildBatchRecord({ run, id, up, start, end: new Date(), unit, step, rc, msg }));
}

let runsStarted = 0;

svc.raw('POST', '/run', (req, res) => {
  const now = new Date();
  // The counter keeps two runs started in the same millisecond apart.
  const run = 'SETL-' + now.toISOString().replace(/\D/g, '').slice(0, 17) + '-' + String(++runsStarted).padStart(2, '0');
  runJob(JOBS, run, '').catch(e => console.error(`run ${run} failed: ${e.message}`));
  sendJson(res, 202, { run });
});

svc.listen();
