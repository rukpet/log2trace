// Starts the whole shop: one Node process per service, the shop's web server and the
// ops console's web server (which also collects the logs).
//
//   npm run build                       (the console loads the built library from dist/)
//   node examples/brew-shop/start.js    shop: http://localhost:4000, ops console: http://localhost:4400
//
// BREW_PORT_BASE=5000 moves everything (shop 5000, gateway 5100, others 5101..., ops 5400).
// Ctrl+C stops every process. A test can fork this file and send {type:'stop'}.

import { fork } from 'node:child_process';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allProcesses, portBase, portOf } from './lib/ports.js';
import { newClockAnchor } from './lib/util.js';
import { findClaude } from './web/advice.js';

const here = dirname(fileURLToPath(import.meta.url));
const processes = allProcesses().map(p => ({
  ...p,
  file: p.name === 'shop' || p.name === 'ops' ? join(here, 'web', `${p.name}-server.js`) : join(here, 'services', `${p.name}.js`),
}));
const clock = process.env.BREW_CLOCK ?? newClockAnchor(); // one clock for all processes: see lib/util.js
const children = [];
let stopping = false;

function isFree(port) {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** Prefix every line a child prints with its name. */
function prefixLines(name, stream, target) {
  let pending = '';
  stream.on('data', chunk => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    for (const line of lines) target.write(`[${name.padEnd(10)}] ${line}\n`);
  });
}

function stopAll(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill();
  setTimeout(() => process.exit(code), 200);
}

async function waitHealthy({ name, port }) {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return;
    } catch { /* not listening yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`${name} did not come up on port ${port}`);
}

async function main() {
  for (const { name, port } of processes) {
    if (!(await isFree(port))) {
      console.error(`Port ${port} (${name}) is already in use. Is the shop already running?\n` +
        `Stop the other process, or pick another range: BREW_PORT_BASE=${portBase() + 1000} node examples/brew-shop/start.js`);
      process.exit(1);
    }
  }

  for (const p of processes) {
    const child = fork(p.file, [], { silent: true, env: { ...process.env, BREW_CLOCK: clock } });
    prefixLines(p.name, child.stdout, process.stdout);
    prefixLines(p.name, child.stderr, process.stderr);
    child.on('exit', code => {
      if (stopping) return;
      // On Windows, Ctrl+C reaches the children first (shared console): a child killed by
      // a signal before our SIGINT handler runs is a normal shutdown, not a crash.
      if (code === null) return stopAll(0);
      console.error(`[${p.name}] exited with code ${code}; stopping the shop`);
      stopAll(1);
    });
    children.push(child);
  }

  await Promise.all(processes.map(waitHealthy));
  console.log(`\nShop:         http://localhost:${portOf('shop')}\nOps console:  http://localhost:${portOf('ops')}\nAI analysis:  ${findClaude() ? 'available (claude)' : 'not available (claude is not on PATH)'}\n\nCtrl+C to stop.\n`);
  process.send?.({ type: 'ready' });
}

process.on('SIGINT', () => stopAll());
process.on('SIGTERM', () => stopAll());
process.on('exit', () => children.forEach(child => child.kill()));
process.on('message', message => { if (message?.type === 'stop') stopAll(); });
process.on('disconnect', () => stopAll());

main().catch(e => { console.error(e.message); stopAll(1); });
