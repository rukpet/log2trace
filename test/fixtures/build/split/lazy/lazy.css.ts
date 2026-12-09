import { style } from '@vanilla-extract/css';
import { shared } from '../shared.css.ts';

// A selector that names a class of the main manifest's stylesheet, as a view's CSS names a token.
export const lazy = style({ selectors: { [`${shared} &`]: { margin: 4 } } });
