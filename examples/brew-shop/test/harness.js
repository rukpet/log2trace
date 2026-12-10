// Starts the whole shop (start.js) on a free port range with its own log folder.
import { fork } from 'node:child_process';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const brewShop = join(dirname(fileURLToPath(import.meta.url)), '..');
export const sleep = ms => new Promise(r => setTimeout(r, ms));

const isFree = port => new Promise(resolve => {
  const probe = net.createServer();
  probe.once('error', () => resolve(false));
  probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
});

/** A base number whose web port, gateway port and service ports are all free. */
async function findFreeBase() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 20000 + Math.floor(Math.random() * 25000);
    const ports = [base, ...Array.from({ length: 12 }, (_, i) => base + 100 + i)];
    if ((await Promise.all(ports.map(isFree))).every(Boolean)) return base;
  }
  throw new Error('no free port range found');
}

export async function waitFor(check, { timeout = 15000, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

/** Start the shop. Delays are scaled down so a whole order takes a fraction of a second. */
export async function startShop({ scale = 0.2 } = {}) {
  const base = await findFreeBase();
  const logDir = mkdtempSync(join(tmpdir(), 'brew-logs-'));
  const child = fork(join(brewShop, 'start.js'), [], {
    silent: true,
    env: { ...process.env, BREW_PORT_BASE: String(base), BREW_LOG_DIR: logDir, BREW_DELAY_SCALE: String(scale) },
  });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });

  const exited = new Promise(resolve => child.once('exit', resolve));
  let startTimer;
  await Promise.race([
    new Promise(resolve => child.on('message', m => m?.type === 'ready' && resolve())),
    exited.then(() => { throw new Error(`shop exited early:\n${output}`); }),
    new Promise((_, reject) => { startTimer = setTimeout(() => reject(new Error(`shop did not start:\n${output}`)), 20000); }),
  ]).catch(async e => { child.kill(); throw e; }).finally(() => clearTimeout(startTimer));

  const shop = {
    base,
    logDir,
    web: path => `http://127.0.0.1:${base}${path}`,
    /** JSON call through the web server's proxy to the gateway (/api/shop/...). */
    async shop(path, init = {}) {
      const res = await fetch(shop.web(`/api/shop${path}`), {
        ...init,
        headers: { 'content-type': 'application/json' },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
      });
      return { status: res.status, body: await res.json() };
    },
    async stop() {
      child.send({ type: 'stop' });
      await Promise.race([exited, sleep(3000)]);
      child.kill();
      rmSync(logDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
  return shop;
}
