// Shared, testable parts of the demo server's POST /api/mapping-advice and /api/insights-advice routes (see server.js).
import fs from 'fs';
import path from 'path';

/** Largest schema passed on the command line for `claude` (Windows allows about 32,000 characters in all). */
export const ADVICE_MAX_SCHEMA = 24 * 1024;
/** Maximum character length examined when extracting a JSON object from model text. */
export const ADVICE_MAX_ANSWER = 64 * 1024;

const CLAUDE_ARGS = ['-p', '--tools', '', '--strict-mcp-config', '--no-session-persistence'];
// `agy` omits `-p`/`--print`: in `agy`, `-p` requires a string argument and cannot be combined with
// `--input-format stream-json`, which is the documented headless protocol for reading prompts from stdin.
const AGY_ARGS = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands'];
/**
 * Ephemeral `--settings` written per request for `agy`: `agy` has no `--tools ''`, `--no-session-persistence`,
 * or catch-all deny rule, so this enables `toolPermission: "strict"`, `agentMode: ""`, `allowNonWorkspaceAccess: false`,
 * and `disableSlashCommands: true` while denying every permission class `agy` supports (`command`, `read_file`,
 * `write_file`, `read_url`, `execute_url`, `mcp`). Built-in tools outside those permission classes (`search_web`,
 * `invoke_subagent`, `list_dir`, `find_by_name`, `grep_search`, and `browser_*` internals) remain visible to the model.
 */
export const AGY_LOCKDOWN_SETTINGS = {
  agentMode: '',
  toolPermission: 'strict',
  allowNonWorkspaceAccess: false,
  disableSlashCommands: true,
  permissions: {
    allow: [],
    ask: [],
    deny: [
      'command(*)',
      'read_file(*)',
      'write_file(*)',
      'read_url(*)',
      'execute_url(*)',
      'mcp(*)',
    ],
  },
};
const VALID_PROVIDERS = new Set(['auto', 'claude', 'agy']);
const VALID_MODEL_RE = /^[a-zA-Z0-9._:-]+$/;

/**
 * The features that ask the server for advice. They share one handler (a prompt goes to a CLI and the
 * answer must match the schema); only the names in texts and logs differ.
 * @typedef {'mapping' | 'insights'} AdviceFeature
 * @type {Record<AdviceFeature, { route: string, attribute: string, bodyShape: string, noun: string }>}
 */
export const ADVICE_FEATURES = {
  mapping: {
    route: '/api/mapping-advice',
    attribute: 'mapping-advisor',
    bodyShape: '{ prompt, schema, profile }',
    noun: 'mapping',
  },
  insights: {
    route: '/api/insights-advice',
    attribute: 'insights-advisor',
    bodyShape: '{ prompt, schema, brief }',
    noun: 'insights',
  },
};

/**
 * One advice request at a time. A new request does not wait for the one still running, and is not turned
 * away with a 429: the page that sends it has already given up on the old one (it switched datasets), but
 * the old socket's `close` event may arrive later than the new request. So the new request takes the
 * slot, and the old one is aborted (its CLI process is stopped by whoever listens to its signal).
 */
export function createAdviceSlot() {
  /** @type {AbortController | null} */
  let current = null;
  return {
    /**
     * Take the slot, aborting the request that holds it.
     * @returns {{ signal: AbortSignal, release: () => void }} `release` frees the slot unless a newer request took it.
     */
    acquire() {
      current?.abort(new Error('superseded by a newer request'));
      const controller = new AbortController();
      current = controller;
      return {
        signal: controller.signal,
        release() {
          if (current === controller) current = null;
        },
      };
    },
    /** Whether a request holds the slot. */
    get busy() {
      return current !== null;
    },
  };
}

/**
 * One slot per feature: a request of one feature never aborts a running request of the other.
 * @returns {Record<AdviceFeature, ReturnType<typeof createAdviceSlot>>}
 */
export function createAdviceSlots() {
  return { mapping: createAdviceSlot(), insights: createAdviceSlot() };
}

/**
 * What the server may say about a request body in its log: counts only, never contents.
 * @param {AdviceFeature} feature
 * @param {Record<string, unknown> | null | undefined} body The parsed request body.
 * @returns {string}
 */
export function describeAdviceInput(feature, body) {
  if (feature === 'insights') {
    const brief = /** @type {{ spans?: unknown, findings?: unknown } | null | undefined} */ (body?.brief);
    const spans = Array.isArray(brief?.spans) ? brief.spans.length : undefined;
    const findings = Array.isArray(brief?.findings) ? brief.findings.length : undefined;
    return spans === undefined ? 'no brief' : `brief of ${spans} spans and ${findings ?? 0} findings`;
  }
  const fields = /** @type {{ fields?: unknown } | null | undefined} */ (body?.profile)?.fields;
  const count = Array.isArray(fields) ? fields.length
    : fields !== null && typeof fields === 'object' ? Object.keys(fields).length : undefined;
  return count === undefined ? 'no profile fields' : `${count} fields`;
}

/**
 * `text` cut to `limit` characters, with `…` when it was longer.
 * @param {string} text
 * @param {number} limit
 * @returns {string}
 */
export function truncate(text, limit) {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * The lines to log when a CLI advisor exits with an error. With JSON/stream-json output the reason can
 * be in the output stream while standard error is empty, so both are shown. They stay in the terminal of
 * the server: they can hold paths or tokens that must not go back to a page.
 * @param {'claude' | 'agy'} provider
 * @param {string} stdout
 * @param {string} stderr
 * @param {number} [limit]
 * @returns {string[]}
 */
export function cliFailureLines(provider, stdout, stderr, limit = 2000) {
  const lines = [];
  if (stderr.trim() !== '') lines.push(`${provider} stderr: ${truncate(stderr.trim(), limit)}`);
  if (stdout.trim() !== '') lines.push(`${provider} stdout: ${truncate(stdout.trim(), limit)}`);
  if (lines.length === 0) lines.push(`${provider} printed nothing on standard output or standard error`);
  return lines;
}

/**
 * Parse advisor configuration from CLI arguments (`--advisor <auto|claude|agy>` or `--advisor=<value>`)
 * and environment variables (`ADVICE_PROVIDER`, `AGY_MODEL`). CLI flags take precedence over env vars.
 * @param {readonly string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ ok: true, provider: 'auto' | 'claude' | 'agy', agyModel: string | undefined } | { ok: false, error: string }}
 */
export function parseAdvisorConfig(argv = process.argv.slice(2), env = process.env) {
  /** @type {string | undefined} */
  let rawProvider;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--advisor') {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('-')) {
        return { ok: false, error: 'Missing value for --advisor (expected auto, claude, or agy).' };
      }
      rawProvider = argv[++i];
    } else if (arg.startsWith('--advisor=')) {
      rawProvider = arg.slice('--advisor='.length);
    }
  }
  const source = rawProvider ?? env.ADVICE_PROVIDER ?? 'auto';
  const normalized = source.trim().toLowerCase();
  if (!VALID_PROVIDERS.has(normalized)) {
    return {
      ok: false,
      error: `Invalid advisor "${source}" (expected auto, claude, or agy).`,
    };
  }
  const rawModel = env.AGY_MODEL?.trim() ?? '';
  if (rawModel !== '' && !VALID_MODEL_RE.test(rawModel)) {
    return {
      ok: false,
      error: `Invalid AGY_MODEL "${rawModel}" (allowed characters: letters, digits, ., _, :, -).`,
    };
  }
  return {
    ok: true,
    provider: /** @type {'auto' | 'claude' | 'agy'} */ (normalized),
    agyModel: rawModel === '' ? undefined : rawModel,
  };
}

/**
 * Match a request pathname against the advice routes.
 * @param {string} pathname
 * @returns {{ matched: boolean, provider: 'claude' | 'agy' | null, feature: AdviceFeature | null }}
 */
export function resolveAdviceRoute(pathname) {
  for (const feature of /** @type {AdviceFeature[]} */ (Object.keys(ADVICE_FEATURES))) {
    const { route } = ADVICE_FEATURES[feature];
    if (pathname === route) return { matched: true, provider: null, feature };
    if (pathname === `${route}/claude`) return { matched: true, provider: 'claude', feature };
    if (pathname === `${route}/agy`) return { matched: true, provider: 'agy', feature };
  }
  return { matched: false, provider: null, feature: null };
}

/**
 * Choose which CLI provider handles a request given an optional route override, the server's configured
 * default (`auto`, `claude`, or `agy`), and the binaries found on `PATH`.
 * @param {'claude' | 'agy' | null} requestedProvider
 * @param {'auto' | 'claude' | 'agy'} configuredProvider
 * @param {{ claude: string | null, agy: string | null }} available
 * @param {AdviceFeature} [feature] Names the route and the attribute in the texts; default `mapping`.
 * @returns {{ ok: true, provider: 'claude' | 'agy', file: string } | { ok: false, provider: 'claude' | 'agy' | null, message: string }}
 */
export function selectAdvisorProvider(requestedProvider, configuredProvider, available, feature = 'mapping') {
  const { route, attribute, noun } = ADVICE_FEATURES[feature];
  const target = requestedProvider ?? (configuredProvider === 'auto' ? null : configuredProvider);
  if (target !== null) {
    const file = available[target];
    if (file !== null) return { ok: true, provider: target, file };
    const other = target === 'claude' ? 'agy' : 'claude';
    const hint = available[other] !== null ? ` (${other} is available on ${route}/${other})` : '';
    const installHint = target === 'claude' ? 'Install Claude Code' : 'Install Antigravity CLI (agy)';
    return {
      ok: false,
      provider: target,
      message: `This demo server was asked to use the ${target} command line, and \`${target}\` is not on the PATH of the server.${hint} ${installHint}, or give ${attribute} another URL.`,
    };
  }
  if (available.claude !== null) return { ok: true, provider: 'claude', file: available.claude };
  if (available.agy !== null) return { ok: true, provider: 'agy', file: available.agy };
  return {
    ok: false,
    provider: null,
    message: `This demo server answers ${noun} requests with the \`claude\` or \`agy\` command line, and neither is on the PATH of the server. Install Claude Code or Antigravity CLI, or give ${attribute} another URL.`,
  };
}

/** @param {string} candidate */
function defaultIsFile(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Find an executable on `PATH` (respecting `PATHEXT` on Windows), or `null` when absent.
 * @param {string} name
 * @param {{ env?: Record<string, string | undefined>, platform?: string, isFile?: (p: string) => boolean }} [options]
 * @returns {string | null}
 */
export function findCli(name, options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const isFile = options.isFile ?? defaultIsFile;
  const pathLib = platform === 'win32' ? path.win32 : path.posix;
  const delimiter = platform === 'win32' ? ';' : ':';
  const extensions = platform === 'win32'
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())
    : [''];
  for (const dir of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = pathLib.join(dir, `${name}${extension}`);
      if (isFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Unwrap a Windows `.cmd`/`.bat` shim when it merely launches a Node `.js`/`.mjs`/`.cjs` entrypoint or
 * a bundled `.exe` (skipping `node.exe` itself), so it can be spawned directly without `cmd.exe`.
 * Falls back to `{ file, prefixArgs: [], shell: true }` when no direct target can be resolved.
 * @param {string} file
 * @param {{ platform?: string, execPath?: string, isFile?: (p: string) => boolean, readFile?: (p: string) => string }} [options]
 * @returns {{ file: string, prefixArgs: string[], shell: boolean }}
 */
export function resolveCliCommand(file, options = {}) {
  const platform = options.platform ?? process.platform;
  const isFile = options.isFile ?? defaultIsFile;
  const readFile = options.readFile ?? ((p) => fs.readFileSync(p, 'utf8'));
  const execPath = options.execPath ?? process.execPath;
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) {
    return { file, prefixArgs: [], shell: false };
  }
  const pathLib = path.win32;
  try {
    const content = readFile(file);
    // Check JS entrypoints before `.exe` so standard npm shims that reference `"%dp0%\node.exe"`
    // unwrap to `node <script>` instead of bare `node.exe`.
    const jsTarget = /"%~?dp0%?\\([^"%]+\.[cm]?js)"/i.exec(content)?.[1];
    if (jsTarget !== undefined) {
      const script = pathLib.join(pathLib.dirname(file), jsTarget);
      if (isFile(script)) return { file: execPath, prefixArgs: [script], shell: false };
    }
    const exeTarget = /"%~?dp0%?\\([^"%]+\.exe)"/i.exec(content)?.[1];
    if (exeTarget !== undefined && pathLib.basename(exeTarget).toLowerCase() !== 'node.exe') {
      const exe = pathLib.join(pathLib.dirname(file), exeTarget);
      if (isFile(exe)) return { file: exe, prefixArgs: [], shell: false };
    }
  } catch {}
  return { file, prefixArgs: [], shell: true };
}

/**
 * Encode a prompt as the single NDJSON `user` message expected by `agy --input-format stream-json`.
 * @param {string} prompt
 * @returns {string}
 */
export function formatAgyStdin(prompt) {
  return `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`;
}

/**
 * Build the spawn arguments and schema-enforcement metadata for `claude` or `agy`.
 * Untrusted log schema strings are never placed on a shell command line.
 * @param {'claude' | 'agy'} provider
 * @param {{ file: string, prefixArgs: string[], shell: boolean }} command
 * @param {{ schemaText?: string, schemaFilePath?: string, settingsFilePath?: string, maxSchema?: number, agyModel?: string }} [options]
 * @returns {{ spawnFile: string, spawnArgs: string[], shell: boolean, schemaEnforced: boolean, notEnforcedReason: string }}
 */
export function buildCliInvocation(provider, command, options = {}) {
  const schemaText = options.schemaText ?? '';
  const schemaFilePath = options.schemaFilePath;
  const settingsFilePath = options.settingsFilePath;
  const maxSchema = options.maxSchema ?? ADVICE_MAX_SCHEMA;
  const agyModel = options.agyModel;

  if (provider === 'agy') {
    const args = [...AGY_ARGS];
    if (typeof settingsFilePath === 'string' && settingsFilePath !== '') {
      args.push('--settings', settingsFilePath);
    }
    if (agyModel) args.push('--model', agyModel);
    const schemaEnforced = !command.shell && schemaText !== '' && typeof schemaFilePath === 'string' && schemaFilePath !== '';
    const notEnforcedReason = schemaText === '' ? 'no schema in the request'
      : command.shell ? 'agy runs through a shell'
        : 'no schema file path provided';
    if (schemaEnforced) args.push('--json-schema', schemaFilePath);
    if (command.shell) {
      const settingsPart = typeof settingsFilePath === 'string' && settingsFilePath !== '' ? ' --settings settings.json' : '';
      const modelPart = agyModel ? ` --model ${agyModel}` : '';
      return {
        spawnFile: `"${command.file}" ${AGY_ARGS.join(' ')}${settingsPart}${modelPart}`,
        spawnArgs: [],
        shell: true,
        schemaEnforced: false,
        notEnforcedReason,
      };
    }
    return {
      spawnFile: command.file,
      spawnArgs: [...command.prefixArgs, ...args],
      shell: false,
      schemaEnforced,
      notEnforcedReason,
    };
  }

  const schemaEnforced = !command.shell && schemaText !== '' && schemaText.length <= maxSchema;
  const notEnforcedReason = schemaText === '' ? 'no schema in the request'
    : schemaText.length > maxSchema ? `schema larger than ${maxSchema / 1024} KB`
      : 'claude runs through a shell';
  if (command.shell) {
    return {
      spawnFile: `"${command.file}" ${CLAUDE_ARGS.map((a) => (a === '' ? '""' : a)).join(' ')}`,
      spawnArgs: [],
      shell: true,
      schemaEnforced: false,
      notEnforcedReason,
    };
  }
  const baseArgs = [...command.prefixArgs, ...CLAUDE_ARGS];
  return {
    spawnFile: command.file,
    spawnArgs: schemaEnforced ? [...baseArgs, '--output-format', 'json', '--json-schema', schemaText] : baseArgs,
    shell: false,
    schemaEnforced,
    notEnforcedReason,
  };
}

/**
 * The first JSON object in a text that may be fenced or surrounded by prose; `undefined` if there is none.
 * @param {string} full
 * @param {number} [maxAnswer]
 * @returns {Record<string, unknown> | undefined}
 */
export function extractJsonObject(full, maxAnswer = ADVICE_MAX_ANSWER) {
  /** @param {string} candidate */
  const parse = (candidate) => {
    try {
      const value = JSON.parse(candidate);
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? /** @type {Record<string, unknown>} */ (value)
        : undefined;
    } catch {
      return undefined;
    }
  };
  const text = full.length > maxAnswer ? full.slice(0, maxAnswer) : full;
  const whole = parse(text.trim());
  if (whole) return whole;
  for (const fence of text.matchAll(/```[a-zA-Z]*\s*([\s\S]*?)```/g)) {
    const found = parse(fence[1].trim());
    if (found) return found;
  }
  // One linear pass pairs each '{' with its '}' (outside strings); then a bounded number of pairs is tried.
  /** @type {Array<[number, number]>} */
  const pairs = [];
  /** @type {number[]} */
  const open = [];
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') open.push(i);
    else if (ch === '}' && open.length > 0) pairs.push([/** @type {number} */ (open.pop()), i]);
  }
  pairs.sort((a, b) => a[0] - b[0]);
  for (const [start, end] of pairs.slice(0, 32)) {
    const found = parse(text.slice(start, end + 1));
    if (found) return found;
  }
  return undefined;
}

/**
 * The answer in `claude`'s `--output-format json` envelope, given with `--json-schema`; `undefined` if none.
 * @param {string} output
 * @returns {Record<string, unknown> | undefined}
 */
export function parseClaudeStructuredOutput(output) {
  try {
    const envelope = JSON.parse(output);
    const answer = envelope?.structured_output;
    if (envelope?.is_error === true || answer === null || typeof answer !== 'object' || Array.isArray(answer)) return undefined;
    return /** @type {Record<string, unknown>} */ (answer);
  } catch {
    return undefined;
  }
}

/**
 * Parse `agy --output-format stream-json` NDJSON output and extract the mapping answer from the terminal
 * `result` event (`structured_output` when `schemaEnforced` is true, otherwise JSON from `response`).
 * @param {string} output
 * @param {boolean} schemaEnforced
 * @param {number} [maxAnswer]
 * @returns {{ ok: true, answer: Record<string, unknown> } | { ok: false, error: string, detail?: string }}
 */
export function parseAgyStreamOutput(output, schemaEnforced, maxAnswer = ADVICE_MAX_ANSWER) {
  /** @type {Record<string, unknown> | undefined} */
  let result;
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const event = JSON.parse(trimmed);
      if (
        event !== null
        && typeof event === 'object'
        && !Array.isArray(event)
        && event.event === 'result'
        && event.result !== null
        && typeof event.result === 'object'
        && !Array.isArray(event.result)
      ) {
        result = /** @type {Record<string, unknown>} */ (event.result);
      }
    } catch {}
  }
  if (result === undefined) {
    return { ok: false, error: 'agy did not return a result.' };
  }
  const errorText = typeof result.error === 'string' ? result.error.trim() : '';
  if (result.status !== 'SUCCESS' || errorText !== '') {
    return {
      ok: false,
      error: 'agy returned an error.',
      detail: errorText !== '' ? errorText : String(result.status ?? 'unknown error'),
    };
  }
  if (schemaEnforced) {
    const structured = result.structured_output;
    if (structured !== null && typeof structured === 'object' && !Array.isArray(structured)) {
      return { ok: true, answer: /** @type {Record<string, unknown>} */ (structured) };
    }
    return { ok: false, error: 'agy did not return an answer in the shape of the schema.' };
  }
  if (typeof result.response !== 'string') {
    return { ok: false, error: 'agy did not answer with a JSON object.' };
  }
  const answer = extractJsonObject(result.response, maxAnswer);
  if (answer === undefined) {
    return { ok: false, error: 'agy did not answer with a JSON object.' };
  }
  return { ok: true, answer };
}
