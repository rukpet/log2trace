// Local HTTP server for the interactive guide and API documentation
import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import {
  ADVICE_FEATURES,
  ADVICE_MAX_SCHEMA,
  AGY_LOCKDOWN_SETTINGS,
  buildCliInvocation,
  cliFailureLines,
  createAdviceSlots,
  describeAdviceInput,
  extractJsonObject,
  findCli,
  formatAgyStdin,
  parseAdvisorConfig,
  parseAgyStreamOutput,
  parseClaudeStructuredOutput,
  resolveAdviceRoute,
  resolveCliCommand,
  selectAdvisorProvider,
  truncate,
} from './advice-support.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SITE_DIR = path.resolve(__dirname, '..', 'site');
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const rawPort = process.env.PORT !== undefined && process.env.PORT.trim() !== '' ? Number(process.env.PORT) : NaN;
const PORT = Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 3000;
const advisorConfig = parseAdvisorConfig(process.argv.slice(2), process.env);
if (!advisorConfig.ok) {
  console.error(advisorConfig.error);
  console.error('Usage: node demo/scripts/server.js [--advisor auto|claude|agy]');
  process.exit(1);
}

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
// POST /api/mapping-advice{,/claude,/agy} and /api/insights-advice{,/claude,/agy}: example endpoints for
// the `mapping-advisor` and `insights-advisor` attributes. One handler serves both.
//
// Takes the request of the library ({ prompt, schema, profile } or { prompt, schema, brief }), sends the prompt on standard input
// to `claude -p` or `agy --input-format stream-json`, and returns the JSON object in its answer.
// When starting without a shell, both enforce `schema` via `--json-schema` (inline for `claude`,
// temp file for `agy`); otherwise the JSON object is extracted from the text response. No request
// body is logged. In a real page, provide your own URL.
// ---------------------------------------------------------------------------

const ADVICE_MAX_BODY = 512 * 1024;
const ADVICE_TIMEOUT_MS = 90_000;
const ADVICE_MAX_OUTPUT = 2 * 1024 * 1024;
// One request at a time per feature: a new one supersedes (aborts) the one of the same feature still running
// instead of being refused.
const adviceSlots = createAdviceSlots();

/**
 * Whether a request may use the advice route: it spends the developer's CLI quota, so only pages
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

/**
 * A function that writes lines about one feature's advice route (`mapping-advice:` or `insights-advice:`);
 * `failure` sends a line to the error output. Never put the prompt, profile or brief values in a line.
 */
function adviceLogger(feature) {
  return (message, failure = false) => (failure ? logError : log)(`${feature}-advice: ${message}`);
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

/** Answer a request of the advice route with an error text and say why in the terminal. */
function refuseAdvice(res, status, text, say) {
  say(`refused with ${status}: ${text}`);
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

/** Stop a process and what it started (on Windows `.cmd` shims run through cmd.exe, so the tree goes). */
function killTree(child) {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' }).on('error', () => {});
  } else {
    child.kill('SIGKILL');
  }
}

/** Remove a temporary advice working directory after its CLI process exits, retrying on Windows EBUSY. */
function removeTempDir(dir) {
  fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }, () => {});
}

/**
 * Run a CLI advisor (`claude` or `agy`) in `cwd` with the prompt on standard input; resolves to its
 * stdout text. Rejects with an Error whose `code` is `'timeout'`, `'failed'`, `'missing'` when the
 * CLI cannot be started, `'aborted'` when the client closed the request, or `'superseded'` when a
 * newer request took its place (`signal` aborts). `say` writes a line to the terminal (see `adviceLogger`).
 */
function runCliAdvisor(provider, invocation, cwd, prompt, res, signal, say) {
  return new Promise((resolve, reject) => {
    const fail = (code, message) => reject(Object.assign(new Error(message), { code }));
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      removeTempDir(cwd);
    };
    // A newer request already took the place of this one, while its body was still being read.
    if (signal.aborted) {
      cleanup();
      fail('superseded', 'a newer request replaced this one');
      return;
    }
    let child;
    try {
      child = invocation.shell
        ? spawn(invocation.spawnFile, { shell: true, windowsHide: true, cwd })
        : spawn(invocation.spawnFile, invocation.spawnArgs, { windowsHide: true, cwd });
    } catch (error) {
      cleanup();
      fail(error.code === 'ENOENT' ? 'missing' : 'failed', `could not start ${provider}: ${error.message}`);
      return;
    }
    child.once('close', cleanup);
    child.once('error', cleanup);
    let output = '';
    let errors = '';
    let settled = false;
    const done = (action) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
    };
    // The page went away (closed, reloaded): stop the CLI instead of letting it run to the timeout.
    res.on('close', () => {
      if (!res.writableFinished) done(() => { killTree(child); fail('aborted', 'the client closed the request'); });
    });
    // A newer request took the slot: stop this CLI so only one runs and quota is not spent on an unwanted answer.
    signal.addEventListener('abort', () => done(() => { killTree(child); fail('superseded', 'a newer request replaced this one'); }), { once: true });
    const timer = setTimeout(() => done(() => {
      killTree(child);
      fail('timeout', `${provider} did not answer within ${ADVICE_TIMEOUT_MS / 1000} seconds`);
    }), ADVICE_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => { if (output.length < ADVICE_MAX_OUTPUT) output += chunk; });
    child.stderr.on('data', (chunk) => { if (errors.length < 2000) errors += chunk; });
    child.on('error', (error) => done(() => fail(error.code === 'ENOENT' ? 'missing' : 'failed', `could not start ${provider}: ${error.message}`)));
    child.on('close', (code) => done(() => {
      if (code === 0) {
        resolve(output);
        return;
      }
      // stderr and stdout (with JSON/stream-json the error is often on stdout) stay in this terminal.
      for (const line of cliFailureLines(provider, output, errors)) say(line, true);
      fail('failed', `${provider} exited with code ${code}; see the demo server's terminal for details`);
    }));
    child.stdin.on('error', () => {}); // CLI may exit before it has read everything
    child.stdin.end(provider === 'agy' ? formatAgyStdin(prompt) : prompt);
  });
}

/** Handle a request of one advice route; `feature` is `mapping` or `insights` (see `ADVICE_FEATURES`). */
async function handleAdvice(req, res, feature, requestedProvider) {
  const say = adviceLogger(feature);
  const refused = adviceAllowed(req);
  if (refused !== undefined) {
    refuseAdvice(res, refused.includes('application/json') ? 415 : 403, refused, say);
    return;
  }
  // The page may send the next request before the socket of the old one is seen closed (a dataset was
  // switched): the new request supersedes the old one, whose CLI is stopped. This is a single-user
  // demo: any request of the same feature wins, so two pages asking at once take turns failing with 409.
  // The two features have a slot each: asking for insights does not stop a running mapping request.
  const adviceSlot = adviceSlots[feature];
  if (adviceSlot.busy) say('a running request is superseded by a new one');
  const slot = adviceSlot.acquire();
  try {
    await answerAdvice(req, res, slot.signal, feature, requestedProvider, say);
  } finally {
    slot.release();
  }
}

async function answerAdvice(req, res, signal, feature, requestedProvider, say) {
  let body;
  try {
    body = await readBody(req, ADVICE_MAX_BODY);
  } catch {
    refuseAdvice(res, 400, 'The request could not be read.', say);
    return;
  }
  if (body === null) {
    res.setHeader('Connection', 'close');
    refuseAdvice(res, 413, `The request is larger than ${ADVICE_MAX_BODY / 1024} KB.`, say);
    res.on('finish', () => req.destroy());
    return;
  }
  let parsed;
  let prompt;
  let schemaValue;
  try {
    parsed = JSON.parse(body) ?? {};
    ({ prompt, schema: schemaValue } = parsed);
  } catch {
    refuseAdvice(res, 400, `The body must be JSON: ${ADVICE_FEATURES[feature].bodyShape}.`, say);
    return;
  }
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    refuseAdvice(res, 400, 'The body must have a prompt (text).', say);
    return;
  }
  const available = { claude: findCli('claude'), agy: findCli('agy') };
  const selection = selectAdvisorProvider(requestedProvider, advisorConfig.provider, available, feature);
  if (!selection.ok) {
    refuseAdvice(res, 501, selection.message, say);
    return;
  }
  const provider = selection.provider;
  const command = resolveCliCommand(selection.file);
  const schemaText = schemaValue !== null && typeof schemaValue === 'object' && !Array.isArray(schemaValue) ? JSON.stringify(schemaValue) : '';
  const started = Date.now();
  const seconds = () => ((Date.now() - started) / 1000).toFixed(1);
  let cwd;
  let ownedByRunner = false;
  try {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'log2trace-advice-'));
    let settingsFilePath;
    let schemaFilePath;
    if (provider === 'agy') {
      settingsFilePath = path.join(cwd, 'settings.json');
      fs.writeFileSync(settingsFilePath, JSON.stringify(AGY_LOCKDOWN_SETTINGS), 'utf8');
      if (!command.shell && schemaText !== '') {
        schemaFilePath = path.join(cwd, 'schema.json');
        fs.writeFileSync(schemaFilePath, schemaText, 'utf8');
      }
    }
    const invocation = buildCliInvocation(provider, command, {
      schemaText,
      schemaFilePath,
      settingsFilePath,
      maxSchema: ADVICE_MAX_SCHEMA,
      agyModel: advisorConfig.agyModel,
    });
    say(`request (${provider}): ${(Buffer.byteLength(body) / 1024).toFixed(1)} KB, prompt ${prompt.length} characters, ${describeAdviceInput(feature, parsed)}, schema ${invocation.schemaEnforced ? 'enforced' : `not enforced (${invocation.notEnforcedReason})`}`);
    say(`starting ${command.file}${command.prefixArgs.length > 0 ? ` ${command.prefixArgs.join(' ')}` : ''}${invocation.shell ? ' (through a shell)' : ''}`);
    ownedByRunner = true;
    const output = await runCliAdvisor(provider, invocation, cwd, prompt, res, signal, say);
    let answer;
    if (provider === 'claude') {
      answer = invocation.schemaEnforced ? parseClaudeStructuredOutput(output) : extractJsonObject(output);
      if (answer === undefined) {
        const text = invocation.schemaEnforced
          ? 'claude did not return an answer in the shape of the schema.'
          : 'claude did not answer with a JSON object.';
        say(`failed after ${seconds()} s: ${text} Output of claude (first 500 characters): ${output.slice(0, 500)}`, true);
        sendText(res, 502, text);
        return;
      }
    } else {
      const agyResult = parseAgyStreamOutput(output, invocation.schemaEnforced);
      if (!agyResult.ok) {
        if (agyResult.detail) say(`agy error detail: ${truncate(agyResult.detail, 2000)}`, true);
        say(`failed after ${seconds()} s: ${agyResult.error} Output of agy (first 500 characters): ${output.slice(0, 500)}`, true);
        sendText(res, 502, agyResult.error);
        return;
      }
      answer = agyResult.answer;
    }
    say(`answered (${provider}) in ${seconds()} s${invocation.schemaEnforced ? '' : ' (no schema enforced)'}`);
    say(`answer: ${truncate(JSON.stringify(answer), 2000)}`);
    sendJson(res, 200, answer);
  } catch (error) {
    // A closed page is not a failure of the server; the details of a failed CLI are on the line above.
    say(`${error.code ?? 'failed'} after ${seconds()} s: ${error.message}`, error.code !== 'aborted' && error.code !== 'superseded');
    if (error.code === 'aborted') return; // nobody is listening any more
    if (error.code === 'superseded') {
      if (!res.writableEnded) sendText(res, 409, 'A newer request replaced this one.');
      return;
    }
    sendText(res, error.code === 'missing' ? 501 : 502, error.code === 'missing'
      ? `${provider} could not be started on this server.`
      : String(error.message).slice(0, 300));
  } finally {
    if (cwd !== undefined && !ownedByRunner) removeTempDir(cwd);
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
  const adviceRoute = req.method === 'POST' ? resolveAdviceRoute(pathname) : { matched: false, provider: null };
  if (adviceRoute.matched) {
    void handleAdvice(req, res, adviceRoute.feature, adviceRoute.provider);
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
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : PORT;
  console.log(`🚀 Guide server running at http://localhost:${actualPort}`);
  console.log(`📖 Open your browser to explore the interactive guide & playground`);
  const available = { claude: findCli('claude'), agy: findCli('agy') };
  const defaultSelection = selectAdvisorProvider(null, advisorConfig.provider, available);
  const modeLabel = advisorConfig.provider === 'auto' ? 'auto (claude, then agy)' : advisorConfig.provider;
  const routes = `${ADVICE_FEATURES.mapping.route} (mapping-advisor) and ${ADVICE_FEATURES.insights.route} (insights-advisor)`;
  console.log(defaultSelection.ok
    ? `🤖 Default advisor [${modeLabel}] -> ${defaultSelection.provider}: POST ${routes} are available`
    : `⚠️  Default advisor [${modeLabel}] unavailable: POST ${routes} will answer 501`);
  for (const name of ['claude', 'agy']) {
    const file = available[name];
    if (file === null) {
      console.log(`   - ${name}: not found on PATH (POST ${ADVICE_FEATURES.mapping.route}/${name} and ${ADVICE_FEATURES.insights.route}/${name} -> 501)`);
    } else {
      const cmd = resolveCliCommand(file);
      const notes = [];
      if (cmd.shell) notes.push('without schema enforcement (runs through a shell)');
      if (name === 'agy' && advisorConfig.agyModel) notes.push(`model ${advisorConfig.agyModel}`);
      const suffix = notes.length > 0 ? `, ${notes.join(', ')}` : '';
      console.log(`   - ${name}: ${file} (POST ${ADVICE_FEATURES.mapping.route}/${name} and ${ADVICE_FEATURES.insights.route}/${name}${suffix})`);
    }
  }
});
