/**
 * Shell styles: the "Insights" toolbar button.
 *
 * It is the toolbar's usual button with a dot in the colour of the most serious finding: the error
 * colour of the theme, the amber of the client span kind for a warning, the accent for information.
 */

import { style, styleVariants } from '@vanilla-extract/css';
import { vars } from '../kit/theme/tokens.css.ts';

/** The dot that says how serious the worst finding is. */
export const marker = style({
  display: 'inline-block',
  width: 7,
  height: 7,
  marginRight: 6,
  borderRadius: '50%',
  verticalAlign: 'middle',
});

export const markerColor = styleVariants({
  error: { background: vars.color.error },
  warning: { background: vars.color.kindClient },
  info: { background: vars.color.accent },
});
