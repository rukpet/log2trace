/**
 * Name hints for mapping inference: generic vocabulary (trace, service, operation, timestamp, error)
 * that works as a weak prior and a tie-breaker next to what the values say. Names never decide alone.
 *
 * Headless: no DOM, no browser globals.
 */

/** The roles that have name hints: a coarser set than the mapping roles. */
export type HintRole = 'trace' | 'service' | 'name' | 'time' | 'status' | 'lookup';

const HINTS: Record<HintRole, Record<string, number>> = {
  trace: { trace: 1, correlation: 1, corr: 0.8, request: 0.6, req: 0.6, tid: 0.6, session: 0.5, transaction: 0.5, txn: 0.5, activity: 0.4, flow: 0.3 },
  service: { service: 1, microservice: 1, svc: 0.9, application: 0.8, app: 0.7, component: 0.6, program: 0.4, daemon: 0.4, system: 0.4, module: 0.3, logger: 0.3, source: 0.25, process: 0.2 },
  name: { operation: 1, action: 0.9, op: 0.8, method: 0.8, endpoint: 0.7, route: 0.6, span: 0.6, function: 0.6, func: 0.6, event: 0.5, handler: 0.5, command: 0.5, step: 0.4, task: 0.4, activity: 0.4, name: 0.25 },
  time: { time: 1, timestamp: 1, ts: 1, datetime: 1, date: 0.8, occurred: 0.7, created: 0.6, when: 0.6, instant: 0.6, epoch: 0.6, logged: 0.5, at: 0.35 },
  status: { error: 1, errno: 1, err: 0.9, fail: 0.8, failed: 0.8, failure: 0.8, exception: 0.8, fault: 0.7, code: 0.5, status: 0.4, result: 0.3 },
  lookup: { parent: 1, caller: 1, calling: 1, initiating: 1, initiator: 1, invoker: 1, upstream: 0.8, origin: 0.6, from: 0.5, requester: 0.5, source: 0.4, client: 0.3 },
};

/** Words that say a field is something else than the role it resembles (`service.region` is not the service). */
const ANTI: Record<HintRole, readonly string[]> = {
  trace: ['span', 'parent', 'message', 'msg', 'user', 'customer'],
  service: ['region', 'zone', 'version', 'level', 'severity', 'host', 'machine', 'ip', 'port'],
  name: ['id', 'version', 'level', 'severity'],
  time: [],
  status: [],
  lookup: [],
};

/** Values that make a field a log level, which is neither a service nor a span name. */
export const LEVEL_WORDS = new Set([
  'trace', 'debug', 'info', 'information', 'notice', 'warn', 'warning', 'error', 'err', 'fatal',
  'critical', 'crit', 'severe', 'verbose', 'emerg', 'emergency', 'alert', 'panic',
  't', 'd', 'i', 'w', 'e', 'f', 'v', 'c', 'n',
]);

const WORD_BOUNDARY = /[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/;

export function tokensOf(path: string): string[] {
  return path.split(WORD_BOUNDARY).filter(Boolean).map((token) => token.toLowerCase());
}

export function hintOf(tokens: readonly string[], role: HintRole): number {
  const table = HINTS[role];
  let best = 0;
  for (const token of tokens) {
    const weight = table[token];
    if (weight !== undefined && weight > best) best = weight;
  }
  if (best === 0) return 0;
  if (role === 'trace' && tokens.includes('id')) best = Math.min(1, best + 0.15);
  if (ANTI[role].some((word) => tokens.includes(word))) best *= 0.3;
  return best;
}
