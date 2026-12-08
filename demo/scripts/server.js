// Local HTTP server for the interactive guide and API documentation
import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { claudeFailureLines, createAdviceSlot, truncate } from './advice-support.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE_DIR = path.resolve(__dirname, '..', 'site');
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const PORT = Number(process.env.PORT) || 3000;

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const distPath = path.join(ROOT_DIR, 'dist', 'log2trace.js');

function resolveBuildDate() {
  try {
    const mtime = fs.statSync(distPath).mtime;
    return mtime.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  } catch {
    return 'dev';
  }
}

function resolveRequestPath(rawPathname) {
  let pathname;
  try {
    pathname = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }

  if (pathname === '/' || pathname === '' || pathname === '/guide.html') {
    return path.join(SITE_DIR, 'index.html');
  }

  if (pathname === '/api/') {
    return path.join(ROOT_DIR, 'docs', 'index.html');
  }

  if (pathname.startsWith('/api/')) {
    const target = path.resolve(ROOT_DIR, 'docs', pathname.slice('/api/'.length));
    return target.startsWith(path.join(ROOT_DIR, 'docs') + path.sep) ? target : null;
  }

  if (pathname === '/docs/') {
    return path.join(ROOT_DIR, 'docs', 'index.html');
  }

  if (pathname.startsWith('/dist/') || pathname.startsWith('/docs/')) {
    const target = path.resolve(ROOT_DIR, pathname.slice(1));
    return target.startsWith(ROOT_DIR + path.sep) ? target : null;
  }

  const target = path.resolve(SITE_DIR, pathname.slice(1));
  return target === SITE_DIR || target.startsWith(SITE_DIR + path.sep) ? target : null;
}

// ---------------------------------------------------------------------------
// POST /api/mapping-advice: an example endpoint for the `mapping-advisor` attribute.
//
// Takes the request of the library ({ prompt, schema, profile }), gives the prompt to `claude -p` on
// standard input and returns the JSON object in its answer. The schema goes to `--json-schema`, so the
// answer has its shape; that argument is passed only when claude starts without a shell (on Windows the
// claude.exe behind the npm shim), otherwise the answer is read from the text. No request body is
// logged. In a real page, provide your own URL.
// ---------------------------------------------------------------------------

const ADVICE_PATH = '/api/mapping-advice';
const ADVICE_MAX_BODY = 512 * 1024;
const ADVICE_TIMEOUT_MS = 90_000;
const ADVICE_MAX_OUTPUT = 2 * 1024 * 1024;
// Constant arguments: print mode, no tools (the model only answers), no MCP servers, nothing written to the
// session history. It runs in an empty temporary folder, so no project settings or CLAUDE.md are loaded.
const CLAUDE_ARGS = ['-p', '--tools', '', '--strict-mcp-config', '--no-session-persistence'];
const ADVICE_MAX_ANSWER = 64 * 1024;
// One request at a time: a new one supersedes (aborts) the one still running instead of being refused.
const adviceSlot = createAdviceSlot();

/**
 * Whether a request may use the advice route: it spends the developer's `claude` quota, so only pages
 * served from this machine may call it. The Host must be a loopback name (this also defeats DNS
 * rebinding), a browser's Origin must be the same host, and the body must be JSON, which makes a
 * cross-site browser request send a preflight that this server does not answer.
 */
function adviceAllowed(req) {
  const host = String(req.headers.host ?? '');
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)) return 'This route only answers requests to localhost.';
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${host}`) return 'This route only answers pages served by this server.';
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return 'The body must be sent as application/json.';
  return undefined;
}

/** Local time as HH:MM:SS, the start of every log line, so a line can be matched to what happened in the browser. */
function time() {
  return new Date().toTimeString().slice(0, 8);
}

function log(message) {
  console.log(`${time()} ${message}`);
}

function logError(message) {
  console.error(`${time()} ${message}`);
}

/** A line about the advice route; `failure` goes to the error output. Never put the prompt or profile values in it. */
function adviceLog(message, failure = false) {
  (failure ? logError : log)(`mapping-advice: ${message}`);
}

/** How many fields the request's profile lists (`profile.fields`, an array or an object), or `undefined`. */
function countFields(profile) {
  const fields = profile?.fields;
  if (Array.isArray(fields)) return fields.length;
  return fields !== null && typeof fields === 'object' ? Object.keys(fields).length : undefined;
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

/** Answer a request of the advice route with an error text and say why in the terminal. */
function refuseAdvice(res, status, text) {
  adviceLog(`refused with ${status}: ${text}`);
  sendText(res, status, text);
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

/** Read a request body as text; `null` when it is larger than `limit` bytes (the rest is dropped). */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) {
        // Answer now instead of reading the rest; the caller closes the connection.
        tooLarge = true;
        resolve(null);
      } else {
        chunks.push(chunk);
      }
    });
    req.on('end', () => { if (!tooLarge) resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

/** The file to run for `claude`: the first match on PATH (with the Windows extensions), or `null`. */
function findClaude() {
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())
    : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = path.join(dir, `claude${extension}`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return null;
}

/**
 * How to start `claude` without a shell: the npm shim `claude.cmd` on Windows only runs a `claude.exe`
 * next to it, which can be started directly. `shell` is true when no such program is found.
 */
function claudeCommand(file) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) return { file, shell: false };
  try {
    const target = /"%~?dp0%?\\([^"%]+\.exe)"/i.exec(fs.readFileSync(file, 'utf8'))?.[1];
    if (target !== undefined) {
      const exe = path.join(path.dirname(file), target);
      if (fs.statSync(exe).isFile()) return { file: exe, shell: false };
    }
  } catch {}
  return { file, shell: true };
}

/** Largest schema passed on the command line (Windows allows about 32,000 characters in all). */
const ADVICE_MAX_SCHEMA = 24 * 1024;

/** Stop a process and what it started (on Windows `claude.cmd` runs through cmd.exe, so the tree goes). */
function killTree(child) {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' }).on('error', () => {});
  } else {
    child.kill('SIGKILL');
  }
}

/**
 * Run `claude -p` with the prompt on standard input; resolves to its output text. With `schema` (JSON
 * text), claude must answer in that shape and prints a JSON envelope with `structured_output`. Rejects
 * with an Error whose `code` is `'timeout'` or `'failed'`, `'missing'` when `claude` cannot be started, `'aborted'` when the
 * client closed the request and `'superseded'` when a newer request took its place (`signal` aborts).
 */
function runClaude(command, prompt, res, schema, signal) {
  return new Promise((resolve, reject) => {
    const fail = (code, message) => reject(Object.assign(new Error(message), { code }));
    // A newer request already took the place of this one, while its body was still being read.
    if (signal.aborted) {
      fail('superseded', 'a newer mapping request replaced this one');
      return;
    }
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'log2trace-advice-'));
    // Through a shell (a .cmd with no program next to it) the command line is built from constants only,
    // so the schema, which holds paths from the logs, is passed only when no shell is involved.
    const child = command.shell
      ? spawn(`"${command.file}" ${CLAUDE_ARGS.map((a) => (a === '' ? '""' : a)).join(' ')}`, { shell: true, windowsHide: true, cwd })
      : spawn(command.file, schema === undefined ? CLAUDE_ARGS : [...CLAUDE_ARGS, '--output-format', 'json', '--json-schema', schema], { windowsHide: true, cwd });
    let output = '';
    let errors = '';
    let settled = false;
    const done = (action) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fs.rm(cwd, { recursive: true, force: true }, () => {});
      action();
    };
    // The page went away (closed, reloaded): stop claude instead of letting it run to the timeout.
    res.on('close', () => {
      if (!res.writableFinished) done(() => { killTree(child); fail('aborted', 'the client closed the request'); });
    });
    // A newer request took the slot: stop this claude, so only one runs and the quota is not spent on an answer nobody wants.
    signal.addEventListener('abort', () => done(() => { killTree(child); fail('superseded', 'a newer mapping request replaced this one'); }), { once: true });
    const timer = setTimeout(() => done(() => {
      killTree(child);
      fail('timeout', `claude did not answer within ${ADVICE_TIMEOUT_MS / 1000} seconds`);
    }), ADVICE_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => { if (output.length < ADVICE_MAX_OUTPUT) output += chunk; });
    child.stderr.on('data', (chunk) => { if (errors.length < 2000) errors += chunk; });
    child.on('error', (error) => done(() => fail(error.code === 'ENOENT' ? 'missing' : 'failed', `could not start claude: ${error.message}`)));
    child.on('close', (code) => done(() => {
      if (code === 0) {
        resolve(output);
        return;
      }
      // stderr and stdout (with --output-format json the error envelope is on stdout) stay in this terminal.
      for (const line of claudeFailureLines(output, errors)) adviceLog(line, true);
      fail('failed', `claude exited with code ${code}; see the demo server's terminal for details`);
    }));
    child.stdin.on('error', () => {}); // claude may exit before it has read everything
    child.stdin.end(prompt);
  });
}

/** The first JSON object in a text that may be fenced or surrounded by prose; `undefined` if there is none. */
function extractJsonObject(full) {
  const parse = (candidate) => {
    try {
      const value = JSON.parse(candidate);
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const text = full.length > ADVICE_MAX_ANSWER ? full.slice(0, ADVICE_MAX_ANSWER) : full;
  const whole = parse(text.trim());
  if (whole) return whole;
  for (const fence of text.matchAll(/```[a-zA-Z]*\s*([\s\S]*?)```/g)) {
    const found = parse(fence[1].trim());
    if (found) return found;
  }
  // One linear pass pairs each '{' with its '}' (outside strings); then a bounded number of pairs is tried.
  const pairs = [];
  const open = [];
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') open.push(i);
    else if (ch === '}' && open.length > 0) pairs.push([open.pop(), i]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  for (const [start, end] of pairs.slice(0, 32)) {
    const found = parse(text.slice(start, end + 1));
    if (found) return found;
  }
  return undefined;
}

/** The answer in claude's `--output-format json` envelope, given with `--json-schema`; `undefined` if none. */
function structuredOutput(output) {
  try {
    const envelope = JSON.parse(output);
    const answer = envelope?.structured_output;
    if (envelope?.is_error === true || answer === null || typeof answer !== 'object' || Array.isArray(answer)) return undefined;
    return answer;
  } catch {
    return undefined;
  }
}

async function handleMappingAdvice(req, res) {
  const refused = adviceAllowed(req);
  if (refused !== undefined) {
    refuseAdvice(res, refused.includes('application/json') ? 415 : 403, refused);
    return;
  }
  // The page may send the next request before the socket of the old one is seen closed (a dataset was
  // switched): the new request supersedes the old one, whose claude is stopped. This is a single-user
  // demo: any request wins, so two pages asking at once take turns failing with 409.
  if (adviceSlot.busy) adviceLog('a running request is superseded by a new one');
  const slot = adviceSlot.acquire();
  try {
    await answerMappingAdvice(req, res, slot.signal);
  } finally {
    slot.release();
  }
}

async function answerMappingAdvice(req, res, signal) {
  let body;
  try {
    body = await readBody(req, ADVICE_MAX_BODY);
  } catch {
    refuseAdvice(res, 400, 'The request could not be read.');
    return;
  }
  if (body === null) {
    res.setHeader('Connection', 'close');
    refuseAdvice(res, 413, `The request is larger than ${ADVICE_MAX_BODY / 1024} KB.`);
    res.on('finish', () => req.destroy());
    return;
  }
  let prompt;
  let schemaValue;
  let profile;
  try {
    ({ prompt, schema: schemaValue, profile } = JSON.parse(body) ?? {});
  } catch {
    refuseAdvice(res, 400, 'The body must be JSON: { prompt, schema, profile }.');
    return;
  }
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    refuseAdvice(res, 400, 'The body must have a prompt (text).');
    return;
  }
  const file = findClaude();
  if (file === null) {
    refuseAdvice(res, 501, 'This demo server answers mapping requests with the claude command line, and `claude` is not on the PATH of the server. Install Claude Code, or give mapping-advisor another URL.');
    return;
  }
  const command = claudeCommand(file);
  // The schema of the request makes claude answer in its shape (every role an enum of the real paths).
  const schemaText = schemaValue !== null && typeof schemaValue === 'object' && !Array.isArray(schemaValue) ? JSON.stringify(schemaValue) : '';
  const schema = !command.shell && schemaText !== '' && schemaText.length <= ADVICE_MAX_SCHEMA ? schemaText : undefined;
  const notEnforced = schemaText === '' ? 'no schema in the request'
    : schemaText.length > ADVICE_MAX_SCHEMA ? `schema larger than ${ADVICE_MAX_SCHEMA / 1024} KB`
      : 'claude runs through a shell';
  const fields = countFields(profile);
  adviceLog(`request: ${(Buffer.byteLength(body) / 1024).toFixed(1)} KB, prompt ${prompt.length} characters, ${fields === undefined ? 'no profile fields' : `${fields} fields`}, schema ${schema === undefined ? `not enforced (${notEnforced})` : 'enforced'}`);
  adviceLog(`starting ${command.file}${command.shell ? ' (through a shell)' : ''}`);
  const started = Date.now();
  const seconds = () => ((Date.now() - started) / 1000).toFixed(1);
  try {
    const output = await runClaude(command, prompt, res, schema, signal);
    const answer = schema === undefined ? extractJsonObject(output) : structuredOutput(output);
    if (answer === undefined) {
      const text = schema === undefined ? 'claude did not answer with a JSON object.' : 'claude did not return an answer in the shape of the schema.';
      adviceLog(`failed after ${seconds()} s: ${text} Output of claude (first 500 characters): ${output.slice(0, 500)}`, true);
      sendText(res, 502, text);
      return;
    }
    adviceLog(`answered in ${seconds()} s${schema === undefined ? ' (no schema enforced)' : ''}`);
    adviceLog(`answer: ${truncate(JSON.stringify(answer), 2000)}`);
    sendJson(res, 200, answer);
  } catch (error) {
    // A closed page is not a failure of the server; the details of a failed claude are on the line above.
    adviceLog(`${error.code ?? 'failed'} after ${seconds()} s: ${error.message}`, error.code !== 'aborted' && error.code !== 'superseded');
    if (error.code === 'aborted') return; // nobody is listening any more
    if (error.code === 'superseded') {
      if (!res.writableEnded) sendText(res, 409, 'A newer mapping request replaced this one.');
      return;
    }
    sendText(res, error.code === 'missing' ? 501 : 502, error.code === 'missing'
      ? 'claude could not be started on this server.'
      : String(error.message).slice(0, 300));
  }
}

const server = http.createServer((req, res) => {
  const rawUrl = req.url ?? '/';
  const sepIdx = rawUrl.search(/[?#]/);
  const pathname = sepIdx === -1 ? rawUrl : rawUrl.slice(0, sepIdx);
  const suffix = sepIdx === -1 ? '' : rawUrl.slice(sepIdx);

  // one line per request, when its response is done (also covers the advice route)
  const requestStarted = Date.now();
  res.on('finish', () => log(`${req.method} ${pathname} ${res.statusCode} ${Date.now() - requestStarted} ms`));
  res.on('close', () => {
    if (!res.writableFinished) log(`${req.method} ${pathname} closed by client after ${Date.now() - requestStarted} ms`);
  });

  // before the /api/ paths below, which serve the generated documentation for GET
  if (req.method === 'POST' && pathname === ADVICE_PATH) {
    void handleMappingAdvice(req, res);
    return;
  }

  if (pathname === '/api' || pathname === '/docs') {
    res.writeHead(301, { Location: `${pathname}/${suffix}` });
    res.end();
    return;
  }

  let actualPath = resolveRequestPath(pathname);

  if (!actualPath) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 - Forbidden');
    return;
  }

  try {
    if (fs.existsSync(actualPath) && fs.statSync(actualPath).isDirectory()) {
      actualPath = path.join(actualPath, 'index.html');
    }
  } catch {}

  const extname = path.extname(actualPath);
  const contentType = contentTypes[extname] || 'text/plain; charset=utf-8';

  fs.readFile(actualPath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 - File not found');
      } else {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('500 - Internal server error');
      }
      return;
    }

    let body = content;
    if (extname === '.html') {
      body = content.toString().replace(/__BUILD_DATE__/g, resolveBuildDate());
    }
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(body);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Guide server running at http://localhost:${PORT}`);
  console.log(`📖 Open your browser to explore the interactive guide & playground`);
  const claude = findClaude();
  console.log(claude === null
    ? '⚠️  claude was not found on the PATH: POST /api/mapping-advice will answer 501'
    : `🤖 claude found on the PATH (${claude}): POST /api/mapping-advice is available${claudeCommand(claude).shell ? ', without schema enforcement (runs through a shell)' : ''}`);
});
