/**
 * Element styles: the layout of `<trace-visualizer>` itself.
 *
 * The rules for `:host` name the element (`:host(trace-visualizer)`) because every element of
 * the library adopts the same stylesheet.
 */

import { globalStyle, style } from '@vanilla-extract/css';
import { vars } from '../kit/theme/tokens.css.ts';

globalStyle(':host(trace-visualizer)', {
  display: 'block',
  height: 480,
  minHeight: 0,
  boxSizing: 'border-box',
  fontFamily: vars.font.sans,
  color: vars.color.text,
  background: vars.color.background,
  border: `1px solid ${vars.color.border}`,
  borderRadius: 4,
  overflow: 'hidden',
});

export const root = style({
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  minHeight: 0,
});

export const body = style({
  display: 'flex',
  flex: 1,
  minHeight: 0,
});

/** The box the active view fills; the status message and the tooltip sit above it. */
export const stage = style({
  position: 'relative',
  flex: 1,
  minWidth: 0,
  overflow: 'hidden',
  background: vars.color.background,
});

/** What the active view fills: the whole stage. */
export const surface = style({
  position: 'absolute',
  inset: 0,
  overflow: 'hidden',
});

export const message = style({
  position: 'absolute',
  inset: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 24,
  textAlign: 'center',
  color: vars.color.textMuted,
  background: vars.color.background,
  overflow: 'auto',
  selectors: { '&[hidden]': { display: 'none' } },
});

/** The text of the status message; the auto margins centre it, and still let a long message scroll from its top. */
export const messageBody = style({ margin: 'auto', maxWidth: '100%' });

export const messageError = style({ color: vars.color.error });

/** What an error message lists (the attributes to set), as code that can be selected. */
export const messageDetail = style({
  margin: '10px 0 0',
  padding: '8px 10px',
  textAlign: 'left',
  fontFamily: vars.font.mono,
  fontSize: 12,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  color: vars.color.text,
  background: vars.color.surface,
  border: `1px solid ${vars.color.border}`,
  borderRadius: 4,
});

/** The line in the bar's place when the bar's code could not be loaded; the data stays visible below it. */
export const barNotice = style({
  flex: 'none',
  padding: '6px 12px',
  fontSize: 12,
  color: vars.color.error,
  background: vars.color.surface,
  borderBottom: `1px solid ${vars.color.border}`,
});

/** Holds the active view's toolbar; the toolbar is built again when the view changes. */
export const toolbarSlot = style({ flex: 'none' });
