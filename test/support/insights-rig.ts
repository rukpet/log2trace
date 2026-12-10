/**
 * The rig of the insights controller tests: a real store, a fake panel, and a fake model that the test answers by hand.
 *
 * Not a test itself (the runner only picks up `*.test.ts`).
 */

import assert from 'node:assert/strict';
import { detectInsights, type AdvisorSignal, type AiAnalysis, type AnalysisRequest } from '../../src/core/insights/index.ts';
import { createTraceStore } from '../../src/core/store.ts';
import type { SpanId } from '../../src/core/span-set.ts';
import type { TraceVisualizerConfig } from '../../src/element/config.ts';
import { InsightsController, type AnalyzeCallback, type InsightsApi, type InsightsPanelLike } from '../../src/element/insights-controller.ts';
import { createAnalysisSession } from '../../src/shell/insights/analysis.ts';
import type { InsightsPanelEvents, InsightsPanelState } from '../../src/shell/insights/model.ts';
import { demoIndex } from './insights-data.ts';

export const incident = demoIndex('incident-cascade');
export const checkout = demoIndex('checkout-trace');

/** A valid answer for the incident trace: one card about span `s1`, built on the first rule finding. */
export const ANSWER = {
  summary: 'The order failed in [s1].',
  findings: [{ title: 'Lock timeout', severity: 'error', explanation: 'See [s1].', spans: ['s1'], basedOn: 'r1' }],
};

export class FakePanel implements InsightsPanelLike {
  states: InsightsPanelState[] = [];
  focused = 0;
  disposed = false;
  constructor(readonly events: InsightsPanelEvents) {}
  update(state: InsightsPanelState): void {
    this.states.push(state);
  }
  focus(): boolean {
    this.focused++;
    return true;
  }
  dispose(): void {
    this.disposed = true;
  }
  get last(): InsightsPanelState {
    return this.states[this.states.length - 1];
  }
}

/** The model: every request waits until the test answers it. */
export class FakeModel {
  readonly calls: Array<{ request: AnalysisRequest; signal: AdvisorSignal | undefined; resolve(value: unknown): void; reject(error: unknown): void }> = [];
  readonly advisor: AnalyzeCallback = (request, signal) => new Promise((resolve, reject) => {
    this.calls.push({ request, signal, resolve, reject });
  });
}

export interface Rig {
  readonly controller: InsightsController<FakePanel>;
  readonly store: ReturnType<typeof createTraceStore>;
  config: TraceVisualizerConfig;
  callback: AnalyzeCallback | null;
  readonly model: FakeModel;
  panel: FakePanel | null;
  /** How many times the panel's code was requested. */
  loads: number;
  readonly urls: string[];
  chromeAdvisors: number;
  readonly events: Array<{ type: string; detail: unknown }>;
  readonly buttons: Array<{ count: number; severity: string | null; visible: boolean }>;
  readonly revealed: SpanId[];
  readonly gone: FakePanel[];
  focusView: number;
  statusChanges: number;
  /** Settles the pending load of the code (when the rig was made with `hold`). */
  release(): void;
  fail(error: Error): void;
}

export function rig(config: TraceVisualizerConfig, options: { hold?: boolean; failFirst?: boolean } = {}): Rig {
  const store = createTraceStore({ schedule: () => undefined });
  const model = new FakeModel();
  let open: () => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  let failures = options.failFirst === true ? 1 : 0;
  const r = {
    store, config, callback: null, model, panel: null, loads: 0, urls: [], chromeAdvisors: 0, events: [], buttons: [], revealed: [], gone: [], focusView: 0, statusChanges: 0,
  } as unknown as Rig;
  const api: InsightsApi<FakePanel> = {
    detectInsights,
    // the real session (the chunk's own module), with the models replaced by the fake one
    createAnalysis: (onAnswer) => createAnalysisSession(onAnswer, {
      urlAdvisor: (url) => {
        r.urls.push(url);
        return model.advisor;
      },
      chromeAdvisor: () => {
        r.chromeAdvisors++;
        return model.advisor;
      },
    }),
    createPanel: (events) => {
      r.panel = new FakePanel(events);
      return r.panel;
    },
  };
  const controller = new InsightsController<FakePanel>(
    {
      store,
      config: () => r.config,
      analyzeCallback: () => r.callback,
      dispatch: (type, detail) => r.events.push({ type, detail }),
      panelReady: () => undefined,
      panelGone: (panel) => r.gone.push(panel),
      buttonChanged: (count, severity, visible) => r.buttons.push({ count, severity, visible }),
      reveal: (id) => r.revealed.push(id),
      focusView: () => {
        r.focusView++;
      },
      selecting: (run) => run(),
      statusChanged: () => {
        r.statusChanges++;
      },
    },
    () => {
      r.loads++;
      if (failures > 0) {
        failures--;
        return Promise.reject(new Error('Could not load the insights code: offline'));
      }
      return options.hold === true ? new Promise((resolve, rejectLoad) => { open = () => resolve(api); reject = rejectLoad; }) : Promise.resolve(api);
    },
  );
  store.subscribe((change) => controller.storeChanged(change));
  return Object.assign(r, { controller, release: () => open(), fail: (error: Error) => reject(error) });
}

export const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
export const load = (r: Rig, index = incident): void => {
  r.store.setData(index);
  r.store.flushSync();
};
/** Configure the controller and let the panel's code arrive. */
export const start = async (r: Rig): Promise<void> => {
  r.controller.configure();
  await settle();
};
export const ofType = (r: Rig, type: string): unknown[] => r.events.filter((event) => event.type === type).map((event) => event.detail);
export const analysisOf = (value: AiAnalysis | null): AiAnalysis => {
  assert.ok(value !== null);
  return value;
};

