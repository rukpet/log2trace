// POST /api/insights-advice: the AI analysis behind the Insights panel. The page posts
// { prompt, schema, brief }; this runs the local `claude -p` CLI with the prompt on stdin and
// answers with the JSON object it returns. The prompt and the brief are never logged.
//
// Local use only: the request must be for localhost, from this server's own pages, as JSON.
// One request at a time: a new one stops the old one. Without `claude` on PATH the route answers
// 501 and the library keeps its rule-based findings.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rm, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, win32 } from 'node:path';

export const MAX_BODY = 512 * 1024;
export const TIMEOUT_MS = 90_000;
const MAX_SCHEMA = 24 * 1024; // the schema is a command line argument; Windows allows about 32,000 characters in all
const MAX_OUTPUT = 2 * 1024 * 1024;
const CLAUDE_ARGS = ['-p', '--tools', '', '--strict-mcp-config', '--no-session-persistence'];

const isFile = path => { try { return statSync(path).isFile(); } catch { return false; } };

/** `claude` on PATH (with the extensions of PATHEXT on Windows) as a command to spawn, or null. */
export function findClaude(env = process.env) {
  const windows = process.platform === 'win32';
  const extensions = windows ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
  for (const dir of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const file = join(dir, `claude${extension.toLowerCase()}`);
      if (isFile(file)) return commandFor(file);
    }
  }
  return null;
}

/**
 * How to start `file`. A Windows .cmd shim that only launches a .js or .exe next to it is unwrapped,
 * so the CLI runs without cmd.exe (and its arguments need no shell quoting); any other .cmd runs through a shell.
 */
function commandFor(file) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) return { file, prefixArgs: [], shell: false };
  try {
    const text = readFileSync(file, 'utf8');
    const script = /"%~?dp0%?\\([^"%]+\.[cm]?js)"/i.exec(text)?.[1];
    if (script && isFile(win32.join(dirname(file), script))) return { file: process.execPath, prefixArgs: [win32.join(dirname(file), script)], shell: false };
    const exe = /"%~?dp0%?\\([^"%]+\.exe)"/i.exec(text)?.[1];
    if (exe && !/node\.exe$/i.test(exe) && isFile(win32.join(dirname(file), exe))) return { file: win32.join(dirname(file), exe), prefixArgs: [], shell: false };
  } catch { /* unreadable shim: let a shell try */ }
  return { file, prefixArgs: [], shell: true };
}

/** The reason a request may not use the route (`{ status, message }`), or null. It spends the user's CLI quota. */
export function refuseReason(req) {
  const host = String(req.headers.host ?? '');
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)) return { status: 403, message: 'Only requests to localhost are answered.' };
  const { origin } = req.headers;
  if (origin !== undefined && origin !== `http://${host}`) return { status: 403, message: 'Only pages of this server may ask.' };
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return { status: 415, message: 'The body must be application/json.' };
  return null;
}

/** Read a body of at most `limit` bytes as text; null when it is larger. */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else if (size - chunk.length <= limit) resolve(null); // the first chunk over the limit: the rest is dropped
    });
    req.on('end', () => resolve(size > limit ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function killTree(child, { sync = false } = {}) {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    const args = ['/pid', String(child.pid), '/t', '/f'];
    if (sync) spawnSync('taskkill', args, { stdio: 'ignore' });
    else spawn('taskkill', args, { stdio: 'ignore' }).on('error', () => {});
  } else { try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }
}

// CLI processes still running. On Windows a child is not stopped when this server exits,
// so they are killed on the way out instead of using quota with nobody waiting.
const running = new Set();
process.on('exit', () => { for (const child of running) killTree(child, { sync: true }); });

/** The first JSON object in text the model may have fenced or wrapped in prose. */
function objectIn(text) {
  const from = text.indexOf('{');
  const to = text.lastIndexOf('}');
  try { return from < 0 ? undefined : JSON.parse(text.slice(from, to + 1)); } catch { return undefined; }
}

/** Run the CLI with `prompt` on stdin; resolves to its output. Rejects with `code` timeout, aborted or failed. */
function runClaude(command, schemaText, prompt, { signal, timeoutMs, spawnFn }) {
  const enforce = !command.shell && schemaText !== '' && schemaText.length <= MAX_SCHEMA;
  const args = [...command.prefixArgs, ...CLAUDE_ARGS, ...(enforce ? ['--output-format', 'json', '--json-schema', schemaText] : [])];
  const cwd = mkdtempSync(join(tmpdir(), 'brew-advice-')); // a folder with no project files for the CLI to read
  return new Promise((resolve, reject) => {
    const fail = (code, message) => reject(Object.assign(new Error(message), { code }));
    const options = { cwd, windowsHide: true, detached: process.platform !== 'win32' };
    let child;
    try {
      child = command.shell ? spawnFn(`"${command.file}" ${CLAUDE_ARGS.map(a => (a === '' ? '""' : a)).join(' ')}`, { ...options, shell: true }) : spawnFn(command.file, args, options);
    } catch (error) { return fail('failed', error.message); }
    running.add(child);
    child.once('close', () => running.delete(child));
    let output = '';
    let settled = false;
    const finish = action => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      action();
    };
    const stop = (code, message) => finish(() => { killTree(child); fail(code, message); });
    const onAbort = () => stop('aborted', 'stopped');
    const timer = setTimeout(() => stop('timeout', `claude did not answer within ${timeoutMs / 1000} seconds`), timeoutMs);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8'); // decode across chunk boundaries, not chunk by chunk
    child.stdout.on('data', chunk => { if (output.length < MAX_OUTPUT) output += chunk; });
    child.stderr.resume();
    child.on('error', error => finish(() => fail('failed', `could not start claude: ${error.message}`)));
    child.on('close', code => finish(() => (code === 0 ? resolve({ output, enforce }) : fail('failed', `claude exited with code ${code}`))));
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  }).finally(() => rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }, () => {})); // a killed process may hold its folder a moment
}

function sendText(res, status, text) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

/**
 * The handler of the route. `find` (the claude command or null), `spawnFn` and `timeoutMs` can be replaced by a test.
 * Returns `{ available, handle(req, res) }`.
 */
export function createAdvice({ find = findClaude, spawnFn = spawn, timeoutMs = TIMEOUT_MS } = {}) {
  let current = null; // the AbortController of the request that runs

  async function handle(req, res) {
    const refused = refuseReason(req);
    if (refused) return sendText(res, refused.status, refused.message);
    let mine = null;
    try {
      const body = await readBody(req, MAX_BODY);
      if (body === null) {
        res.setHeader('connection', 'close');
        res.on('finish', () => req.destroy());
        return sendText(res, 413, 'The request is larger than 512 KB.');
      }
      let request;
      try { request = JSON.parse(body); } catch { request = null; }
      const { prompt, schema } = request ?? {};
      if (typeof prompt !== 'string' || prompt.trim() === '') return sendText(res, 400, 'The body must be JSON with a prompt: { prompt, schema, brief }.');
      const command = find();
      if (!command) return sendText(res, 501, 'claude is not installed on this machine.');
      // Only a valid request replaces the one that runs: a malformed one must not cut it short.
      current?.abort();
      mine = new AbortController();
      current = mine;
      res.on('close', () => { if (!res.writableFinished) mine.abort(); }); // the page went away: stop the CLI
      const schemaText = schema !== null && typeof schema === 'object' && !Array.isArray(schema) ? JSON.stringify(schema) : '';
      const { output, enforce } = await runClaude(command, schemaText, prompt, { signal: mine.signal, timeoutMs, spawnFn });
      let answer;
      if (enforce) { try { answer = JSON.parse(output)?.structured_output; } catch { /* not an envelope */ } } else answer = objectIn(output);
      if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return sendText(res, 502, 'claude did not return an answer in the expected shape.');
      const text = JSON.stringify(answer);
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
      res.end(text);
    } catch (error) {
      if (error.code === 'aborted') return sendText(res, 409, 'A newer request replaced this one.');
      console.error(`insights-advice: ${error.code ?? 'failed'}: ${error.message}`); // never the prompt
      sendText(res, error.code === 'timeout' ? 504 : 502, String(error.message).slice(0, 200));
    } finally {
      if (mine && current === mine) current = null;
    }
  }

  return { available: () => find() !== null, handle };
}
