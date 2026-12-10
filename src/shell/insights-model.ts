/**
 * Shell: what the "Insights" button and the controller need to know about findings, without a DOM or
 * a stylesheet: which severity is the worst, and the words on the button.
 *
 * It is in the element and not in the panel's file, because the button is shown before that file has
 * loaded; the panel reads the severity order from here too.
 */

import type { InsightSeverity } from '../core/insights/index.ts';

/** The place of each severity from the most serious (0). */
export const SEVERITY_RANK: Readonly<Record<InsightSeverity, number>> = { error: 0, warning: 1, info: 2 };

/** The most serious severity among the findings, or `null` when there are none. */
export function highestSeverity(items: readonly { readonly severity: InsightSeverity }[]): InsightSeverity | null {
  let best: InsightSeverity | null = null;
  for (const { severity } of items) if (best === null || SEVERITY_RANK[severity] < SEVERITY_RANK[best]) best = severity;
  return best;
}

/** The words on the button: `Insights`, or `Insights · 4` when there are findings. */
export function insightsButtonLabel(count: number): string {
  return count > 0 ? `Insights · ${count}` : 'Insights';
}
