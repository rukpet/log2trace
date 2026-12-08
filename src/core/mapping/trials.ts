/**
 * Trial runs for mapping inference: transform a fixed set of records with the fields decided so far
 * and measure how well the spans link into trees.
 *
 * Headless: no DOM, no browser globals.
 */

import type { FieldValue, TransformConfig } from '../config.ts';
import { getField } from '../transform.ts';
import { runTrial, type Trial } from './assess.ts';
import { asList } from './context.ts';

/** A trial's weakness: the share of spans that have no parent. Lower is better. */
export function rootShare(spans: number, roots: number): number {
  return spans === 0 ? 1 : roots / spans;
}

/**
 * What the span-name trial minimises: the share of spans without a parent times the roots per trace.
 * The share alone rewards a field that splits spans (a random field adds spans faster than roots); roots
 * per trace alone rewards a coarse field that merges them (a field fixed by the service gives one span
 * per service). The product penalises both.
 */
export function linkWeakness(trial: Trial): number {
  if (trial.spans === 0 || trial.traces === 0) return Infinity;
  return (trial.roots / trial.spans) * (trial.roots / trial.traces);
}

/** Runs trial transforms on a fixed set of records with the fields decided so far. */
export interface Trialer {
  readonly records: readonly object[];
  run(spanNameField: string, groupFields: string[] | undefined, lookups: readonly string[] | undefined): Trial;
  runConfig(config: TransformConfig): Trial;
}

/**
 * Trials run on the records cut down to the fields the config reads: the transform copies every field
 * of a record into the span, which on wide records (hundreds of fields) costs far more than the trial
 * itself. Each field is read once per trialer and reused by every trial.
 */
export function trialerOf(records: readonly object[], base: Pick<TransformConfig, 'traceIdField' | 'serviceNameField' | 'timestampField'>): Trialer {
  const columns = new Map<string, FieldValue[]>();
  const column = (path: string): FieldValue[] => {
    let values = columns.get(path);
    if (values === undefined) {
      values = records.map((record) => getField(record, path));
      columns.set(path, values);
    }
    return values;
  };
  const runConfig = (config: TransformConfig): Trial => {
    const paths = new Set<string>([
      config.traceIdField, config.serviceNameField, config.spanNameField, config.timestampField,
      ...asList(config.spanGroupFields), ...asList(config.parentSpanLookupFields),
    ]);
    for (const extra of [config.statusCodeField, config.endTimeField, config.spanIdField, config.parentSpanIdField]) {
      if (extra) paths.add(extra);
    }
    const read = [...paths].map((path) => [path, column(path)] as const);
    // A path is stored as one (possibly dotted) key; `getField` finds it through its dotted-key fallback.
    const projected = records.map((_, i) => {
      const record: Record<string, FieldValue> = {};
      for (const [path, values] of read) if (values[i] !== undefined) record[path] = values[i];
      return record;
    });
    return runTrial(projected, config);
  };
  return {
    records,
    runConfig,
    run: (spanNameField, groupFields, lookups) => runConfig({
      ...base,
      spanNameField,
      ...(groupFields ? { spanGroupFields: groupFields } : {}),
      ...(lookups && lookups.length > 0 ? { parentSpanLookupFields: [...lookups] } : {}),
    }),
  };
}
