/**
 * Shared by the tests of the language model advice: the recorded answers under
 * `test/fixtures/advice/`, the demo logs, and a fake advisor that records what it was given.
 *
 * Not a test itself (the runner only picks up `*.test.ts`).
 */

import { readFileSync } from 'node:fs';
import type { LogEntry } from '../../src/core/index.ts';
import { MAPPING_ROLES, type Advisor, type AdvisorRequest, type MappingResult } from '../../src/core/mapping/index.ts';

export function read(relative: string): string {
  return readFileSync(new URL(`../../${relative}`, import.meta.url), 'utf8');
}

export function fixture(name: string): unknown {
  const text = read(`test/fixtures/advice/${name}`);
  return name.endsWith('.json') ? JSON.parse(text) as unknown : text;
}

export const fintech = JSON.parse(read('demo/site/data/fintech-logs.json')) as LogEntry[];
export const logsJson = JSON.parse(read('demo/site/data/legacy-logs.json')) as LogEntry[];

/** An advisor that records what it was given and answers with a recorded answer. */
export function recorded(answer: unknown): Advisor & { requests: AdvisorRequest[] } {
  const requests: AdvisorRequest[] = [];
  const advisor = ((request: AdvisorRequest) => {
    requests.push(request);
    return Promise.resolve(answer);
  }) as Advisor & { requests: AdvisorRequest[] };
  advisor.requests = requests;
  return advisor;
}

export function pathOf(result: MappingResult, role: (typeof MAPPING_ROLES)[number]): string | string[] | null {
  return result.choices[role].path;
}

export function choicePathsOf(result: MappingResult): Record<string, unknown> {
  return Object.fromEntries(MAPPING_ROLES.map((role) => [role, result.choices[role].path]));
}

/** 36 records in 12 traces from 3 users, with personal and secret fields next to the mapping ones. */
export function sensitiveLogs(): LogEntry[] {
  const users = [
    { email: 'alice.smith@corp.com', card: '4111-1111-1111-1111', phone: '+1 555 0100', ip: '10.0.0.12', pass: 'Hunter2!' },
    { email: 'bob@corp.com', card: '5500-0000-0000-0004', phone: '+1 555 0101', ip: '10.0.0.13', pass: 'letmein1' },
    { email: 'carol.jones@corp.com', card: '3400-000000-00009', phone: '+1 555 0102', ip: '10.0.0.14', pass: 'qwerty' },
  ];
  const services = ['api', 'auth', 'db'];
  const logs: LogEntry[] = [];
  for (let t = 0; t < 12; t++) {
    const user = users[t % 3];
    for (let s = 0; s < 3; s++) {
      logs.push({
        ts: new Date(Date.UTC(2026, 0, 1, 0, 0, t, s * 10)).toISOString(),
        traceId: `trace-${t}`, service: services[s], op: ['GET /x', 'login', 'query'][s],
        ...(s > 0 ? { caller: services[s - 1] } : {}),
        user: { email: user.email, card: user.card, phone: user.phone }, clientIp: user.ip, password: user.pass,
        session_token: `tok_${t % 3}a9f`, apiKey: 'sk-live-ABCDEFG12345',
        headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.e30.x' },
        byUser: { [user.email.replace(/\./g, '_')]: 1 },
      } as LogEntry);
    }
  }
  return logs;
}
