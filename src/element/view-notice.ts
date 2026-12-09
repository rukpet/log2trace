/**
 * What the surface says while the code of a view is on its way, or when it could not be loaded.
 *
 * It looks like the element's status message (`element.css.ts`) and fills the surface in place of the
 * view, so the tabs, the toolbar slot and the detail panel stay where they are.
 */

import { h } from '../kit/dom.ts';
import * as shellStyles from '../shell/shell.css.ts';
import * as styles from './element.css.ts';

/** A notice to put in the surface. */
export interface ViewNotice {
  /** `loading` is announced politely (`role="status"`), `error` at once (`role="alert"`). */
  readonly kind: 'loading' | 'error';
  readonly text: string;
}

/** The notice as an element, ready to be the only child of the surface. */
export function createViewNotice({ kind, text }: ViewNotice): HTMLElement {
  return h(
    'div',
    { class: [styles.message, kind === 'error' && styles.messageError], role: kind === 'error' ? 'alert' : 'status' },
    h('div', { class: styles.messageBody }, kind === 'loading' && h('span', { class: shellStyles.spinner }), text),
  );
}
