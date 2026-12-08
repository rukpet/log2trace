/**
 * Synthetic log file that is ONE transaction (no real data): a constant, id-shaped transaction field
 * under a neutral name, and a caller-account field with a few values in uneven groups that splits
 * the records into pieces of a tree. Reproduces the structure of an export made for one transaction.
 *
 * Not a test itself (the runner only picks up `*.test.ts`).
 */

import { makeRng, pick } from './mapping-reference.ts';
import type { Dataset } from './mapping-reference.ts';

const AREAS = ['Billing', 'Ledger', 'Cart', 'Pricing', 'Orders', 'Stock'] as const;
const KINDS = ['Api', 'Worker', 'Gateway', 'Store', 'Queue', 'Cache', 'Sync'] as const;
const ACTIONS = ['Create', 'Validate', 'Reserve', 'Commit', 'Notify', 'Audit'] as const;

/** The 42 services, one tree: service `i` is called by service `floor((i - 1) / 3)`, service 0 is the root. */
const SERVICES = AREAS.flatMap((area) => KINDS.map((kind) => `${area}${kind}`));

/** Sizes of the groups of the 14 less common callers, which sum to 48 records (the 15th caller has the other 262). */
const MINOR_GROUPS = [15, 9, 5, 4, 3, 2, 2, 2, 1, 1, 1, 1, 1, 1];

const ACCOUNTS = [
  'ACME\\svc_portal', 'ACME\\svc_ledger', 'ACME\\svc_pricing', 'ACME\\batch_runner', 'ACME\\svc_orders',
  'ACME\\svc_stock_sync', 'ACME\\svc_audit', 'ACME\\ops_console', 'ACME\\svc_notify', 'ACME\\svc_gateway',
  'ACME\\svc_cart', 'ACME\\svc_queue_pump', 'ACME\\svc_cache_warm', 'ACME\\svc_reports',
] as const;

/** The transaction id every record carries: 22 letters and digits, under a name that says nothing about traces. */
export const TRANSACTION_KEY = '9fK2xLq7TbR4mZc1VnE8sA';

/** The caller account of most records. */
const COMMON_ACCOUNT = 'ACME\\svc_backend';

const BASE_MS = Date.parse('2026-05-04T08:15:00.000Z');

/** The caller account of each record: the common one in most records, the others scattered in their groups. */
function accountsOf(count: number, rng: () => number): string[] {
  const accounts = Array<string>(count).fill(COMMON_ACCOUNT);
  MINOR_GROUPS.forEach((size, group) => {
    for (let placed = 0; placed < size;) {
      const at = Math.floor(rng() * count);
      if (accounts[at] === COMMON_ACCOUNT) { accounts[at] = ACCOUNTS[group]; placed++; }
    }
  });
  return accounts;
}

/**
 * One transaction in 310 records, in the shape of `demo/logs.json` (`text.*` fields): spans of 42 services
 * with two actions each (one for the root), called down a tree (the parent service is in `text.CalledBy`, empty on the root),
 * 3 to 4 records per span in time order, a few error codes.
 *
 * Reference mapping: trace `text.GroupKey` (one value in all records), service `text.Service`, name
 * `text.Action`, time `text.CreateDate` (ISO with microseconds), group `[service, action]`, parent
 * lookup `[text.CalledBy]`, status `text.Code`. `text.RunAs` has 15 values and would split the records.
 */
export function oneTransactionDataset(seed = 3): Dataset {
  const rng = makeRng(seed);
  const rows: { service: string; calledBy: string; action: string; ms: number; code: number }[] = [];
  let ms = BASE_MS;
  // Depth-first, so a span's first record comes after its parent's.
  const visit = (index: number): void => {
    const service = SERVICES[index];
    const calledBy = index === 0 ? '' : SERVICES[Math.floor((index - 1) / 3)];
    const actions = index === 0 ? [ACTIONS[0]] : [ACTIONS[index % ACTIONS.length], ACTIONS[(index + 2) % ACTIONS.length]];
    for (const action of actions) {
      const records = 3 + Math.floor(rng() * 3);
      for (let k = 0; k < records; k++) {
        ms += 1 + rng() * 40;
        rows.push({ service, calledBy, action, ms, code: k === records - 1 && rng() < 0.08 ? 500 + Math.floor(rng() * 4) : 0 });
      }
    }
    for (const child of [3 * index + 1, 3 * index + 2, 3 * index + 3]) if (child < SERVICES.length) visit(child);
  };
  visit(0);
  rows.length = 310;
  const accounts = accountsOf(rows.length, rng);
  const logs = rows.map((row, i) => ({
    metadata: { subsystemName: 'test-site', severity: pick(rng, ['Info', 'Info', 'Debug', 'Warning'] as const) },
    text: {
      GroupKey: TRANSACTION_KEY,
      SiteName: 'TEST-SITE',
      Service: row.service,
      CalledBy: row.calledBy,
      Action: row.action,
      CreateDate: `${new Date(Math.floor(row.ms)).toISOString().slice(0, -1)}${String(Math.floor((row.ms % 1) * 1000)).padStart(3, '0')}Z`,
      Code: row.code,
      RunAs: accounts[i],
      MessageID: `m-${i}-${Math.floor(rng() * 1e6)}`,
    },
  }));
  return {
    name: 'one-transaction',
    logs,
    config: {
      traceIdField: 'text.GroupKey',
      spanGroupFields: ['text.Service', 'text.Action'],
      spanNameField: 'text.Action',
      serviceNameField: 'text.Service',
      timestampField: 'text.CreateDate',
      statusCodeField: 'text.Code',
      parentSpanLookupFields: ['text.CalledBy'],
    },
  };
}

/**
 * The same transaction in more than `records` records: copies of {@link oneTransactionDataset} with different
 * seeds (the same services, one trace id), cut to `records`. Spans of equal service and name merge, so the
 * reference mapping gives the same tree however many records there are.
 */
export function bigTransactionDataset(records: number): Dataset {
  const first = oneTransactionDataset(1);
  const logs = [...first.logs];
  for (let seed = 2; logs.length < records; seed++) logs.push(...oneTransactionDataset(seed).logs);
  logs.length = records;
  return { name: 'big-transaction', logs, config: first.config };
}

/** How the records of `hostPerServiceLogs` vary. */
export interface HostPerServiceShape {
  /** Actions of a service; by default the root logs two and every other service two of its own. */
  readonly actions?: (service: string) => string[];
  /** Records per action and round. */
  readonly perAction?: number;
  /** Host of a record; by default one per service. */
  readonly host?: (service: string, k: number) => string;
}

/**
 * One transaction where every service runs on its own host and the root service logs two actions (48
 * records by default). Reference: trace `text.Key`, service `text.Service`, name `text.Action`, lookup `text.Caller`.
 */
export function hostPerServiceLogs(shape: HostPerServiceShape = {}): Record<string, unknown>[] {
  const services = ['Gateway', 'Orders', 'Billing', 'Stock', 'Mailer', 'Ledger', 'Audit', 'Search'];
  const caller: Record<string, string> = { Orders: 'Gateway', Billing: 'Orders', Stock: 'Orders', Mailer: 'Billing', Ledger: 'Billing', Audit: 'Gateway', Search: 'Gateway' };
  const actionsOf = shape.actions ?? ((service: string) => (service === 'Gateway' ? ['Receive', 'Respond'] : [`${service}Start`, `${service}Done`]));
  const hostOf = shape.host ?? ((service: string) => `srv-${service.toLowerCase()}-01`);
  const logs: Record<string, unknown>[] = [];
  let time = Date.UTC(2026, 0, 5, 10);
  for (let round = 0; round < 3; round++) {
    for (const service of services) {
      for (const action of actionsOf(service)) {
        for (let k = 0; k < (shape.perAction ?? 1); k++) {
          time += 7 + ((round * 13 + service.length + k * 5) % 11);
          logs.push({ text: { Key: '7Hq2ZpX9cLw4RtB8nVe3Ka', Service: service, Action: action, Host: hostOf(service, k), Caller: caller[service] ?? '', At: new Date(time).toISOString() } });
        }
      }
    }
  }
  return logs;
}
