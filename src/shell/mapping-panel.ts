/**
 * Shell: the "Mapping" button and the actions of the mapping panel.
 *
 * The panel itself is the detail panel showing `describeMapping`; this module builds the button that
 * opens it and the "Copy as attributes" control in it. Copying uses the Clipboard API; where that is
 * missing or refused (an insecure page, a denied permission) the text is shown in a box to select
 * instead, so the control never throws and never silently does nothing.
 */

import type { MappingResult } from '../core/mapping/index.ts';
import { h } from '../kit/dom.ts';
import type { CopyableMapping } from './mapping-copy.ts';
import { mappingButtonLabel, needsReview } from './mapping-model.ts';
import * as styles from './shell.css.ts';

/** The "Mapping" toolbar button. */
export interface MappingButton {
  readonly element: HTMLButtonElement;
  /** Show the button for this mapping (with a marker when it needs a second look), or hide it for `null`. */
  set(result: MappingResult | null): void;
  /** Whether the panel it opens is showing. */
  setExpanded(expanded: boolean): void;
}

/**
 * Build the button. It starts hidden.
 *
 * @param onOpen - Called when the button is pressed.
 */
export function createMappingButton(onOpen: () => void): MappingButton {
  const element = h('button', { class: styles.button, type: 'button', 'aria-expanded': false, hidden: true }, 'Mapping');
  element.addEventListener('click', onOpen);
  return {
    element,
    set(result) {
      element.hidden = result === null;
      if (result === null) return;
      const label = mappingButtonLabel(result);
      element.setAttribute('aria-label', label);
      element.title = label;
      element.replaceChildren('Mapping', ...(needsReview(result) ? [h('span', { class: styles.mappingMarker, 'aria-hidden': true })] : []));
    },
    setExpanded(expanded) {
      element.setAttribute('aria-expanded', String(expanded));
    },
  };
}

/** The part of the Clipboard API that copying uses. */
export interface ClipboardLike {
  writeText(text: string): Promise<void>;
}

/** Copy text; `false` when the clipboard is missing or refuses. */
export async function copyText(text: string, clipboard: ClipboardLike | undefined = globalThis.navigator?.clipboard): Promise<boolean> {
  if (clipboard === undefined) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * The "Copy as attributes" control for the mapping panel.
 *
 * @param copy - What to copy (the attributes, or a whole element when there are span kind rules) and how to name the text shown when copying fails.
 * @param clipboard - The clipboard to write to; the page's by default.
 */
export function createCopyAttributes({ text, label }: CopyableMapping, clipboard?: ClipboardLike): HTMLElement {
  const button = h('button', { class: styles.button, type: 'button' }, 'Copy as attributes');
  const feedback = h('span', { class: styles.copyFeedback, role: 'status' });
  const fallback = h('textarea', { class: styles.copyText, readonly: true, rows: text.split('\n').length > 3 ? 8 : 4, hidden: true, 'aria-label': label }, text);
  button.addEventListener('click', () => {
    void copyText(text, clipboard).then((copied) => {
      feedback.textContent = copied ? 'Copied' : 'Copying is not available here. Select the text below.';
      fallback.hidden = copied;
      if (!copied) {
        fallback.focus({ preventScroll: true });
        fallback.select();
      }
    });
  });
  return h('div', { class: styles.copyActions }, button, feedback, fallback);
}
