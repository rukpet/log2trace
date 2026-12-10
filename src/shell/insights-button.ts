/**
 * Shell: the "Insights" toolbar button.
 *
 * It shows how many findings the trace has and, by the colour of its dot (and a `data-severity`
 * attribute), how serious the worst one is. Pressing it shows or hides the insights panel. It is in the
 * element, not in the panel's file: the button is what a page sees before the panel's code has loaded,
 * and a page without `insights` never shows it.
 */

import type { InsightSeverity } from '../core/insights/index.ts';
import { h } from '../kit/dom.ts';
import { insightsButtonLabel } from './insights-model.ts';
import * as buttonStyles from './insights-button.css.ts';
import * as styles from './shell.css.ts';

/** The "Insights" toolbar button. */
export interface InsightsButton {
  readonly element: HTMLButtonElement;
  /** Show how many findings there are and how serious the worst one is (`null` when there are none). */
  set(count: number, severity: InsightSeverity | null): void;
  /** Whether the panel it opens is showing. */
  setExpanded(expanded: boolean): void;
  /** Show the button, or hide it (the feature is off, or the findings are not computed yet). */
  setVisible(visible: boolean): void;
}

/**
 * Build the button. It starts hidden.
 *
 * @param onToggle - Called when the button is pressed.
 */
export function createInsightsButton(onToggle: () => void): InsightsButton {
  const element = h('button', { class: styles.button, type: 'button', 'aria-expanded': false, hidden: true, 'data-insights-button': true });
  element.addEventListener('click', onToggle);
  const button: InsightsButton = {
    element,
    set(count, severity) {
      const label = insightsButtonLabel(count);
      if (severity === null) element.removeAttribute('data-severity');
      else element.setAttribute('data-severity', severity);
      element.title = severity === null ? label : `${label} (worst: ${severity})`;
      element.replaceChildren(...(severity === null ? [] : [h('span', { class: [buttonStyles.marker, buttonStyles.markerColor[severity]], 'aria-hidden': true })]), label);
    },
    setExpanded(expanded) {
      element.setAttribute('aria-expanded', String(expanded));
    },
    setVisible(visible) {
      element.hidden = !visible;
    },
  };
  button.set(0, null);
  return button;
}
