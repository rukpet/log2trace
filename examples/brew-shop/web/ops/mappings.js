// The explicit field mappings for the two datasets, as TransformConfig objects for
// `transformLogs` (the same names, in kebab-case, are the <trace-visualizer> attributes).
// The pages write the same mappings as attributes in their HTML (index.html, jobs.html);
// this file serves the recent-orders panel (served at /mappings.js) and the tests.

/**
 * Orders (microservice logs).
 *   trace   ctx.corr                       logs of one order
 *   span    svc.n + ctx.op + ctx.try       a handled request / a call / one retry attempt
 *   parent  ctx.from + ctx.up              the service and op of the enclosing span:
 *           the library matches them against the FIRST TWO parts of other spans' group keys.
 *           Holds while, within one trace, a service never both serves and calls the same op
 *           and never calls the same op twice under one try number (either would merge spans).
 *   end     fin                            notify writes one line with its own end time
 */
export const ORDERS_MAPPING = {
  traceIdField: 'ctx.corr',
  spanGroupFields: ['svc.n', 'ctx.op', 'ctx.try'],
  spanNameField: 'ctx.op',
  serviceNameField: 'svc.n',
  timestampField: '@t',
  endTimeField: 'fin',
  statusCodeField: 'err.code',
  parentSpanLookupFields: ['ctx.from', 'ctx.up'],
  spanKindRules: [
    { match: { 'ctx.k': 'srv' }, kind: 'Server' },
    { match: { 'ctx.k': 'cli' }, kind: 'Client' },
    { match: { 'ctx.k': 'pub' }, kind: 'Producer' },
    { match: { 'ctx.k': 'sub' }, kind: 'Consumer' },
  ],
  defaultSpanKind: 'Internal',
};

/**
 * Settlement (legacy batch logs): one line per step, no grouping, explicit ids.
 * `job.up` equals the parent step's `job.id`.
 */
export const SETTLEMENT_MAPPING = {
  traceIdField: 'run',
  spanIdField: 'job.id',
  parentSpanIdField: 'job.up',
  spanNameField: 'step',
  serviceNameField: 'unit',
  timestampField: 'when',
  endTimeField: 'done',
  statusCodeField: 'rc',
};
