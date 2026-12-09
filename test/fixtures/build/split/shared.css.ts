import { style } from '@vanilla-extract/css';

// What both manifests use: it belongs to the main one, the lazy one only takes the name.
export const shared = style({ outlineOffset: 1234 });
