// POST /api/insights-advice (web/advice.js): who may ask, what is refused, and the run of a
// command line that stands in for `claude` (a small Node script), so no model is ever called.
import { strict as assert } from 'node:assert';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createAdvice, MAX_BODY, refuseReason } from '../web/advice.js';

const dir = mkdtempSync(join(tmpdir(), 'brew-advice-test-'));
const fakeCli = join(dir, 'fake-claude.mjs');
// Reads the prompt from stdin like `claude -p`; the prompt picks what the fake does.
writeFileSync(fakeCli, `
let prompt = '';
process.stdin.on('data', d => { prompt += d; });
process.stdin.on('end', () => {
  if (prompt.startsWith('hang')) return setInterval(() => {}, 1000);
  if (prompt.startsWith('fail')) process.exit(3);
  if (prompt.startsWith('prose')) return console.log('Sure! {"summary":"from text","findings":[]} Done.');
  console.log(JSON.stringify({ is_error: false, structured_output: { summary: 'ok: ' + prompt.length, findings: [] } }));
});
`);
const command = { file: process.execPath, prefixArgs: [fakeCli], shell: false };

let server;
let advice;
let port;
const serve = handler => new Promise(resolve => {
  server = http.createServer((req, res) => handler.handle(req, res));
  server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); });
});
// A long timeout: starting node can be slow on a loaded machine. Only the timeout test uses a short one.
before(async () => { advice = createAdvice({ find: () => command, timeoutMs: 15_000 }); await serve(advice); });
after(() => { server?.close(); server?.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); });

/** POST to the route; `headers` replace the defaults. */
function post(body, headers = {}, target = port) {
  return new Promise((resolve, reject) => {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: target, method: 'POST', path: '/api/insights-advice', headers: { 'content-type': 'application/json', ...headers } }, res => {
      let out = '';
      res.on('data', d => { out += d; });
      res.on('end', () => resolve({ status: res.statusCode, text: out }));
    });
    req.on('error', reject);
    req.end(text);
  });
}

test('refuseReason: only localhost hosts, own origin and JSON bodies', () => {
  const ok = { host: 'localhost:4400', 'content-type': 'application/json; charset=utf-8' };
  assert.equal(refuseReason({ headers: ok }), null);
  assert.equal(refuseReason({ headers: { ...ok, host: '127.0.0.1:4400' } }), null);
  assert.equal(refuseReason({ headers: { ...ok, host: '[::1]:4400' } }), null);
  assert.equal(refuseReason({ headers: { ...ok, origin: 'http://localhost:4400' } }), null);
  assert.equal(refuseReason({ headers: { ...ok, host: 'brew.example.com' } }).status, 403, 'a foreign or rebound host');
  assert.equal(refuseReason({ headers: { ...ok, host: 'localhost.evil.com' } }).status, 403);
  assert.equal(refuseReason({ headers: { ...ok, origin: 'http://evil.example' } }).status, 403, 'a page of another site');
  assert.equal(refuseReason({ headers: { ...ok, origin: 'null' } }).status, 403);
  assert.equal(refuseReason({ headers: { ...ok, 'content-type': 'text/plain' } }).status, 415);
  assert.equal(refuseReason({ headers: { host: 'localhost:4400' } }).status, 415, 'no content type');
});

test('the route refuses what the guards refuse, before it reads the body', async () => {
  assert.equal((await post({ prompt: 'x' }, { host: 'evil.example' })).status, 403);
  assert.equal((await post({ prompt: 'x' }, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await post('prompt', { 'content-type': 'text/plain' })).status, 415);
});

test('bad bodies: not JSON, no prompt, too large', async () => {
  assert.equal((await post('{nope')).status, 400);
  assert.equal((await post({ schema: {} })).status, 400);
  assert.equal((await post({ prompt: '  ' })).status, 400);
  const big = await post({ prompt: 'x'.repeat(MAX_BODY + 1024) });
  assert.equal(big.status, 413);
});

test('without claude the route answers 501 with a plain message', async () => {
  const none = http.createServer((req, res) => createAdvice({ find: () => null }).handle(req, res));
  await new Promise(resolve => none.listen(0, '127.0.0.1', resolve));
  try {
    const reply = await post({ prompt: 'x' }, {}, none.address().port);
    assert.equal(reply.status, 501);
    assert.match(reply.text, /claude is not installed/);
  } finally { none.close(); }
});

test('the answer of the schema-enforced run is the structured output', async () => {
  const reply = await post({ prompt: 'hello', schema: { type: 'object' }, brief: {} });
  assert.equal(reply.status, 200);
  assert.deepEqual(JSON.parse(reply.text), { summary: 'ok: 5', findings: [] });
});

test('a failing command is a 502 that does not repeat its output', async () => {
  const reply = await post({ prompt: 'fail', schema: { type: 'object' } });
  assert.equal(reply.status, 502);
  assert.match(reply.text, /exited with code 3/);
});

test('a command that does not answer in time is stopped: 504', async () => {
  const quick = http.createServer((req, res) => createAdvice({ find: () => command, timeoutMs: 800 }).handle(req, res));
  await new Promise(resolve => quick.listen(0, '127.0.0.1', resolve));
  try {
    const started = Date.now();
    const reply = await post({ prompt: 'hang', schema: { type: 'object' } }, {}, quick.address().port);
    assert.equal(reply.status, 504);
    assert.ok(Date.now() - started < 8000);
  } finally { quick.close(); quick.closeAllConnections(); }
});

test('a malformed request does not stop the one that runs', async () => {
  const running = post({ prompt: 'again', schema: { type: 'object' } });
  assert.equal((await post('not json')).status, 400);
  assert.equal((await running).status, 200);
});

test('a newer request supersedes the one that runs', async () => {
  const first = post({ prompt: 'hang', schema: { type: 'object' } });
  await new Promise(r => setTimeout(r, 300));
  const second = await post({ prompt: 'again', schema: { type: 'object' } });
  assert.equal(second.status, 200);
  assert.equal((await first).status, 409);
});
